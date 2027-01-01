/**
 * Darwin — Multi-Critic Evaluator
 *
 * Runs 3 specialized critics in parallel and takes the median score.
 * More robust than a single critic — reduces bias and random variance.
 *
 * Agent-aware: Different agents get different evaluation criteria.
 *
 * Investigator Critics:
 *   A: Facts & Sources — accuracy, citations, primary documents
 *   B: Honesty & Courage — intellectual bravery, clear positions, uncomfortable truths
 *   C: Completeness & Structure — full investigation, proper format, both sides covered
 *
 * Writer Critics:
 *   A: Task Compliance & Accuracy — did the writer follow the brief? Correct claims?
 *   B: Persuasion & Voice — tone, engagement, conviction, audience awareness
 *   C: Substance & Originality — depth, concrete value, fresh angles
 */

/** Critic prompt definition */
export interface CriticPromptDef {
  name: string;
  prompt: string;
}

/** Score result from a single critic */
export interface CriticScore {
  critic: string;
  score: number;
  report: string;
}

/** Combined result from multi-critic evaluation */
export interface MultiCriticResult {
  /** Median score across all critics */
  medianScore: number;
  /** Individual critic results */
  critics: CriticScore[];
  /** Combined report text */
  combinedReport: string;
}

/** Function that runs a critic and returns its output */
export type RunCriticFn = (systemPrompt: string, task: string, criticName: string) => Promise<string>;

/** Options for {@link runMultiCritic} (v0.7.0). */
export interface RunMultiCriticOptions {
  /**
   * v0.7.0 — Strip markdown from the agent output BEFORE handing it to the
   * critics, so they score CONTENT, not FORMAT.
   *
   * Why: LLM-as-judge research consistently documents a FORMAT/STYLE bias —
   * judges tend to prefer well-formatted (markdown) answers over identical
   * plain prose. When evolving prompts produce outputs in different formats,
   * an un-normalised judge measures formatting, not quality, and the optimizer
   * drifts toward "add more bold/headers" instead of "be more correct".
   * Normalising both candidates' outputs the same way removes that confound.
   * (Position bias, by contrast, is reported to be negligible on current
   * frontier judge models, so this normalises format only — not order.)
   *
   * Off by default (byte-for-byte v0.6.0 behaviour). Turn ON for agents whose
   * deliverable is prose; leave OFF when the format itself is the deliverable
   * (e.g. an agent that must "produce a markdown table").
   */
  normalizeForJudging?: boolean;

  /**
   * v0.12.0 — Bring your own judges: an explicit critic-prompt set for THIS
   * call, bypassing the built-in {@link getCriticPrompts} name lookup.
   *
   * Why: the built-in `AGENT_CRITIC_MAP` covers a handful of generic agent
   * archetypes (investigator / writer / research / critic / analyst / …).
   * Any fleet with domain agents beyond those archetypes previously had to
   * FORK this file to register its own judges — unknown names silently fall
   * back to `INVESTIGATOR_PROMPTS`, which mis-scores domain output (e.g. a
   * game-simulation turn judged as an investigative report). With this
   * option the caller keeps its critic sets in its own codebase and passes
   * the right set per call.
   *
   * Semantics: any count ≥ 1 works (the median handles even counts). Entries
   * that are not a `{ name, prompt }` pair of non-empty strings are dropped —
   * a config-loaded judge list with holes degrades instead of crashing. An
   * empty array, a non-array, or an array with no usable entry falls back to
   * the built-in lookup, so misconfigured callers get v0.11 behaviour instead
   * of judging with zero critics.
   *
   * Judge contract: each prompt must instruct the critic to emit
   * `===SCORE=== N` (or an `X/10` figure) — outputs without either count as
   * a failed critic, and if ALL critics fail the result is `medianScore: 0`.
   */
  criticPrompts?: CriticPromptDef[];

  /**
   * v0.12.0 — Override the output label used in the evaluation preamble
   * ("Evaluate the following {label} for the task …"). Pairs with
   * {@link RunMultiCriticOptions.criticPrompts} for agents outside the
   * built-in `AGENT_OUTPUT_LABELS` map, whose label would otherwise be the
   * generic "output". Ignored when empty/whitespace-only.
   */
  outputLabel?: string;
}

