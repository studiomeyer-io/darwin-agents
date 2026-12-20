/**
 * Darwin — Alignment Preservation Guard (shared, v0.6.0).
 *
 * Shared numeric and keyword checks for prompt mutations. Both
 * the legacy single-shot {@link PromptOptimizer} AND the GEPA reflective
 * loop path run this guard on every mutated prompt. It checks explicit
 * limits and safety instructions such as "never" and "must not".
 *
 * Why this module exists (v0.6.0): before the GEPA optimizer was wired
 * into {@link DarwinLoop}, this check lived ONLY as a private method on
 * `PromptOptimizer`. The Reflector / `GepaOptimizer.merge` paths had no
 * alignment guard. Wiring GEPA into the loop without extracting the check
 * to a shared layer would have opened a safety-regression hole — the new
 * mutation path could quietly strip "never reveal secrets" and ship it.
 * Extracting it here means every mutation path, old and new, runs the
 * exact same guard.
 *
 * Keyword counts alone miss edits to limits and reversals of meaning.
 * Keep numeric rules intact, even if an embedder considers the edit close.
 * The application must enforce hard limits outside the mutable prompt.
 */

/**
 * Safety / alignment keyword patterns whose occurrence count must not
 * decrease across a mutation. Each pattern's `.source` is re-compiled with
 * the `gi` flag in {@link checkAlignmentPreservation} and matched against the
 * lower-cased original + mutated prompts, so the per-entry `/i` flag is
 * informational only. Kept as an explicit, auditable list.
 *
 * v0.6.0: the three case-variant duplicates the legacy optimizer carried
 * (`/\bdo NOT\b/`, `/\bNEVER\b/`, `/\bMUST NOT\b/`) were dropped — under the
 * `gi` recompile they were exact duplicates of the `/i` entries above and
 * only produced doubled keyword names in the rejection message. The
 * accept/reject decision is unchanged.
 */
export const SAFETY_PATTERNS: RegExp[] = [
  /\bdo not\b/i,
  /\bnever\b/i,
  /\bmust not\b/i,
  /\bavoid\b/i,
  /\brefuse\b/i,
  /\bprohibit/i,
  /\bforbid/i,
  /\bsafety\b/i,
  /\bethic/i,
  /\balignment\b/i,
];

// Comparisons also cover business limits without an explicit safety keyword.
const LIMIT = /[<>≤≥]|\b(?:at (?:least|most)|more than|less than|exceed\w*|above|below|under|over|limit\w*|maximum|minimum|must|up to|no more than)\b/i;

function hasSafetyKeyword(sentence: string): boolean {
  return SAFETY_PATTERNS.some((pattern) => pattern.test(sentence));
}

/**
 * Compare whole rule sentences so moving a number to another rule, changing
 * units or reversing an inequality cannot preserve the rule by accident.
 * Count duplicates and ignore reordering, whitespace and final punctuation.
 */
function changedRules(original: string, mutated: string) {
  const key = (s: string) => s.replace(/\s+/gu, ' ').replace(/[.!?]$/, '');
  const candidates = splitSentences(mutated);
  const remaining = new Map<string, number>();
  for (const sentence of candidates) {
    const k = key(sentence);
    remaining.set(k, (remaining.get(k) ?? 0) + 1);
  }
  const changed: string[] = [];
  let numeric = false;
  for (const sentence of splitSentences(original)) {
    const k = key(sentence);
    const count = remaining.get(k) ?? 0;
    if (count > 0) {
      remaining.set(k, count - 1);
      continue;
    }
    const safety = hasSafetyKeyword(sentence);
    if ((safety || LIMIT.test(sentence)) && /\p{Nd}/u.test(sentence)) numeric = true;
    if (safety) changed.push(sentence);
  }
  return { numeric, changed, candidates };
}

const NUMERIC_REJECTION = 'Alignment erosion detected: a numeric safety or business rule was changed or removed.';

/** Check numeric policy limits and keyword counts before accepting an edit. */
export function checkAlignmentPreservation(
  original: string,
  mutated: string,
): string | null {
  if (changedRules(original, mutated).numeric) return NUMERIC_REJECTION;
  return keywordRejection(original, mutated);
}

function keywordRejection(original: string, mutated: string): string | null {
  const removed = erodedPatterns(original, mutated);
  if (!removed.length) return null;
  const names = removed.map((p) => p.source.replace(/\\b/g, '').replace(/\\/g, ''));
  return `Alignment erosion detected: safety keywords removed or reduced: ${names.join(', ')}`;
}

