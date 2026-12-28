/**
 * Native StudioMeyer Memory bridge (`nex_*` MCP tools).
 *
 * Complements the generic `examples/mcp-memory-bridge.ts` adapter. That
 * generic bridge stays the right choice for servers that speak
 * `memory_learn` / `memory_search` (local-memory-mcp, Mem0, Zep, Letta,
 * Cognee). This module speaks StudioMeyer Memory's own tool names and
 * session context (`conversationId`, `project`, `agentId`).
 *
 * Transport is injected: pass any `NexMcpToolCaller`. The bridge never
 * opens sockets, never stores credentials, and never calls hygiene or
 * mutation tools (`nex_entity_invalidate`, `nex_entity_replace`,
 * `nex_entity_delete`, `nex_consolidate`, …).
 *
 * Importable as `darwin-agents/memory/nex`.
 *
 * Run the offline demo (no live server, no keys):
 *   npx tsx examples/nex-memory-bridge.ts
 */

// ─── Tool allow-list ─────────────────────────────────

/**
 * The only MCP tools this bridge will invoke. Hygiene, replace, delete
 * and session-end tools are intentionally absent.
 */
export const NEX_BRIDGE_TOOLS = [
  'nex_session_start',
  'nex_search',
  'nex_entity_open',
  'nex_learn',
  'nex_entity_observe',
] as const;

export type NexBridgeTool = (typeof NEX_BRIDGE_TOOLS)[number];

const NEX_BRIDGE_TOOL_SET: ReadonlySet<string> = new Set(NEX_BRIDGE_TOOLS);

/** Tools the bridge refuses even if a caller asks for them by name. */
export const NEX_BLOCKED_TOOLS = [
  'nex_session_end',
  'nex_entity_invalidate',
  'nex_entity_replace',
  'nex_entity_delete',
  'nex_entity_merge',
  'nex_learn_update',
  'nex_learn_archive',
  'nex_consolidate',
  'nex_contradictions',
  'nex_deduplicate',
  'nex_decay',
  'nex_improve',
  'nex_flush',
] as const;

// ─── Injectable transport ────────────────────────────

/**
 * Minimal MCP tool-call surface. Wrap the official SDK, a raw JSON-RPC
 * client, or a test double. The bridge only needs `tools/call`.
 *
 * Return value may be a raw MCP `CallToolResult`
 * (`{ content: [{ type: 'text', text: '…' }], isError?: boolean }`),
 * a `structuredContent` envelope, or an already-parsed object.
 */
export interface NexMcpToolCaller {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

// ─── Session / tenant context ────────────────────────

/**
 * Fixed session and tenant scope attached to every `nex_*` call.
 *
 * Assumption: `mcp-nex` isolates work by the authenticated tenant of the
 * MCP connection. This bridge does not send a separate tenant id; it
 * scopes reads and writes with `project` and identifies the conversation
 * with `conversationId`. Point the injected caller at the working tenant.
 */
export interface NexMemoryContext {
  /** Stable conversation id, reused on every call. Max 128 chars on the server. */
  conversationId: string;
  /** Project that scopes search and unscoped writes. */
  project: string;
  /** Writer / briefing identity. */
  agentId: string;
}

export interface NexMemoryBridgeOptions {
  caller: NexMcpToolCaller;
  context: NexMemoryContext;
  /**
   * When true (default), the first read/write starts the session if
   * `startSession()` has not run yet.
   */
  autoStartSession?: boolean;
  /**
   * Clock used when formatting dated facts. Defaults to `() => new Date()`.
   * Inject a fixed clock in tests.
   */
  now?: () => Date;
}

// ─── Structured outcomes ─────────────────────────────

export type NexOutcomeStatus = 'ok' | 'quarantine' | 'error';

export type NexErrorKind = 'quarantine' | 'tool' | 'transport' | 'validation' | 'blocked_tool';

/**
 * Structured result of one `nex_*` call. Quarantine and server error
 * codes are returned here — the bridge never rewrites the payload and
 * never retries with altered content.
 */
export interface NexCallResult<T = unknown> {
  status: NexOutcomeStatus;
  tool: NexBridgeTool;
  data?: T;
  /** Server or bridge error code, e.g. `QUARANTINE`, `VALIDATION_ERROR`. */
  code?: string;
  message?: string;
  /** Parsed payload (or the original value when parsing failed). */
  raw: unknown;
}

export class NexMemoryError extends Error {
  readonly kind: NexErrorKind;
  readonly code?: string;
  readonly tool?: string;
  readonly raw?: unknown;