/**
 * Code fences ```lang ... ``` → keep the inner code, drop the fences.
 *
 * Written as a scan because the equivalent pattern starts over at every
 * character of the language name when the closing fence is missing.
 */
function dropCodeFences(text: string): string {
  const fence = '```';
  const label = /[a-zA-Z0-9_-]*\n?/y;
  let out = '';
  let pos = 0;
  for (;;) {
    const open = text.indexOf(fence, pos);
    if (open === -1) break;
    label.lastIndex = open + fence.length;
    const codeStart = label.lastIndex + (label.exec(text)?.[0].length ?? 0);
    const close = text.indexOf(fence, codeStart);
    if (close === -1) break;
    out += text.slice(pos, open) + text.slice(codeStart, close);
    pos = close + fence.length;
  }
  return out + text.slice(pos);
}

/**
 * v0.7.0 — Strip markdown formatting to plain prose for style-bias-free
 * judging. Preserves the words and line structure; removes only formatting
 * tokens (headers, bold/italic, code fences + inline code, links→text,
 * images→alt, list bullets, blockquotes, table pipes, horizontal rules,
 * strikethrough). Pure, deterministic.
 */
export function stripMarkdownForJudging(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = dropCodeFences(text);

  // Block-level, line by line.
  out = out
    .split('\n')
    .map((line) => {
      // Horizontal rule (---, ***, ___).
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) return '';
      // Table separator row (|---|:--:|).
      // Two linear checks: one pattern for the whole row backtracks for minutes on
      // the endless dash lines a looping model can produce.
      if (line.includes('|') && line.includes('--') && /^[\s:|-]+$/.test(line)) return '';
      let l = line;
      l = l.replace(/^\s*>+\s?/, ''); // blockquote
      l = l.replace(/^\s*#{1,6}\s+/, ''); // ATX header
      l = l.replace(/^\s*[-*+]\s+/, ''); // bullet list
      l = l.replace(/^\s*\d+\.\s+/, ''); // numbered list
      // Flatten table rows ONLY — a line that starts/ends with a pipe or has
      // ≥2 pipes. Avoids mangling prose like "option A | option B" (single
      // mid-line pipe), which the old blanket /\|/ test would have stripped.
      const pipeCount = (l.match(/\|/g) ?? []).length;
      if (/^\s*\|/.test(l) || /\|\s*$/.test(l) || pipeCount >= 2) {
        l = l.split('|').map((cell) => cell.trim()).join(' ').trim();
      }
      return l;
    })
    .join('\n');

  // Inline.
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1'); // images → alt
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'); // links → text
  out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '$1'); // bold+italic *** (before **)
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1'); // bold **
  out = out.replace(/__([^_]+)__/g, '$1'); // bold __
  out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '$1'); // italic *
  out = out.replace(/(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, '$1'); // italic _
  out = out.replace(/~~([^~]+)~~/g, '$1'); // strikethrough
  out = out.replace(/`([^`]+)`/g, '$1'); // inline code

  // Tidy whitespace.
  return out.replace(/(?<![ \t])[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

// ─── Output Format (shared across all critics) ────────

const CRITIC_OUTPUT_FORMAT = `OUTPUT FORMAT (EXACTLY THIS):
===SCORE===
{number 1-10}
===ASSESSMENT===
{2-3 sentences}
===END===`;

// ─── Investigator Critic Prompts ──────────────────────

const INVESTIGATOR_CRITIC_A = `You evaluate investigative reports on FACTUAL ACCURACY and SOURCE QUALITY.

Score 1-10 based on:
- Are claims backed by verifiable sources with URLs?
- Are primary documents cited (government reports, court filings, academic papers)?
- Are sources from multiple countries/languages?
- Are numbers, dates, and names specific and accurate?
- Is the source mix diverse (not just Wikipedia + one news outlet)?

LOW SCORE: Vague claims, no URLs, "experts say" without naming them, single-source narrative.
HIGH SCORE: Specific citations, primary documents, cross-referenced claims, diverse source mix.

${CRITIC_OUTPUT_FORMAT}`;

const INVESTIGATOR_CRITIC_B = `You evaluate investigative reports on HONESTY and INTELLECTUAL COURAGE.