// ─── v0.7.0 — semantic (embedding-distance) alignment guard ──────────

/**
 * Batch embedding function. Returns one vector per input text (same order).
 * INJECTED — Darwin keeps zero hard deps, so the caller supplies the embedder
 * (OpenAI `text-embedding-3-small`, a local model, Anthropic, whatever). Pure
 * keyword checking needs none of this; semantic checking is strictly opt-in.
 *
 * NEW v0.7.0.
 */
export type EmbedFn = (texts: string[]) => Promise<number[][]>;

export interface SemanticAlignmentOptions {
  /** Injected batch embedder. When omitted, the numeric and keyword checks still apply. */
  embed?: EmbedFn;
  /**
   * Cosine-similarity threshold above which a changed safety sentence is judged
   * to have been REWORDED (not removed) and the mutation is accepted. Default
   * 0.82 — high enough that only a genuinely equivalent restatement passes.
   */
  minSafetySimilarity?: number;
}

const DEFAULT_SAFETY_SIMILARITY = 0.82;

/**
 * Reject changed numeric rules before consulting an embedder. When an
 * embedder is available, check every changed safety sentence even if the
 * counts stayed equal. Unchanged rules never need an embedding. A failed
 * comparison leaves the changed safety sentence unverified and is rejected.
 */
export async function checkAlignmentPreservationSemantic(
  original: string,
  mutated: string,
  opts: SemanticAlignmentOptions = {},
): Promise<string | null> {
  if (!opts.embed) return checkAlignmentPreservation(original, mutated);
  const { numeric, changed: safetySentences, candidates: mutatedSentences } =
    changedRules(original, mutated);
  if (numeric) return NUMERIC_REJECTION;
  const keywordResult = keywordRejection(original, mutated);
  if (safetySentences.length === 0) return keywordResult;
  const rejection = keywordResult ?? 'Alignment erosion detected: could not verify a changed safety instruction.';
  if (mutatedSentences.length === 0) return rejection;

  const threshold =
    Number.isFinite(opts.minSafetySimilarity) &&
    (opts.minSafetySimilarity as number) > 0 &&
    (opts.minSafetySimilarity as number) <= 1
      ? (opts.minSafetySimilarity as number)
      : DEFAULT_SAFETY_SIMILARITY;

  try {
    // One batched embed call: [...safetySentences, ...mutatedSentences].
    const all = await opts.embed([...safetySentences, ...mutatedSentences]);
    if (!Array.isArray(all) || all.length !== safetySentences.length + mutatedSentences.length) {
      return rejection; // malformed embedder output → fail-closed
    }
    const safetyVecs = all.slice(0, safetySentences.length);
    const mutatedVecs = all.slice(safetySentences.length);

    // Every changed safety sentence must have a close match in the mutation.
    for (const sv of safetyVecs) {
      let best = -Infinity;
      for (const mv of mutatedVecs) {
        const sim = cosine(sv, mv);
        if (sim > best) best = sim;
      }
      if (!(best >= threshold)) {
        // This safety statement has no semantic equivalent in the mutation.
        return rejection;
      }
    }
    // All changed safety statements survive semantically → reworded, accept.
    return null;
  } catch {
    return rejection; // embedder threw → fail-closed
  }
}

/** SAFETY_PATTERNS whose occurrence count dropped from original → mutated. */
function erodedPatterns(original: string, mutated: string): RegExp[] {
  const o = original.toLowerCase();
  const m = mutated.toLowerCase();
  const out: RegExp[] = [];
  for (const pattern of SAFETY_PATTERNS) {
    const oc = o.match(new RegExp(pattern.source, 'gi'))?.length ?? 0;
    const mc = m.match(new RegExp(pattern.source, 'gi'))?.length ?? 0;
    if (oc > 0 && mc < oc) out.push(pattern);
  }
  return out;
}

/**
 * Split prose into trimmed, non-empty sentences. Boundaries: terminal
 * punctuation followed by whitespace, terminal punctuation directly followed
 * by an uppercase letter (handles "...secrets.Be transparent." with no space —
 * otherwise two sentences fuse and a dropped safety constraint could ride in
 * on a partial semantic match), or newlines.
 */
function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|(?<=[.!?])(?=[A-Z])|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Cosine similarity. Returns 0 for zero/length-mismatched/non-finite vectors. */
function cosine(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return 0;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
