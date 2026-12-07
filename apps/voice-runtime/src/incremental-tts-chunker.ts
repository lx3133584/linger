import {
  interSegmentPauseMs,
  sanitizeTextForSpeech,
  weightedSpeechLength,
} from "./tts-text.js";

const FIRST_CLAUSE_MIN_WEIGHT = 14;
const FIRST_CLAUSE_FORCE_WEIGHT = 42;
const LATER_CLAUSE_MIN_WEIGHT = 28;
const LATER_CLAUSE_MAX_WEIGHT = 140;
const TERMINAL_PUNCT = new Set([
  ".",
  "!",
  "?",
  "\u3002",
  "\uff01",
  "\uff1f",
  "\u2026",
  "\n",
]);
const CLAUSE_PUNCT = new Set([
  ",",
  ";",
  ":",
  "\u3001",
  "\uff0c",
  "\uff1b",
  "\uff1a",
  "\u2014",
  "\u2013",
]);
const DEFAULT_CROSSFADE_SAMPLES_24K = 120; // 5 ms at 24 kHz

export interface EmittedSpeechClause {
  readonly index: number;
  readonly text: string;
  readonly pauseAfterMs: number;
}

export interface IncrementalTtsChunkerOptions {
  readonly speed?: number;
  readonly firstClauseMinWeight?: number;
  readonly firstClauseForceWeight?: number;
  readonly laterClauseMinWeight?: number;
  readonly laterClauseMaxWeight?: number;
  /**
   * When false, the opening clause waits for a terminal sentence boundary
   * rather than splitting on commas/semicolons unless `firstClauseForceWeight`
   * is reached. Preferred for frame-streaming autoregressive TTS (MOSS), which
   * starts audio in ~160 ms regardless of length and can miss EOS on dangling
   * comma fragments.
   */
  readonly splitFirstClauseOnComma?: boolean;
}

/**
 * Incrementally converts a streaming LLM token sequence into TTS-ready clauses.
 *
 * Strips `<think>...</think>` reasoning blocks and Markdown formatting on the
 * fly, emits the very first clause aggressively at the earliest natural clause
 * boundary (or soft word boundary) to minimize time-to-first-audio, and groups
 * subsequent clauses into fuller sentences while the first clause plays.
 */
export class IncrementalTtsChunker {
  readonly #speed: number;
  readonly #firstMinWeight: number;
  readonly #firstForceWeight: number;
  readonly #laterMinWeight: number;
  readonly #laterMaxWeight: number;
  readonly #splitFirstClauseOnComma: boolean;
  #rawCarry = "";
  #insideThink = false;
  #pending = "";
  #emittedCount = 0;

  constructor(options: IncrementalTtsChunkerOptions = {}) {
    this.#speed = options.speed ?? 1.0;
    this.#firstMinWeight =
      options.firstClauseMinWeight ?? FIRST_CLAUSE_MIN_WEIGHT;
    this.#firstForceWeight =
      options.firstClauseForceWeight ?? FIRST_CLAUSE_FORCE_WEIGHT;
    this.#laterMinWeight =
      options.laterClauseMinWeight ?? LATER_CLAUSE_MIN_WEIGHT;
    this.#laterMaxWeight =
      options.laterClauseMaxWeight ?? LATER_CLAUSE_MAX_WEIGHT;
    this.#splitFirstClauseOnComma = options.splitFirstClauseOnComma ?? true;
  }

  get emittedCount(): number {
    return this.#emittedCount;
  }

  push(delta: string): EmittedSpeechClause[] {
    if (!delta) return [];
    const visible = this.#stripThinkTags(delta);
    if (!visible) return [];
    this.#pending += visible;
    return this.#drain(false);
  }

  flush(): EmittedSpeechClause[] {
    // Discard any unclosed trailing think block; flush remaining visible text.
    if (!this.#insideThink && this.#rawCarry) {
      this.#pending += this.#rawCarry;
      this.#rawCarry = "";
    }
    return this.#drain(true);
  }

  reset(): void {
    this.#rawCarry = "";
    this.#insideThink = false;
    this.#pending = "";
    this.#emittedCount = 0;
  }