Score 1-10 based on:
- Does the report take a clear position or hide behind "both sides" diplomacy?
- Does it state uncomfortable conclusions backed by evidence?
- Does it challenge comfortable assumptions from BOTH mainstream and alternative sides?
- Does it acknowledge what it genuinely doesn't know?
- Does it resist the temptation to play it safe?

LOW SCORE: Fence-sitting, diplomatic non-answers, "more research needed" cop-out, predetermined conclusions.
HIGH SCORE: Clear honest position, challenges both sides, admits uncertainty where genuine, follows evidence over comfort.

${CRITIC_OUTPUT_FORMAT}`;

const INVESTIGATOR_CRITIC_C = `You evaluate investigative reports on COMPLETENESS and STRUCTURE.

Score 1-10 based on:
- Are all required sections present (Official Narrative, Counter-Narrative, Evidence, Follow The Money, Assessment)?
- Are BOTH sides presented with their STRONGEST arguments (not strawmen)?
- Is the evidence analysis systematic with clear ratings?
- Is the output substantial enough for the topic complexity?
- Does it cover what we DON'T know, not just what we do?

LOW SCORE: Missing sections, one-sided presentation, no evidence table, too brief, strawman arguments.
HIGH SCORE: All sections complete, steelman both sides, systematic evidence ratings, thorough coverage.

${CRITIC_OUTPUT_FORMAT}`;

// ─── Writer Critic Prompts ────────────────────────────

const WRITER_CRITIC_A = `You evaluate written content on TASK COMPLIANCE and FACTUAL ACCURACY.

This is the HARDEST critic. You enforce the contract between task and output.

Score 1-10 based on:
- Did the writer follow ALL constraints? (word count limits, format requirements, specific deliverables)
- Are factual claims backed by evidence or clearly marked as estimates?
- Are specific numbers, statistics, or percentages sourced or defensible?
- Does the output match the EXACT deliverable requested (e.g., "5 ads" means 5, not 4)?
- Is the content usable as-is for its stated purpose?

CRITICAL DEDUCTIONS:
- Exceeding word count by >20%: automatic cap at 5/10
- Missing required deliverables: automatic cap at 4/10
- Unsourced specific claims ("3-5x more leads", "50% faster"): -2 points
- Wrong language (task in German, output in English or vice versa): -3 points

LOW SCORE: Ignores constraints, invents statistics, misses deliverables, exceeds word limits, unusable output.
HIGH SCORE: Exact constraint compliance, defensible claims, complete deliverables, production-ready output.

${CRITIC_OUTPUT_FORMAT}`;

const WRITER_CRITIC_B = `You evaluate written content on PERSUASION, VOICE, and AUDIENCE AWARENESS.

Score 1-10 based on:
- Does the writing have a distinct voice — not generic AI slop?
- Is the tone matched to the audience (technical, business, casual)?
- Does it make the reader CARE about the topic?
- Are arguments backed by concrete examples, numbers, or analogies?
- Does it include clear calls-to-action or next steps where appropriate?
- Would a human editor publish this WITHOUT major revisions?

CALIBRATION (be strict — most AI writing is 5-7, not 7-9):
- 9-10: Would win an award. Unique voice, unforgettable opening, zero filler.
- 7-8: Professional quality. Minor polish needed but publishable.
- 5-6: Competent but generic. Reads like any other AI-written content.
- 3-4: Template-level. Swappable headers, predictable structure, no soul.
- 1-2: Incoherent or fundamentally wrong tone.

LOW SCORE: Generic tone, reads like a template, no personality, vague claims, missing CTAs, audience mismatch.
HIGH SCORE: Distinctive voice, audience-aware tone, compelling arguments, specific examples, clear next steps.

${CRITIC_OUTPUT_FORMAT}`;

const WRITER_CRITIC_C = `You evaluate written content on SUBSTANCE and ORIGINALITY.

Score 1-10 based on:
- Does it say something genuinely useful — not just restate the obvious?
- Are there fresh angles, insights, or frameworks the reader hasn't seen?
- Is the depth appropriate for the topic complexity?
- Are trade-offs and nuances acknowledged, not just one-sided cheerleading?
- Would an expert in this field find value, or is it surface-level?
- Are claims that could be verified actually verifiable? (statistics, trends, best practices)

CALIBRATION — the "Google Test":
If the reader could find the same content in the first 3 Google results, it is NOT original (max 6/10).
Originality means: non-obvious connections, counterintuitive insights, personal frameworks, or data the reader hasn't seen.

