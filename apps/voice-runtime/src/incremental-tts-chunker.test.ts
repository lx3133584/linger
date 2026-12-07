import { describe, expect, it } from "vitest";
import {
  applyBoundaryCrossfade,
  IncrementalTtsChunker,
  truncateSpokenLedger,
} from "./incremental-tts-chunker.js";

describe("IncrementalTtsChunker", () => {
  it("emits the first clause aggressively at a comma, then buffers full sentences", () => {
    const chunker = new IncrementalTtsChunker();
    const first = chunker.push("Sure thing, ");
    expect(first).toEqual([]); // below min weight (14)

    const emitted1 = chunker.push(
      "I checked your calendar, and your next meeting is at three. ",
    );
    expect(emitted1.length).toBeGreaterThanOrEqual(2);
    expect(emitted1[0]?.text).toBe("Sure thing, I checked your calendar,");
    expect(emitted1[1]?.text).toBe("and your next meeting is at three.");

    const tail = chunker.flush();
    expect(tail).toEqual([]);
  });

  it("strips streamed <think> blocks even when tags span chunk boundaries", () => {
    const chunker = new IncrementalTtsChunker();
    expect(chunker.push("<thi")).toEqual([]);
    expect(chunker.push("nk>internal reasoning step 1</th")).toEqual([]);
    const out = chunker.push(
      "ink>It is Friday today, and the weather is clear.",
    );
    const rest = chunker.flush();
    const combined = [...out, ...rest].map((c) => c.text).join(" ");
    expect(combined).not.toContain("internal reasoning");
    expect(combined).toContain("It is Friday today,");
    expect(combined).toContain("and the weather is clear.");
  });

  it("emits first non-ASCII clause quickly without waiting for a period", () => {
    const chunker = new IncrementalTtsChunker();
    // 5 CJK chars + fullwidth comma = 21 weighted units (>= 14)
    const emitted = chunker.push("\u4eca\u5929\u5929\u6c14\u597d\uff0c");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.text).toBe("\u4eca\u5929\u5929\u6c14\u597d\uff0c");
  });

  it("holds the first clause until terminal punctuation when splitFirstClauseOnComma is false", () => {
    const chunker = new IncrementalTtsChunker({
      firstClauseMinWeight: 24,
      firstClauseForceWeight: 96,
      splitFirstClauseOnComma: false,
    });
    // Mid-sentence comma fragment ("Hi, about the meeting review,") must stay buffered.
    const mid = chunker.push(
      "\u55e8\uff0c\u521a\u624d\u8bf4\u7684\u4f1a\u8bae\u56de\u987e\uff0c",
    );
    expect(mid).toEqual([]);

    // Completing the sentence with a question mark emits the whole sentence as one clause.
    const done = chunker.push("\u662f\u5148\u4e0d\u67e5\u4e86\u5417\uff1f");
    expect(done).toHaveLength(1);
    expect(done[0]?.text).toBe(
      "\u55e8\uff0c\u521a\u624d\u8bf4\u7684\u4f1a\u8bae\u56de\u987e\uff0c\u662f\u5148\u4e0d\u67e5\u4e86\u5417\uff1f",
    );
    expect(chunker.flush()).toEqual([]);
  });

  it("does not split on decimal points", () => {
    const chunker = new IncrementalTtsChunker();
    const out = [
      ...chunker.push("The latency dropped to 0.65 seconds today."),
      ...chunker.flush(),
    ];
    expect(out).toHaveLength(1);
    expect(out[0]?.text).toBe("The latency dropped to 0.65 seconds today.");
  });

  it("smoothly crossfades boundary samples", () => {
    const prev = new Int16Array([1000, 1000, 1000, 1000]);
    const next = new Int16Array([-1000, -1000, -1000, -1000]);
    const blended = applyBoundaryCrossfade(prev, next, 3);
    expect(blended[0]).toBe(500);
    expect(blended[1]).toBe(0);
    expect(blended[2]).toBe(-500);
    expect(blended[3]).toBe(-1000);
  });

  it("truncates spoken ledger to exact played duration on barge-in", () => {
    const ledger = [
      { text: "First clause played fully.", startMs: 0, durationMs: 1000 },
      {
        text: "Second clause interrupted halfway through.",
        startMs: 1000,
        durationMs: 2000,
      },
      { text: "Third clause never heard.", startMs: 3000, durationMs: 1500 },
    ];
    const truncated = truncateSpokenLedger(ledger, 2000);
    expect(truncated).toContain("First clause played fully.");
    expect(truncated).toContain("Second clause");
    expect(truncated).not.toContain("Third clause");
    expect(truncateSpokenLedger(ledger, 0)).toBe("");
  });
});