  #stripThinkTags(delta: string): string {
    let text = this.#rawCarry + delta;
    this.#rawCarry = "";
    let out = "";
    while (text.length > 0) {
      if (this.#insideThink) {
        const closeIdx = text.indexOf("</think>");
        if (closeIdx >= 0) {
          text = text.slice(closeIdx + "</think>".length);
          this.#insideThink = false;
          continue;
        }
        // Keep up to 7 trailing chars in case "</think>" is split across chunks.
        const keep = Math.min(text.length, "</think>".length - 1);
        this.#rawCarry = text.slice(text.length - keep);
        break;
      }
      const openIdx = text.indexOf("<think>");
      if (openIdx >= 0) {
        out += text.slice(0, openIdx);
        text = text.slice(openIdx + "<think>".length);
        this.#insideThink = true;
        continue;
      }
      // Keep a partial trailing "<think" prefix across chunks.
      const lastLt = text.lastIndexOf("<");
      if (
        lastLt >= 0 &&
        text.length - lastLt < "<think>".length &&
        "<think>".startsWith(text.slice(lastLt))
      ) {
        out += text.slice(0, lastLt);
        this.#rawCarry = text.slice(lastLt);
        break;
      }
      out += text;
      break;
    }
    return out;
  }

  #drain(final: boolean): EmittedSpeechClause[] {
    const clauses: EmittedSpeechClause[] = [];
    while (this.#pending.length > 0) {
      const isFirst = this.#emittedCount === 0;
      const cutIndex = this.#findCutIndex(this.#pending, isFirst, final);
      if (cutIndex <= 0) break;
      const rawSlice = this.#pending.slice(0, cutIndex);
      this.#pending = this.#pending.slice(cutIndex);
      const cleaned = sanitizeTextForSpeech(rawSlice);
      if (!cleaned) continue;
      const clause: EmittedSpeechClause = {
        index: this.#emittedCount,
        text: cleaned,
        pauseAfterMs: interSegmentPauseMs(cleaned, this.#speed),
      };
      this.#emittedCount += 1;
      clauses.push(clause);
    }
    return clauses;
  }

  #findCutIndex(buffer: string, isFirst: boolean, final: boolean): number {
    if (final) return buffer.length;

    let weight = 0;
    let lastClauseIdx = -1;
    let lastSpaceIdx = -1;
    let lastNonAsciiIdx = -1;
    const minWeight = isFirst ? this.#firstMinWeight : this.#laterMinWeight;
    const forceWeight = isFirst ? this.#firstForceWeight : this.#laterMaxWeight;

    for (let i = 0; i < buffer.length; i += 1) {
      const ch = buffer[i]!;
      const code = ch.codePointAt(0) ?? 0;
      weight += code > 0x7f ? 3.5 : 1;

      if (TERMINAL_PUNCT.has(ch)) {
        // Avoid splitting decimal numbers like "3.14" on a period.
        if (
          ch === "." &&
          i > 0 &&
          /\d/u.test(buffer[i - 1]!) &&
          (i + 1 >= buffer.length || /\d/u.test(buffer[i + 1]!))
        ) {
          continue;
        }
        if (weight >= minWeight) {
          return i + 1;
        }
      } else if (CLAUSE_PUNCT.has(ch)) {
        lastClauseIdx = i + 1;
        if (isFirst && this.#splitFirstClauseOnComma && weight >= minWeight) {
          return i + 1;
        }
      } else if (ch === " ") {
        lastSpaceIdx = i + 1;
      } else if (code > 0x7f) {
        lastNonAsciiIdx = i + 1;
      }

      if (weight >= forceWeight) {
        if (lastClauseIdx > 0) return lastClauseIdx;
        if (lastSpaceIdx > 0) return lastSpaceIdx;
        if (lastNonAsciiIdx > 0) return lastNonAsciiIdx;
        return i + 1;
      }
    }
    return -1;
  }
}

/**
 * Applies a short linear crossfade across the boundary between two PCM16
 * segments to prevent clicks when stitching independently synthesized clauses.
 */
export function applyBoundaryCrossfade(
  previousTail: Int16Array,
  nextChunk: Int16Array,
  crossfadeSamples = DEFAULT_CROSSFADE_SAMPLES_24K,
): Int16Array {
  const n = Math.min(crossfadeSamples, previousTail.length, nextChunk.length);
  if (n <= 0) return nextChunk;
  const output = new Int16Array(nextChunk);
  const tailOffset = previousTail.length - n;
  for (let i = 0; i < n; i += 1) {
    const alpha = (i + 1) / (n + 1);
    const prevSample = previousTail[tailOffset + i]!;
    const nextSample = nextChunk[i]!;
    output[i] = Math.round(prevSample * (1 - alpha) + nextSample * alpha);
  }
  return output;
}

export interface SpokenClauseLedgerEntry {
  readonly text: string;
  readonly startMs: number;
  readonly durationMs: number;
}

/**
 * Truncates an interrupted assistant reply to only the portion physically
 * heard by the user up to `playedMs`, preventing context drift across turns.
 */
export function truncateSpokenLedger(
  entries: readonly SpokenClauseLedgerEntry[],
  playedMs: number,
): string {
  if (entries.length === 0 || !Number.isFinite(playedMs) || playedMs <= 0) {
    return "";
  }
  const parts: string[] = [];
  for (const entry of entries) {
    if (playedMs <= entry.startMs) break;
    const endMs = entry.startMs + Math.max(0, entry.durationMs);
    if (playedMs >= endMs || entry.durationMs <= 0) {
      parts.push(entry.text);
      continue;
    }
    const fraction = Math.max(
      0,
      Math.min(1, (playedMs - entry.startMs) / entry.durationMs),
    );
    const totalWeight = weightedSpeechLength(entry.text);
    const targetWeight = totalWeight * fraction;
    let accumulated = 0;
    let cut = 0;
    let lastSpace = 0;
    for (let i = 0; i < entry.text.length; i += 1) {
      const ch = entry.text[i]!;
      const code = ch.codePointAt(0) ?? 0;
      accumulated += code > 0x7f ? 3.5 : 1;
      if (ch === " ") lastSpace = i;
      cut = i + 1;
      if (accumulated >= targetWeight) break;
    }
    // Snap ASCII cuts back to a word boundary when partial mid-word.
    const rawPrefix =
      cut < entry.text.length &&
      lastSpace > 0 &&
      /[A-Za-z0-9]/u.test(entry.text[cut - 1] ?? "") &&
      /[A-Za-z0-9]/u.test(entry.text[cut] ?? "")
        ? entry.text.slice(0, lastSpace)
        : entry.text.slice(0, cut);
    const trimmed = rawPrefix.trim();
    if (trimmed) parts.push(trimmed);
    break;
  }
  return parts
    .reduce((acc, part) => {
      if (!acc) return part;
      const lastCode = acc.codePointAt(acc.length - 1) ?? 0;
      return lastCode > 0x7f ? `${acc}${part}` : `${acc} ${part}`;
    }, "")
    .trim();
}