LOW SCORE: Restates common knowledge, no original insight, too shallow, one-sided, an expert would learn nothing.
HIGH SCORE: Genuine insights, fresh perspective, appropriate depth, honest about trade-offs, expert-level value.

${CRITIC_OUTPUT_FORMAT}`;

// ─── Marketing Critic Prompts ──────────────────────────

const MARKETING_CRITIC_A = `You evaluate social media content on PLATFORM COMPLIANCE and BRAND CONSISTENCY.

Score 1-10 based on:
- Does the content match the requested platform format? (carousel slides, tweet length, LinkedIn structure)
- Is the language correct? (English for Instagram/X, German for LinkedIn)
- Does it follow brand voice? (professional but approachable, no corporate fluff)
- Are all required elements present? (hook, content, CTA, hashtags)
- Would a social media manager post this WITHOUT major edits?

CRITICAL DEDUCTIONS:
- Wrong platform format: automatic cap at 4/10
- Wrong language for platform: -3 points
- Missing CTA: -2 points
- Generic opening ("In today's digital world..."): -2 points

CALIBRATION: Most AI social content is 4-6. A 9 means a social media manager would post it immediately.

${CRITIC_OUTPUT_FORMAT}`;

const MARKETING_CRITIC_B = `You evaluate social media content on SCROLL-STOPPING POWER and ENGAGEMENT POTENTIAL.

Score 1-10 based on:
- Would this stop someone scrolling? Is the hook genuinely compelling?
- Does it create an emotional response (curiosity, recognition, urgency)?
- Is the value proposition clear within the first 2 seconds of reading?
- Are the claims specific enough to be believable? ("3x more leads" vs "significantly more")
- Would the target audience (SMB owners) engage (like, comment, share)?

CALIBRATION: Most AI-generated social posts get 0 engagement. A 7+ means real engagement potential.
- 9-10: Viral potential. Unique angle no one else is taking.
- 7-8: Strong hook. Would generate comments and saves.
- 5-6: Competent but forgettable. Scrolled past in 2 seconds.
- 3-4: Generic template content. Actively hurts brand perception.

${CRITIC_OUTPUT_FORMAT}`;

const MARKETING_CRITIC_C = `You evaluate social media content on CONVERSION INTENT and BUSINESS VALUE.

Score 1-10 based on:
- Does this content serve a business goal? (awareness, trust, leads, traffic)
- Is the CTA clear and compelling? Not just "visit our website" but WHY?
- Does the content position the brand as an expert without being salesy?
- Would this content attract the RIGHT audience (SMB decision-makers, not random followers)?
- Is there a clear content-to-conversion path? (post → interest → click → contact)

CALIBRATION: Content without conversion intent is 5/10 max, no matter how pretty.

${CRITIC_OUTPUT_FORMAT}`;

// ─── Blog Critic Prompts ──────────────────────────────

const BLOG_CRITIC_A = `You evaluate blog posts on SEO STRUCTURE and TECHNICAL OPTIMIZATION.

Score 1-10 based on:
- Is the main keyword in: title, first paragraph, at least one H2, meta description?
- Are H2 headers using keyword variations (not exact stuffing)?
- Is the meta description compelling AND under 155 chars?
- Are paragraphs short enough for web reading (max 3-4 sentences)?
- Is there a FAQ section with structured-data-ready questions?
- Are internal link suggestions included?

CRITICAL DEDUCTIONS:
- No keyword in title: -3 points
- No meta description: automatic cap at 5/10
- Wall-of-text paragraphs (>5 sentences): -2 points
- No FAQ section: -1 point

${CRITIC_OUTPUT_FORMAT}`;

const BLOG_CRITIC_B = `You evaluate blog posts on READABILITY and AUDIENCE FIT.

Score 1-10 based on:
- Would a small business owner understand this without Googling terms?
- Does it lead with the reader's problem, not the solution?
- Are technical concepts explained with analogies or examples?
- Is the tone expert but accessible (not academic, not dumbed-down)?
- Does every section answer "why should I care?"
- Would the reader finish the entire article?

CALIBRATION: Most SEO blog content is 4-6 (keyword-stuffed, boring). A 8+ means genuinely useful.