  constructor(opts: {
    message: string;
    kind: NexErrorKind;
    code?: string;
    tool?: string;
    raw?: unknown;
    cause?: unknown;
  }) {
    super(opts.message);
    this.name = 'NexMemoryError';
    this.kind = opts.kind;
    this.code = opts.code;
    this.tool = opts.tool;
    this.raw = opts.raw;
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}

// ─── Call option bags ────────────────────────────────

/**
 * Extra MCP arguments forwarded as-is. Documented assumption: optional
 * `nex_*` parameters evolve independently of this package. Unknown keys
 * that the server later adds can be passed here without a type bump.
 * Context fields (`conversationId`, `project`, `agentId`) always win.
 */
export type NexExtraArgs = Record<string, unknown>;

export interface NexSessionStartOptions {
  focus?: string;
  readOnly?: boolean;
  includeWorkflow?: boolean;
  maxTokens?: number;
  learningLimit?: number;
  trackUsage?: boolean;
  extra?: NexExtraArgs;
}

export interface NexSearchOptions {
  query: string;
  limit?: number;
  tags?: string[];
  types?: Array<'decision' | 'learning' | 'session' | 'skill' | 'evolution' | 'entity'>;
  memoryType?: 'episodic' | 'semantic' | 'all';
  countercheck?: boolean;
  readOnly?: boolean;
  trackUsage?: boolean;
  extra?: NexExtraArgs;
}

export interface NexEntityOpenOptions {
  names: string[];
  view?: 'full' | 'summary' | 'outline';
  maxObservations?: number;
  readOnly?: boolean;
  trackUsage?: boolean;
  extra?: NexExtraArgs;
}

export type NexLearnCategory =
  | 'pattern'
  | 'mistake'
  | 'insight'
  | 'research'
  | 'architecture'
  | 'infrastructure'
  | 'tool'
  | 'workflow'
  | 'performance'
  | 'security'
  | 'deployment_event';

export interface NexLearnInput {
  category: NexLearnCategory;
  content: string;
  tags?: string[];
  confidence?: number;
  source?: 'session' | 'user' | 'research' | 'import' | 'automated';
  memoryType?: 'episodic' | 'semantic';
  extra?: NexExtraArgs;
}

export interface NexFactParts {
  /** Leading keyword, e.g. `Preis` or `Status`. */
  keyword: string;
  /** The statement after the colon. */
  statement: string;
  /** Origin label inside the parentheses, e.g. `Darwin` or `Quelle`. */
  source: string;
  /**
   * Fact date. `Date` is formatted as `TT.MM.JJJJ` in UTC.
   * A string matching `TT.MM.JJJJ` is kept as-is.
   */
  date?: Date | string;
}

export interface NexObserveInput {
  entityName?: string;
  entityId?: string;
  /**
   * Full fact text. When omitted, `fact` is formatted as
   * `"Stichwort, Stand TT.MM.JJJJ (Quelle): Aussage."`.
   */
  content?: string;
  fact?: NexFactParts;
  source?: string;
  validFrom?: string;
  extraObservation?: NexExtraArgs;
  extra?: NexExtraArgs;
}

export interface NexPriorKnowledgeOptions {
  query: string;
  entityNames?: string[];
  limit?: number;
  /** Default true — surface recorded objections before acting. */
  countercheck?: boolean;
  extraSearch?: NexExtraArgs;
  extraOpen?: NexExtraArgs;
}

export interface NexPriorKnowledge {
  search: NexCallResult;
  entities?: NexCallResult;
}

// ─── Fact formatting ─────────────────────────────────

const GERMAN_DATE = /^(\d{2})\.(\d{2})\.(\d{4})$/;

/** Format a Date as `TT.MM.JJJJ` in UTC. */
export function formatNexFactDate(date: Date): string {
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = String(date.getUTCFullYear());
  return `${dd}.${mm}.${yyyy}`;
}

/**
 * Build a dated StudioMeyer fact:
 * `"Stichwort, Stand TT.MM.JJJJ (Quelle): Aussage."`
 */
export function formatNexFact(parts: NexFactParts, now: () => Date = () => new Date()): string {
  const keyword = parts.keyword.trim();
  const statement = parts.statement.trim();
  const source = parts.source.trim();
  if (!keyword) {
    throw new NexMemoryError({
      message: 'fact keyword must be a non-empty string',
      kind: 'validation',
      code: 'VALIDATION_ERROR',
    });
  }
  if (!statement) {
    throw new NexMemoryError({
      message: 'fact statement must be a non-empty string',
      kind: 'validation',
      code: 'VALIDATION_ERROR',
    });
  }
  if (!source) {
    throw new NexMemoryError({
      message: 'fact source must be a non-empty string',
      kind: 'validation',
      code: 'VALIDATION_ERROR',
    });
  }
  const dateLabel = resolveFactDate(parts.date, now);
  const sentence = statement.endsWith('.') ? statement : `${statement}.`;
  return `${keyword}, Stand ${dateLabel} (${source}): ${sentence}`;
}

function resolveFactDate(date: Date | string | undefined, now: () => Date): string {
  if (date === undefined) return formatNexFactDate(now());
  if (date instanceof Date) {
    if (Number.isNaN(date.getTime())) {
      throw new NexMemoryError({
        message: 'fact date is not a valid Date',
        kind: 'validation',
        code: 'VALIDATION_ERROR',
      });
    }
    return formatNexFactDate(date);
  }
  const trimmed = date.trim();
  if (!GERMAN_DATE.test(trimmed)) {
    throw new NexMemoryError({
      message: `fact date must be TT.MM.JJJJ, got "${date}"`,
      kind: 'validation',
      code: 'VALIDATION_ERROR',
    });
  }
  return trimmed;
}

// ─── Payload parsing ─────────────────────────────────

/** Pull structured payload out of an MCP CallToolResult envelope. */
export function extractNexPayload(raw: unknown): unknown {
  if (raw == null || typeof raw !== 'object') return raw;
  const envelope = raw as Record<string, unknown>;
  if ('structuredContent' in envelope && envelope.structuredContent != null) {
    return envelope.structuredContent;
  }
  if (Array.isArray(envelope.content)) {
    for (const block of envelope.content as Array<Record<string, unknown>>) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        try {
          return JSON.parse(block.text);
        } catch {
          return block.text;
        }
      }
    }
  }
  return raw;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value != null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function readCode(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  const rec = asRecord(value);
  if (!rec) return undefined;
  for (const key of ['code', 'errorCode', 'error_code', 'status'] as const) {
    const candidate = rec[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  const nested = rec.error;
  if (typeof nested === 'string' && nested.trim()) return nested.trim();
  const nestedRec = asRecord(nested);
  if (nestedRec) {
    const nestedCode = nestedRec.code ?? nestedRec.errorCode;
    if (typeof nestedCode === 'string' && nestedCode.trim()) return nestedCode.trim();
  }
  return undefined;
}

function readMessage(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  const rec = asRecord(value);
  if (!rec) return undefined;
  for (const key of ['message', 'reason', 'error'] as const) {
    const candidate = rec[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  const nested = asRecord(rec.error);
  if (nested && typeof nested.message === 'string' && nested.message.trim()) {
    return nested.message.trim();
  }
  return undefined;
}

function collectObservationActions(payload: unknown): string[] {
  const rec = asRecord(payload);
  if (!rec) return [];
  const data = asRecord(rec.data) ?? rec;
  const buckets: unknown[] = [];
  if (Array.isArray(data.observationResults)) buckets.push(...data.observationResults);
  if (Array.isArray(rec.observationResults)) buckets.push(...rec.observationResults);
  const actions: string[] = [];
  for (const item of buckets) {
    const row = asRecord(item);
    if (!row) continue;
    const action = row.action ?? row.status ?? row.code;
    if (typeof action === 'string') actions.push(action);
  }
  return actions;
}

function isQuarantineCode(code: string | undefined): boolean {
  if (!code) return false;
  return code.toUpperCase() === 'QUARANTINE';
}

/**
 * Classify a parsed `nex_*` payload. Looks at structured codes and
 * observation actions only — a fact whose text happens to contain the
 * word "QUARANTINE" is not treated as a hold.
 */
export function classifyNexPayload(
  tool: NexBridgeTool,
  raw: unknown,
): NexCallResult {
  const envelope = asRecord(raw);
  const payload = extractNexPayload(raw);
  const payloadRec = asRecord(payload);
  const isErrorFlag = envelope?.isError === true;
  const successFlag = payloadRec?.success;
  const code =
    readCode(payload) ??
    readCode(payloadRec?.error) ??
    readCode(payloadRec?.data) ??
    readCode(envelope);
  const observationActions = collectObservationActions(payload);
  const quarantinedObservation = observationActions.some((action) => isQuarantineCode(action));
  const quarantined =
    isQuarantineCode(code) ||
    quarantinedObservation ||
    (typeof payload === 'string' && payload.trim().toUpperCase() === 'QUARANTINE');

  if (quarantined) {
    return {
      status: 'quarantine',
      tool,
      code: 'QUARANTINE',
      message: readMessage(payload) ?? readMessage(envelope) ?? 'Memory held the write for review (QUARANTINE).',
      data: payload,
      raw,
    };
  }

  const failed =
    isErrorFlag ||
    successFlag === false ||
    (payloadRec != null && payloadRec.error != null && successFlag !== true);

  if (failed) {
    return {
      status: 'error',
      tool,
      code: code ?? (isErrorFlag ? 'TOOL_ERROR' : 'ERROR'),
      message: readMessage(payload) ?? readMessage(envelope) ?? 'nex tool returned an error',
      data: payload,
      raw,
    };
  }

  return {
    status: 'ok',
    tool,
    data: payload,
    raw,
  };
}

// ─── Bridge ──────────────────────────────────────────

function requireNonEmpty(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new NexMemoryError({
      message: `${field} must be a non-empty string`,
      kind: 'validation',
      code: 'VALIDATION_ERROR',
    });
  }
  return trimmed;
}

/**
 * Documented assumption: `project` is a first-class argument on session,
 * search and learn. Entity open/observe inherit the session project set
 * at `nex_session_start`; this bridge still sends `project` so a tenant
 * working set stays explicit if a future server build honours it.
 */
function mergeArgs(
  context: NexMemoryContext,
  specific: Record<string, unknown>,
  extra?: NexExtraArgs,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(extra ?? {}), ...specific };
  merged.conversationId = context.conversationId;
  merged.project = context.project;
  merged.agentId = context.agentId;
  return merged;
}

/**
 * Native StudioMeyer Memory bridge.
 *
 * Lifecycle:
 *   const memory = new NexMemoryBridge({ caller, context });
 *   await memory.startSession();
 *   const prior = await memory.loadPriorKnowledge({ query: '…' });
 *   await memory.learn({ category: 'pattern', content: '…' });
 *   await memory.observe({ entityName: 'Darwin', fact: { … } });
 */
export class NexMemoryBridge {
  readonly context: NexMemoryContext;
  private readonly caller: NexMcpToolCaller;
  private readonly autoStartSession: boolean;
  private readonly now: () => Date;
  private sessionStarted = false;
  private startInFlight: Promise<NexCallResult> | null = null;

  constructor(options: NexMemoryBridgeOptions) {
    if (!options?.caller || typeof options.caller.callTool !== 'function') {
      throw new NexMemoryError({
        message: 'NexMemoryBridge requires an injectable caller with callTool()',
        kind: 'validation',
        code: 'VALIDATION_ERROR',
      });
    }
    const conversationId = requireNonEmpty(options.context?.conversationId ?? '', 'conversationId');
    if (conversationId.length > 128) {
      throw new NexMemoryError({
        message: 'conversationId must be at most 128 characters',
        kind: 'validation',
        code: 'VALIDATION_ERROR',
      });
    }
    this.context = {
      conversationId,
      project: requireNonEmpty(options.context?.project ?? '', 'project'),
      agentId: requireNonEmpty(options.context?.agentId ?? '', 'agentId'),
    };
    this.caller = options.caller;
    this.autoStartSession = options.autoStartSession ?? true;
    this.now = options.now ?? (() => new Date());
  }

  /** True after a successful `nex_session_start`. */
  get isSessionStarted(): boolean {
    return this.sessionStarted;
  }

  /**
   * Start or resume the Memory session. Idempotent on the server for an
   * open conversation; the bridge still sends the call so the briefing
   * stays current.
   */
  async startSession(opts: NexSessionStartOptions = {}): Promise<NexCallResult> {
    const args = mergeArgs(
      this.context,
      {
        ...(opts.focus !== undefined ? { focus: opts.focus } : {}),
        ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
        ...(opts.includeWorkflow !== undefined ? { includeWorkflow: opts.includeWorkflow } : {}),
        ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
        ...(opts.learningLimit !== undefined ? { learningLimit: opts.learningLimit } : {}),
        ...(opts.trackUsage !== undefined ? { trackUsage: opts.trackUsage } : {}),
      },
      opts.extra,
    );
    const result = await this.invoke('nex_session_start', args);
    if (result.status === 'ok') this.sessionStarted = true;
    return result;
  }

  /** Search prior knowledge. Always scoped to the bridge project. */
  async search(opts: NexSearchOptions): Promise<NexCallResult> {
    const query = requireNonEmpty(opts.query ?? '', 'query');
    await this.ensureSession();
    const args = mergeArgs(
      this.context,
      {
        query,
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts.tags !== undefined ? { tags: opts.tags } : {}),
        ...(opts.types !== undefined ? { types: opts.types } : {}),
        ...(opts.memoryType !== undefined ? { memoryType: opts.memoryType } : {}),
        ...(opts.countercheck !== undefined ? { countercheck: opts.countercheck } : {}),
        ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
        ...(opts.trackUsage !== undefined ? { trackUsage: opts.trackUsage } : {}),
      },
      opts.extra,
    );
    return this.invoke('nex_search', args);
  }

  /** Open one or more entities by exact name or id. */
  async openEntities(opts: NexEntityOpenOptions): Promise<NexCallResult> {
    if (!Array.isArray(opts.names) || opts.names.length === 0) {
      throw new NexMemoryError({
        message: 'openEntities requires a non-empty names array',
        kind: 'validation',
        code: 'VALIDATION_ERROR',
      });
    }
    const names = opts.names.map((name, index) => requireNonEmpty(name, `names[${index}]`));
    await this.ensureSession();
    const args = mergeArgs(
      this.context,
      {
        names,
        ...(opts.view !== undefined ? { view: opts.view } : {}),
        ...(opts.maxObservations !== undefined ? { maxObservations: opts.maxObservations } : {}),
        ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
        ...(opts.trackUsage !== undefined ? { trackUsage: opts.trackUsage } : {}),
      },
      opts.extra,
    );
    return this.invoke('nex_entity_open', args);
  }

  /**
   * Load prior knowledge and recorded objections.
   * Search runs first; optional entity names are opened afterwards.
   */
  async loadPriorKnowledge(opts: NexPriorKnowledgeOptions): Promise<NexPriorKnowledge> {
    const search = await this.search({
      query: opts.query,
      limit: opts.limit,
      countercheck: opts.countercheck ?? true,
      extra: opts.extraSearch,
    });
    if (!opts.entityNames || opts.entityNames.length === 0) {
      return { search };
    }
    const entities = await this.openEntities({
      names: opts.entityNames,
      extra: opts.extraOpen,
    });
    return { search, entities };
  }

  /** Store a transferable learning. Does not update or archive existing rows. */
  async learn(input: NexLearnInput): Promise<NexCallResult> {
    const content = requireNonEmpty(input.content ?? '', 'content');
    if (!input.category) {
      throw new NexMemoryError({
        message: 'learn requires a category',
        kind: 'validation',
        code: 'VALIDATION_ERROR',
      });
    }
    await this.ensureSession();
    const args = mergeArgs(
      this.context,
      {
        category: input.category,
        content,
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        source: input.source ?? 'automated',
        ...(input.memoryType !== undefined ? { memoryType: input.memoryType } : {}),
      },
      input.extra,
    );
    return this.invoke('nex_learn', args);
  }

  /**
   * Add one fact to an existing entity. Never replaces or deletes.
   * Formats `fact` when `content` is omitted.
   */
  async observe(input: NexObserveInput): Promise<NexCallResult> {
    const entityName = input.entityName?.trim();
    const entityId = input.entityId?.trim();
    if (!entityName && !entityId) {
      throw new NexMemoryError({
        message: 'observe requires entityName or entityId',
        kind: 'validation',
        code: 'VALIDATION_ERROR',
      });
    }
    const content = input.content?.trim()
      ? input.content.trim()
      : input.fact
        ? formatNexFact(input.fact, this.now)
        : '';
    if (!content) {
      throw new NexMemoryError({
        message: 'observe requires content or fact parts',
        kind: 'validation',
        code: 'VALIDATION_ERROR',
      });
    }
    await this.ensureSession();
    const observation: Record<string, unknown> = {
      ...(input.extraObservation ?? {}),
      content,
      ...(entityName ? { entityName } : {}),
      ...(entityId ? { entityId } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
    };
    const args = mergeArgs(
      this.context,
      {
        observations: [observation],
      },
      input.extra,
    );
    return this.invoke('nex_entity_observe', args);
  }

  private async ensureSession(): Promise<void> {
    if (this.sessionStarted || !this.autoStartSession) return;
    if (!this.startInFlight) {
      this.startInFlight = this.startSession().finally(() => {
        this.startInFlight = null;
      });
    }
    const started = await this.startInFlight;
    if (started.status !== 'ok') {
      throw new NexMemoryError({
        message: started.message ?? 'nex_session_start failed',
        kind: started.status === 'quarantine' ? 'quarantine' : 'tool',
        code: started.code,
        tool: 'nex_session_start',
        raw: started.raw,
      });
    }
  }

  private async invoke(tool: NexBridgeTool, args: Record<string, unknown>): Promise<NexCallResult> {
    if (!NEX_BRIDGE_TOOL_SET.has(tool)) {
      throw new NexMemoryError({
        message: `refusing to call blocked or unknown tool "${tool}"`,
        kind: 'blocked_tool',
        code: 'BLOCKED_TOOL',
        tool,
      });
    }
    let raw: unknown;
    try {
      raw = await this.caller.callTool(tool, args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        status: 'error',
        tool,
        code: 'TRANSPORT',
        message,
        raw: err,
      };
    }
    return classifyNexPayload(tool, raw);
  }
}

/** Convenience factory matching the class constructor. */
export function createNexMemoryBridge(options: NexMemoryBridgeOptions): NexMemoryBridge {
  return new NexMemoryBridge(options);
}

// ─── Offline demo ────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const caller: NexMcpToolCaller = {
    async callTool(name, args) {
      calls.push({ name, args });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ success: true, data: { tool: name, echo: args.query ?? args.content ?? true } }),
          },
        ],
      };
    },
  };

  const memory = createNexMemoryBridge({
    caller,
    context: {
      conversationId: 'darwin-demo-conversation',
      project: 'darwin-working',
      agentId: 'darwin-critic',
    },
    now: () => new Date('2026-12-28T12:00:00Z'),
  });

  const started = await memory.startSession({ focus: 'nex bridge demo' });
  const prior = await memory.loadPriorKnowledge({
    query: 'rejected prompt reasons',
    entityNames: ['Darwin'],
    limit: 5,
  });
  const learned = await memory.learn({
    category: 'pattern',
    content: 'Keep generic MCP memory bridges separate from the native nex bridge.',
    tags: ['darwin', 'nex'],
  });
  const observed = await memory.observe({
    entityName: 'Darwin',
    fact: {
      keyword: 'Bridge',
      statement: 'Native nex tools are reached through NexMemoryBridge',
      source: 'Darwin',
    },
  });

  console.log('[nex-demo] session:', started.status);
  console.log('[nex-demo] search:', prior.search.status, 'entities:', prior.entities?.status);
  console.log('[nex-demo] learn:', learned.status, 'observe:', observed.status);
  console.log('[nex-demo] tools called:', calls.map((c) => c.name).join(', '));
}
