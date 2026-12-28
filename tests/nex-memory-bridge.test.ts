/**
 * Unit tests for examples/nex-memory-bridge.ts.
 *
 * The MCP server is a mock `NexMcpToolCaller`. No network, no keys.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  NexMemoryBridge,
  NexMemoryError,
  NEX_BRIDGE_TOOLS,
  NEX_BLOCKED_TOOLS,
  classifyNexPayload,
  createNexMemoryBridge,
  extractNexPayload,
  formatNexFact,
  formatNexFactDate,
  parseExperimentMetadata,
  type NexMcpToolCaller,
} from '../examples/nex-memory-bridge.js';

interface RecordedCall {
  name: string;
  args: Record<string, unknown>;
}

function mcpText(payload: unknown, isError = false): unknown {
  return {
    content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

function createMockCaller(
  handler?: (name: string, args: Record<string, unknown>) => unknown | Promise<unknown>,
): { caller: NexMcpToolCaller; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const caller: NexMcpToolCaller = {
    async callTool(name, args) {
      calls.push({ name, args: { ...args } });
      if (handler) return handler(name, args);
      return mcpText({ success: true, data: { tool: name } });
    },
  };
  return { caller, calls };
}

const CONTEXT = {
  conversationId: 'conv-darwin-1',
  project: 'darwin-working',
  agentId: 'darwin-critic',
};

function createBridge(
  handler?: (name: string, args: Record<string, unknown>) => unknown | Promise<unknown>,
  overrides: { autoStartSession?: boolean } = {},
): { bridge: NexMemoryBridge; calls: RecordedCall[] } {
  const { caller, calls } = createMockCaller(handler);
  const bridge = createNexMemoryBridge({
    caller,
    context: CONTEXT,
    autoStartSession: overrides.autoStartSession,
    now: () => new Date('2026-12-28T15:04:05Z'),
  });
  return { bridge, calls };
}

describe('formatNexFact', () => {
  it('formats the dated StudioMeyer fact sentence', () => {
    const text = formatNexFact(
      {
        keyword: 'Bridge',
        statement: 'Native nex tools are reached through NexMemoryBridge',
        source: 'Darwin',
        date: '28.12.2026',
      },
    );
    assert.equal(
      text,
      'Bridge, Stand 28.12.2026 (Darwin): Native nex tools are reached through NexMemoryBridge.',
    );
  });

  it('formats Date values as TT.MM.JJJJ in UTC', () => {
    assert.equal(formatNexFactDate(new Date('2026-12-28T23:00:00Z')), '28.12.2026');
  });

  it('rejects an empty keyword', () => {
    assert.throws(
      () => formatNexFact({ keyword: '  ', statement: 'x', source: 'Darwin' }),
      (err: unknown) => err instanceof NexMemoryError && err.kind === 'validation',
    );
  });
});

describe('extractNexPayload / classifyNexPayload', () => {
  it('parses JSON from MCP text content', () => {
    const raw = mcpText({ success: true, data: { hits: 2 } });
    assert.deepEqual(extractNexPayload(raw), { success: true, data: { hits: 2 } });
  });

  it('prefers structuredContent when present', () => {
    const raw = {
      structuredContent: { success: true, data: { id: 'e1' } },
      content: [{ type: 'text', text: '{"success":false}' }],
    };
    assert.deepEqual(extractNexPayload(raw), { success: true, data: { id: 'e1' } });
  });

  it('classifies QUARANTINE without treating fact text as a hold', () => {
    const held = classifyNexPayload(
      'nex_entity_observe',
      mcpText({ success: false, code: 'QUARANTINE', message: 'held for review', id: 'obs-1' }),
    );
    assert.equal(held.status, 'quarantine');
    assert.equal(held.code, 'QUARANTINE');
    assert.equal((held.data as { id: string }).id, 'obs-1');

    const innocent = classifyNexPayload(
      'nex_search',
      mcpText({
        success: true,
        data: { results: [{ content: 'Do not reword a QUARANTINE response.' }] },
      }),
    );
    assert.equal(innocent.status, 'ok');
  });

  it('classifies observationResults QUARANTINE actions', () => {
    const result = classifyNexPayload(
      'nex_entity_observe',
      mcpText({
        success: true,
        data: { observationResults: [{ action: 'QUARANTINE', observationId: 'o-9' }] },
      }),
    );
    assert.equal(result.status, 'quarantine');
    assert.equal(result.code, 'QUARANTINE');
  });

  it('forwards structured error codes', () => {
    const result = classifyNexPayload(
      'nex_search',
      mcpText({ success: false, code: 'VALIDATION_ERROR', message: 'query too long' }, true),
    );
    assert.equal(result.status, 'error');
    assert.equal(result.code, 'VALIDATION_ERROR');
    assert.equal(result.message, 'query too long');
  });
});

describe('NexMemoryBridge construction', () => {
  it('requires conversationId, project and agentId', () => {
    const { caller } = createMockCaller();
    assert.throws(
      () =>
        new NexMemoryBridge({
          caller,
          context: { conversationId: '', project: 'p', agentId: 'a' },
        }),
      /conversationId/,
    );
    assert.throws(
      () =>
        new NexMemoryBridge({
          caller,
          context: { conversationId: 'c', project: '', agentId: 'a' },
        }),
      /project/,
    );
  });

  it('exports only the additive read/write tool allow-list', () => {
    assert.deepEqual([...NEX_BRIDGE_TOOLS], [
      'nex_session_start',
      'nex_search',
      'nex_entity_open',
      'nex_learn',
      'nex_entity_observe',
    ]);
    for (const blocked of NEX_BLOCKED_TOOLS) {
      assert.equal((NEX_BRIDGE_TOOLS as readonly string[]).includes(blocked), false);
    }
  });
});

describe('NexMemoryBridge session + tenant context', () => {
  it('starts a session with conversationId, project and agentId', async () => {
    const { bridge, calls } = createBridge();
    const result = await bridge.startSession({ focus: 'intake' });
    assert.equal(result.status, 'ok');
    assert.equal(bridge.isSessionStarted, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'nex_session_start');
    assert.equal(calls[0].args.conversationId, CONTEXT.conversationId);
    assert.equal(calls[0].args.project, CONTEXT.project);
    assert.equal(calls[0].args.agentId, CONTEXT.agentId);
    assert.equal(calls[0].args.focus, 'intake');
  });

  it('auto-starts the session before search and keeps project scope', async () => {
    const { bridge, calls } = createBridge();
    const result = await bridge.search({ query: 'rejected challenger', limit: 5, countercheck: true });
    assert.equal(result.status, 'ok');
    assert.equal(calls[0].name, 'nex_session_start');
    assert.equal(calls[1].name, 'nex_search');
    assert.equal(calls[1].args.query, 'rejected challenger');
    assert.equal(calls[1].args.project, 'darwin-working');
    assert.equal(calls[1].args.conversationId, 'conv-darwin-1');
    assert.equal(calls[1].args.agentId, 'darwin-critic');
    assert.equal(calls[1].args.countercheck, true);
    assert.equal(calls[1].args.limit, 5);
  });

  it('does not auto-start when autoStartSession is false', async () => {
    const { bridge, calls } = createBridge(undefined, { autoStartSession: false });
    await bridge.search({ query: 'x' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'nex_search');
    assert.equal(bridge.isSessionStarted, false);
  });
});

describe('NexMemoryBridge read path', () => {
  it('opens entities by names[] and forwards project context', async () => {
    const { bridge, calls } = createBridge();
    await bridge.startSession();
    const result = await bridge.openEntities({ names: ['Darwin', 'mcp-nex'], view: 'summary' });
    assert.equal(result.status, 'ok');
    const open = calls.find((c) => c.name === 'nex_entity_open');
    assert.ok(open);
    assert.deepEqual(open.args.names, ['Darwin', 'mcp-nex']);
    assert.equal(open.args.view, 'summary');
    assert.equal(open.args.project, CONTEXT.project);
    assert.equal(open.args.conversationId, CONTEXT.conversationId);
  });

  it('loadPriorKnowledge searches with countercheck then opens entities', async () => {
    const { bridge, calls } = createBridge();
    const prior = await bridge.loadPriorKnowledge({
      query: 'approval gate rejection',
      entityNames: ['Darwin'],
      limit: 3,
    });
    assert.equal(prior.search.status, 'ok');
    assert.equal(prior.entities?.status, 'ok');
    assert.deepEqual(
      calls.map((c) => c.name),
      ['nex_session_start', 'nex_search', 'nex_entity_open'],
    );
    assert.equal(calls[1].args.countercheck, true);
  });
});

describe('NexMemoryBridge write path', () => {
  it('learn sends category, content, project and agentId', async () => {
    const { bridge, calls } = createBridge();
    const result = await bridge.learn({
      category: 'mistake',
      content: 'Do not mix nex writes into the generic memory_learn bridge.',
      tags: ['darwin', 'nex'],
      confidence: 0.8,
    });
    assert.equal(result.status, 'ok');
    const learn = calls.find((c) => c.name === 'nex_learn');
    assert.ok(learn);
    assert.equal(learn.args.category, 'mistake');
    assert.equal(learn.args.project, CONTEXT.project);
    assert.equal(learn.args.agentId, CONTEXT.agentId);
    assert.equal(learn.args.source, 'automated');
    assert.deepEqual(learn.args.tags, ['darwin', 'nex']);
  });

  it('learn stores typed experiment metadata as tags', async () => {
    const { bridge, calls } = createBridge();
    const result = await bridge.learn({
      category: 'mistake',
      content: 'Stage-1 mini-eval missed the time-question failure mode.',
      tags: ['darwin', 'eval'],
      experiment: {
        splitId: 'stage1-mini',
        wins: 12,
        regressions: 3,
        pValue: 0.04,
        failureMode: 'time-questions',
        sealedExposures: 1,
      },
    });
    assert.equal(result.status, 'ok');
    const learn = calls.find((c) => c.name === 'nex_learn');
    assert.ok(learn);
    assert.deepEqual(learn.args.tags, [
      'darwin',
      'eval',
      'splitId:stage1-mini',
      'wins:12',
      'regressions:3',
      'pValue:0.04',
      'failureMode:time-questions',
      'sealedExposures:1',
    ]);
  });

  it('rejects questionIds and goldAnswers in experiment metadata', async () => {
    const { bridge, calls } = createBridge();
    await assert.rejects(
      () =>
        bridge.learn({
          category: 'mistake',
          content: 'leaky write',
          experiment: {
            splitId: 'stage1-mini',
            questionIds: ['q-17', 'q-18'],
          } as never,
        }),
      (err: unknown) =>
        err instanceof NexMemoryError &&
        err.kind === 'validation' &&
        err.code === 'FORBIDDEN_EXPERIMENT_FIELD',
    );
    await assert.rejects(
      () =>
        bridge.learn({
          category: 'mistake',
          content: 'leaky write',
          extra: { goldAnswers: ['Paris'] },
        }),
      (err: unknown) =>
        err instanceof NexMemoryError && err.code === 'FORBIDDEN_EXPERIMENT_FIELD',
    );
    assert.equal(calls.filter((c) => c.name === 'nex_learn').length, 0);
  });

  it('observe writes a dated fact and never calls replace/delete tools', async () => {
    const { bridge, calls } = createBridge();
    const result = await bridge.observe({
      entityName: 'Darwin',
      fact: {
        keyword: 'Memory',
        statement: 'Working tenant stores experiment lessons',
        source: 'Darwin',
      },
    });
    assert.equal(result.status, 'ok');
    const observe = calls.find((c) => c.name === 'nex_entity_observe');
    assert.ok(observe);
    assert.equal(observe.args.agentId, CONTEXT.agentId);
    assert.equal(observe.args.project, CONTEXT.project);
    const observations = observe.args.observations as Array<Record<string, unknown>>;
    assert.equal(observations.length, 1);
    assert.equal(observations[0].entityName, 'Darwin');
    assert.equal(
      observations[0].content,
      'Memory, Stand 28.12.2026 (Darwin): Working tenant stores experiment lessons.',
    );
    for (const call of calls) {
      assert.equal((NEX_BLOCKED_TOOLS as readonly string[]).includes(call.name), false);
    }
  });
});

describe('NexMemoryBridge quarantine and errors', () => {
  it('returns QUARANTINE as a structured result and does not rewrite the fact', async () => {
    const { bridge, calls } = createBridge((name) => {
      if (name === 'nex_session_start') return mcpText({ success: true });
      if (name === 'nex_entity_observe') {
        return mcpText({
          success: false,
          code: 'QUARANTINE',
          message: 'possible conflict',
          data: { observationId: 'held-1', content: 'Memory, Stand 28.12.2026 (Darwin): original.' },
        });
      }
      return mcpText({ success: true });
    });

    const original = 'Memory, Stand 28.12.2026 (Darwin): original.';
    const result = await bridge.observe({ entityName: 'Darwin', content: original });
    assert.equal(result.status, 'quarantine');
    assert.equal(result.code, 'QUARANTINE');
    assert.equal(result.message, 'possible conflict');
    const observeCalls = calls.filter((c) => c.name === 'nex_entity_observe');
    assert.equal(observeCalls.length, 1);
    const observations = observeCalls[0].args.observations as Array<{ content: string }>;
    assert.equal(observations[0].content, original);
  });

  it('returns server error codes without retrying a mutated payload', async () => {
    const { bridge, calls } = createBridge((name) => {
      if (name === 'nex_session_start') return mcpText({ success: true });
      return mcpText({ success: false, code: 'NOT_FOUND', message: 'entity missing' });
    });
    const result = await bridge.learn({ category: 'insight', content: 'keep going' });
    assert.equal(result.status, 'error');
    assert.equal(result.code, 'NOT_FOUND');
    assert.equal(calls.filter((c) => c.name === 'nex_learn').length, 1);
  });

  it('wraps caller transport failures as structured errors', async () => {
    const { bridge } = createBridge((name) => {
      if (name === 'nex_session_start') return mcpText({ success: true });
      throw new Error('socket hang up');
    });
    const result = await bridge.search({ query: 'x' });
    assert.equal(result.status, 'error');
    assert.equal(result.code, 'TRANSPORT');
    assert.match(result.message ?? '', /socket hang up/);
  });

  it('fails loud when auto-start session returns an error code', async () => {
    const { bridge } = createBridge(() =>
      mcpText({ success: false, code: 'VALIDATION_ERROR', message: 'bad conversationId' }),
    );
    await assert.rejects(
      () => bridge.search({ query: 'x' }),
      (err: unknown) =>
        err instanceof NexMemoryError &&
        err.kind === 'tool' &&
        err.code === 'VALIDATION_ERROR',
    );
  });
});

describe('experiment metadata validation', () => {
  it('accepts the allow-listed experiment fields', () => {
    const parsed = parseExperimentMetadata({
      splitId: 'holdout-a',
      wins: 4,
      regressions: 1,
      pValue: 0.2,
      failureMode: 'missing-detail',
      sealedExposures: 0,
    });
    assert.equal(parsed.failureMode, 'missing-detail');
    assert.equal(parsed.sealedExposures, 0);
  });

  it('rejects nested gold_answers and unknown keys', () => {
    assert.throws(
      () => parseExperimentMetadata({ splitId: 'x', nested: { gold_answers: ['secret'] } }),
      (err: unknown) => err instanceof NexMemoryError && err.code === 'FORBIDDEN_EXPERIMENT_FIELD',
    );
    assert.throws(
      () => parseExperimentMetadata({ splitId: 'x', hypothesis: 'rewrite retrieval' }),
      (err: unknown) => err instanceof NexMemoryError && err.code === 'VALIDATION_ERROR',
    );
  });
});

describe('NexMemoryBridge extra args', () => {
  it('forwards extra optional MCP parameters but context fields win', async () => {
    const { bridge, calls } = createBridge();
    await bridge.search({
      query: 'tenant scope',
      extra: { mode: 'compact', project: 'should-not-win', conversationId: 'other' },
    });
    const search = calls.find((c) => c.name === 'nex_search');
    assert.ok(search);
    assert.equal(search.args.mode, 'compact');
    assert.equal(search.args.project, CONTEXT.project);
    assert.equal(search.args.conversationId, CONTEXT.conversationId);
  });
});