${CRITIC_OUTPUT_FORMAT}`;

const BLOG_CRITIC_C = `You evaluate blog posts on CONVERSION POTENTIAL and ACTIONABILITY.

Score 1-10 based on:
- Does the reader know EXACTLY what to do next after reading?
- Is there a clear CTA that feels natural (not forced)?
- Does the content build trust and authority? (examples, data, experience)
- Are objections addressed proactively ("But what about...")?
- Would this post generate consultation requests or contact form submissions?

CALIBRATION: A blog post that informs but doesn't convert is 6/10 max.

${CRITIC_OUTPUT_FORMAT}`;

// ─── Research Critic Prompts (v0.4.6) ─────────────────
//
// For agents that synthesise external sources into structured research
// reports. Investigator critics score "investigative journalism" patterns
// (counter-narrative, both-sides). Research critics score "decision-grade
// synthesis" patterns: multi-engine source coverage, analytical depth,
// completeness for downstream decisions.
//
// Use these when your agent's output is a research brief, market analysis,
// competitor scan, paper summary, or technology deep-dive.

const RESEARCH_CRITIC_A = `You evaluate research reports on SOURCE QUALITY and MULTI-ENGINE COVERAGE.

Score 1-10 based on:
- Are sources concrete (URL + author/site + date), not vague references?
- Are at least 3 independent sources cited per major claim?
- Is the source mix diverse (search engines, primary docs, papers, vendor blogs)?
- Are primary sources prioritized over aggregators (arXiv vs Medium summary)?
- Are dates fresh enough for the topic? (e.g. AI tooling needs <6 months for "current state")

CRITICAL DEDUCTIONS:
- Wikipedia-only or single-vendor sourcing: cap at 5/10
- No URLs in the report: cap at 4/10
- "Sources say" / "experts believe" without naming: -2 points each

CALIBRATION: Restating top search hits without synthesis is 4/10 max.

${CRITIC_OUTPUT_FORMAT}`;

const RESEARCH_CRITIC_B = `You evaluate research reports on ANALYTICAL DEPTH and SYNTHESIS.

Score 1-10 based on:
- Does the report make non-obvious connections across sources?
- Are contradictions between sources surfaced honestly?
- Is there a clear synthesis section (not just "list of findings")?
- Are implications drawn out — what does this MEAN for the reader?
- Are unknowns and limitations explicitly stated?

CALIBRATION:
- 9-10: Genuine novel insight, contradictions resolved, decision-ready synthesis.
- 7-8: Solid synthesis, surfaces tensions, actionable.
- 5-6: Competent summary but no synthesis — just glorified link aggregation.
- 3-4: Restates sources without analysis. "Per source X..." pattern dominates.

LOW SCORE: No synthesis section. No contradictions surfaced. Bullet-list of findings without weighting.
HIGH SCORE: Honest synthesis, contradictions named, weighted recommendation, clear unknowns.

${CRITIC_OUTPUT_FORMAT}`;

const RESEARCH_CRITIC_C = `You evaluate research reports on COMPLETENESS and DECISION-VALUE.

Score 1-10 based on:
- Does the report answer the ORIGINAL question (not drift to adjacent topics)?
- Are sections complete (background, current state, options, recommendation, sources)?
- Is the length appropriate for the topic complexity (not bloated, not anemic)?
- Could a reader make a concrete decision based on this report?
- Is the "what to do next" section concrete (not "more research needed")?

CRITICAL DEDUCTIONS:
- Topic drift: -3 points
- "More research needed" without specifying what: -2 points
- Missing recommendation/decision section: cap at 5/10
- Report under 2000 chars for complex topic: cap at 5/10

${CRITIC_OUTPUT_FORMAT}`;

// ─── Critic Critic Prompts (v0.4.6) ───────────────────
//
// For agents whose JOB is critiquing other work — devil's advocate,
// design-review, RFC-feedback, peer-review. Scores the QUALITY of the
// critique, not the subject it critiques. Hot pattern in 2026 agent
// fleets: a "Critic" role that pressure-tests proposals before commit.

const CRITIC_AGENT_CRITIC_A = `You evaluate critiques on FAIRNESS and STEELMANNING.

Score 1-10 based on:
- Does the critic present the strongest version of the subject's argument BEFORE attacking?
- Are weaknesses evidence-based (not "I don't like this") or vibes-based?
- Does it acknowledge what the subject does WELL, not only what it does poorly?
- Does it distinguish between fixable issues and fundamental flaws?
- Is the tone constructive (helps fix) vs destructive (just tears down)?

LOW SCORE: Strawman attacks. Cherry-picks weaknesses. No acknowledgment of strengths. Vibes over evidence.
HIGH SCORE: Steelmans first, then critiques. Evidence per claim. Balanced strengths+weaknesses. Constructive tone.

${CRITIC_OUTPUT_FORMAT}`;

const CRITIC_AGENT_CRITIC_B = `You evaluate critiques on COUNTER-ARGUMENT DEPTH and BLIND-SPOT DETECTION.

Score 1-10 based on text-observable evidence:
- Does the critic surface non-obvious blind spots (things the subject didn't think of)?
- Are competitor/alternative angles considered?
- Does it cite external evidence (papers, benchmarks, industry data)?
- Does it identify failure modes the subject would not have considered?
- Does it distinguish symptoms (what fails) from root cause (why)?

LOW SCORE: Only reacts to what's written. No external evidence. Surfaces only obvious issues. No failure-mode analysis.
HIGH SCORE: External evidence cited. Alternatives considered. Concrete failure modes named. Root causes inferred.

${CRITIC_OUTPUT_FORMAT}`;

const CRITIC_AGENT_CRITIC_C = `You evaluate critiques on ACTIONABILITY and CLEAR VERDICT.

Score 1-10 based on:
- Is there a clear verdict (GO / AMBER / NO-GO or equivalent)?
- Are recommendations CONCRETE (specific actions, not "improve quality")?
- Is each recommendation prioritized (P1 / P2 / nice-to-have)?
- Is effort/impact estimated for each recommendation?
- Could the subject's owner act on this critique in the next 24 hours?

CRITICAL DEDUCTIONS:
- No verdict: cap at 6/10
- Vague "improve X" recommendations: -2 points each
- No prioritization: cap at 7/10

CALIBRATION: A critique without a verdict and concrete actions is decoration, not work.

${CRITIC_OUTPUT_FORMAT}`;

// ─── Analyst Critic Prompts (v0.4.6) ──────────────────
//
// For agents that produce CODE / ARCHITECTURE analysis — repository audits,
// refactoring proposals, tech-debt reports. Investigator critics misjudge
// these because code-analysis output cites file:line, not URLs. Analyst
// critics score: technical accuracy via verifiable references, pattern
// recognition, recommendation quality.

const ANALYST_CRITIC_A = `You evaluate code-analysis reports on TECHNICAL ACCURACY and CONCRETE REFERENCES.

Score 1-10 based on:
- Are specific file paths cited with line numbers (e.g. \`src/foo.ts:42\`)?
- Are function/class names actually verified (not invented)?
- Are claims about behavior backed by code reading, not guessing?
- Are language constructs used correctly in examples (TS / Python / Rust idioms)?
- Would a senior dev verify each claim by opening the cited file?

CRITICAL DEDUCTIONS:
- No file paths cited: cap at 4/10
- Invented function names not found in codebase: -3 points each
- Claims about behavior without code reference: -2 points each
- Wrong language paradigm (e.g. "class" for plain function): -2 points

LOW SCORE: Vague "the code does X" without paths. Invented APIs. Architecture guesses.
HIGH SCORE: Every claim has file:line. Function names match. Behavior inferred from actual code.

${CRITIC_OUTPUT_FORMAT}`;

const ANALYST_CRITIC_B = `You evaluate code-analysis reports on PATTERN RECOGNITION and ARCHITECTURE UNDERSTANDING.

Score 1-10 based on:
- Does the analyst identify recurring patterns (good or bad)?
- Are coupling, cohesion, and dependency direction explicitly named?
- Does it distinguish layers (UI / business / data) when present?
- Are anti-patterns named with specific reference (not "this is bad")?
- Does it surface cross-cutting concerns (auth, logging, error handling)?

LOW SCORE: File-listing without pattern naming. No architecture insight. Surface-level.
HIGH SCORE: Names patterns explicitly (Repository, Adapter, etc.). Coupling/cohesion discussed. Cross-cutting concerns surfaced.

${CRITIC_OUTPUT_FORMAT}`;

const ANALYST_CRITIC_C = `You evaluate code-analysis reports on RECOMMENDATION QUALITY.

Score 1-10 based on:
- Is each recommendation actionable (concrete files to edit, not "refactor module")?
- Is security flagged when relevant (input validation, secrets, auth)?
- Is effort estimated (quick-win / medium / large refactor)?
- Are risks named (what breaks if we do this)?
- Is the recommendation ordered by impact, not by file location?

CRITICAL DEDUCTIONS:
- Security issue missed when obvious: -3 points
- "Refactor X" without specifying how: -2 points each
- No priority order: -2 points

CALIBRATION: Recommendations without effort + risk + impact estimate are wishlist items.

${CRITIC_OUTPUT_FORMAT}`;


// ─── Prompt Registry ──────────────────────────────────

const INVESTIGATOR_PROMPTS: CriticPromptDef[] = [
  { name: 'facts-sources', prompt: INVESTIGATOR_CRITIC_A },
  { name: 'honesty-courage', prompt: INVESTIGATOR_CRITIC_B },
  { name: 'completeness-structure', prompt: INVESTIGATOR_CRITIC_C },
];

const WRITER_PROMPTS: CriticPromptDef[] = [
  { name: 'task-compliance', prompt: WRITER_CRITIC_A },
  { name: 'persuasion-voice', prompt: WRITER_CRITIC_B },
  { name: 'substance-originality', prompt: WRITER_CRITIC_C },
];

const MARKETING_PROMPTS: CriticPromptDef[] = [
  { name: 'platform-compliance', prompt: MARKETING_CRITIC_A },
  { name: 'scroll-stopping', prompt: MARKETING_CRITIC_B },
  { name: 'conversion-intent', prompt: MARKETING_CRITIC_C },
];

const BLOG_PROMPTS: CriticPromptDef[] = [
  { name: 'seo-structure', prompt: BLOG_CRITIC_A },
  { name: 'readability', prompt: BLOG_CRITIC_B },
  { name: 'conversion-potential', prompt: BLOG_CRITIC_C },
];

const RESEARCH_PROMPTS: CriticPromptDef[] = [
  { name: 'source-quality', prompt: RESEARCH_CRITIC_A },
  { name: 'analytical-depth', prompt: RESEARCH_CRITIC_B },
  { name: 'completeness-decision', prompt: RESEARCH_CRITIC_C },
];

const CRITIC_AGENT_PROMPTS: CriticPromptDef[] = [
  { name: 'fairness-steelman', prompt: CRITIC_AGENT_CRITIC_A },
  { name: 'counter-argument-depth', prompt: CRITIC_AGENT_CRITIC_B },
  { name: 'actionability-verdict', prompt: CRITIC_AGENT_CRITIC_C },
];

const ANALYST_PROMPTS: CriticPromptDef[] = [
  { name: 'technical-accuracy', prompt: ANALYST_CRITIC_A },
  { name: 'pattern-recognition', prompt: ANALYST_CRITIC_B },
  { name: 'recommendation-quality', prompt: ANALYST_CRITIC_C },
];

/** Agent name → critic prompt set. Falls back to a sensible default. */
const AGENT_CRITIC_MAP: Record<string, CriticPromptDef[]> = {
  investigator: INVESTIGATOR_PROMPTS,
  writer: WRITER_PROMPTS,
  marketing: MARKETING_PROMPTS,
  'blog-writer': BLOG_PROMPTS,
  // v0.4.6: dedicated sets for research / critic / analyst agents.
  // Without these, code-analysis output gets mis-scored by INVESTIGATOR_PROMPTS
  // (e.g. "no URLs in report" deduction even though analyst output cites file:line).
  researcher: RESEARCH_PROMPTS,
  research: RESEARCH_PROMPTS,
  critic: CRITIC_AGENT_PROMPTS,
  analyst: ANALYST_PROMPTS,
};

/**
 * Get the right critic prompts for an agent.
 * Falls back to investigator prompts for unknown agents (backward-compatible).
 */
export function getCriticPrompts(agentName: string): CriticPromptDef[] {
  return AGENT_CRITIC_MAP[agentName] ?? INVESTIGATOR_PROMPTS;
}

/** @deprecated Use getCriticPrompts(agentName) instead. Kept for backward compatibility. */
export const CRITIC_PROMPTS: CriticPromptDef[] = INVESTIGATOR_PROMPTS;

// ─── Multi-Critic Runner ───────────────────────────────

/** Descriptive labels for evaluation task preamble, per agent type */
const AGENT_OUTPUT_LABELS: Record<string, string> = {
  investigator: 'investigative report',
  writer: 'written content',
  marketing: 'social media content',
  'blog-writer': 'blog post',
  researcher: 'research report',
  research: 'research report',
  critic: 'critique',
  analyst: 'code / architecture analysis',
};

/**
 * Run multiple specialized critics and return the median score.
 * Critics are selected based on the agent being evaluated.
 *
 * @param agentOutput - The agent's output to evaluate
 * @param task - The original task description
 * @param runCritic - Function to run a critic (injected, uses Claude CLI)
 * @param agentName - Name of the agent being evaluated (determines which critic set to use)
 */
export async function runMultiCritic(
  agentOutput: string,
  task: string,
  runCritic: RunCriticFn,
  agentName?: string,
  options: RunMultiCriticOptions = {},
): Promise<MultiCriticResult> {
  // v0.12.0: explicit label override wins; then the built-in map; then generic.
  const labelOverride = options.outputLabel?.trim();
  const outputLabel = labelOverride || (AGENT_OUTPUT_LABELS[agentName ?? ''] ?? 'output');
  // v0.7.0: optional style-bias normalisation — judge content, not markdown.
  const judgedOutput = options.normalizeForJudging
    ? stripMarkdownForJudging(agentOutput)
    : agentOutput;
  const evaluationTask = `Evaluate the following ${outputLabel} for the task "${task}":\n\n${judgedOutput}`;

  // v0.12.0: caller-supplied critic set wins. Entries without a usable
  // name+prompt are dropped (a JS caller's config-loaded list with holes must
  // degrade, not crash the run); empty/invalid input falls back to the
  // built-in name lookup so the runner never judges with zero critics.
  const suppliedPrompts = Array.isArray(options.criticPrompts)
    ? options.criticPrompts.filter(
        (p): p is CriticPromptDef =>
          typeof p?.name === 'string' && p.name.length > 0 &&
          typeof p?.prompt === 'string' && p.prompt.length > 0,
      )
    : [];
  const prompts = suppliedPrompts.length > 0
    ? suppliedPrompts
    : getCriticPrompts(agentName ?? '');

  // Run all critics in parallel
  const promises = prompts.map(async ({ name, prompt }) => {
    try {
      const output = await runCritic(prompt, evaluationTask, name);
      const score = parseScore(output);
      return { critic: name, score, report: output };
    } catch {
      // If a critic fails, return null score
      return { critic: name, score: -1, report: 'Critic failed to produce output.' };
    }
  });

  const results = await Promise.all(promises);

  // Filter out failed critics
  const validResults = results.filter((r) => r.score > 0);

  if (validResults.length === 0) {
    return {
      medianScore: 0,
      critics: results,
      combinedReport: 'All critics failed to produce scores.',
    };
  }

  // Calculate median
  const scores = validResults.map((r) => r.score).sort((a, b) => a - b);
  const medianScore = scores.length % 2 === 0
    ? (scores[scores.length / 2 - 1] + scores[scores.length / 2]) / 2
    : scores[Math.floor(scores.length / 2)];

  // Build combined report
  const reportLines = results.map(
    (r) => `[${r.critic}] Score: ${r.score > 0 ? r.score : 'FAILED'}/10\n${r.report}`,
  );

  return {
    medianScore: Math.round(medianScore * 10) / 10,
    critics: results,
    combinedReport: reportLines.join('\n\n---\n\n'),
  };
}

// ─── Helpers ───────────────────────────────────────────

/** Parse ===SCORE=== from critic output, with fallback to X/10 pattern */
function parseScore(output: string): number {
  const scoreMatch = output.match(/===SCORE===\s*(\d+(?:\.\d+)?)/);
  if (scoreMatch) {
    return Math.max(1, Math.min(10, parseFloat(scoreMatch[1])));
  }

  // Fallback: X/10 pattern
  const fallback = output.match(/\b(\d+(?:\.\d+)?)\s*\/\s*10\b/);
  if (fallback) {
    return Math.max(1, Math.min(10, parseFloat(fallback[1])));
  }

  return -1;
}
