import { describe, expect, it, vi } from "vitest";
import {
  AcousticTurnController,
  LocalInferenceEotDetector,
} from "./turn-controller.js";

function stepVad(
  controller: AcousticTurnController,
  throughMs: number,
  speech: boolean,
) {
  return controller.onVadActivity({
    throughSample: Math.round(throughMs * 16),
    speech,
    levelDb: speech ? -22 : -60,
    probability: speech ? 0.9 : 0.05,
  });
}

describe("AcousticTurnController", () => {
  it("commits rapidly (~180-192ms) when acoustic EOT score is high", async () => {
    const predict = vi.fn().mockResolvedValue(0.88);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
    });
    controller.pushAudio16k(new Int16Array(16_000));

    expect(await stepVad(controller, 32, true)).toEqual([
      { type: "speech_started" },
    ]);
    await stepVad(controller, 500, true);
    controller.updateTranscript("What time is my next meeting?");

    // 160 ms pause evaluates EOT (0.88) and triggers speculation before 180 ms commit.
    const at160 = await stepVad(controller, 660, false);
    expect(at160.map((e) => e.type)).toEqual(["speculate"]);
    expect(predict).toHaveBeenCalledTimes(1);

    // 192 ms pause commits immediately (< 200 ms EOU wait).
    const at192 = await stepVad(controller, 692, false);
    expect(at192).toHaveLength(1);
    expect(at192[0]).toMatchObject({
      type: "commit",
      transcript: "What time is my next meeting?",
      eotProbability: 0.88,
      eouWaitMs: 192,
    });
  });

  it("holds open during mid-thought hesitation when EOT score is low and cancels speculation if user resumes", async () => {
    const predict = vi.fn().mockResolvedValue(0.2);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
    });
    controller.pushAudio16k(new Int16Array(16_000));

    await stepVad(controller, 100, true);
    controller.updateTranscript("I was thinking maybe we should");

    // Even at 500 ms silence, low EOT keeps the turn open (patient 900 ms).
    expect(await stepVad(controller, 260, false)).toEqual([]);
    expect(await stepVad(controller, 600, false)).toEqual([]);

    // User resumes speaking; turn continues without cutting them off.
    expect(await stepVad(controller, 640, true)).toEqual([]);
    controller.updateTranscript(
      "I was thinking maybe we should move it to Friday.",
    );

    predict.mockResolvedValue(0.85);
    await stepVad(controller, 840, false); // 200 ms -> evaluates EOT & commits
    expect(predict).toHaveBeenCalledTimes(2);
  });

  it("releases short confirmations without hitting patient ceiling", async () => {
    const predict = vi.fn().mockResolvedValue(0.42);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
    });
    controller.pushAudio16k(new Int16Array(8_000));

    await stepVad(controller, 100, true);
    controller.updateTranscript("Yes");
    const at160 = await stepVad(controller, 260, false);
    expect(at160.map((e) => e.type)).toEqual(["speculate"]);

    const at250 = await stepVad(controller, 350, false);
    expect(at250.map((e) => e.type)).toEqual(["commit"]);
  });

  it("holds the turn open for delayed/batch local ASR and commits as soon as transcript arrives", async () => {
    const predict = vi.fn().mockResolvedValue(0.85);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      maxAsrWaitMs: 3_000,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    expect(await stepVad(controller, 32, true)).toEqual([
      { type: "speech_started" },
    ]);
    await stepVad(controller, 500, true);

    // Silence crosses fastCommitSilenceMs (180 ms) and mediumCommitSilenceMs (450 ms)
    // before batch local ASR finishes decoding: turn must stay open, not drop.
    expect(await stepVad(controller, 700, false)).toEqual([]);
    expect(await stepVad(controller, 1_500, false)).toEqual([]);
    expect(controller.inTurn).toBe(true);

    // Local ASR finishes decoding 1.5 s later -> immediate commit!
    const committed = controller.onTranscript("Hello from local ASR", {
      isFinal: true,
    });
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      type: "commit",
      transcript: "Hello from local ASR",
      eotProbability: 0.85,
    });
    expect(controller.inTurn).toBe(false);
  });

  it("never commits a truncated partial when requireFinalForCommit is enabled for local batch ASR", async () => {
    const predict = vi.fn().mockResolvedValue(0.9);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      requireFinalForCommit: true,
      preemptSilenceMs: 280,
      fastCommitSilenceMs: 480,
      shortUtteranceSilenceMs: 480,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    expect(await stepVad(controller, 32, true)).toEqual([
      { type: "speech_started" },
    ]);
    // Early partial only captured the opening words while user kept talking.
    await stepVad(controller, 450, true);
    expect(controller.onTranscript("Do you know.", { isFinal: false })).toEqual(
      [],
    );
    await stepVad(controller, 1_800, true);

    // Silence reaches 480 ms before local ASR finishes decoding the full utterance:
    // must request_final and wait instead of committing "Do you know.".
    expect(await stepVad(controller, 2_100, false)).toEqual([]);
    expect(await stepVad(controller, 2_300, false)).toEqual([
      { type: "request_final" },
    ]);
    expect(controller.inTurn).toBe(true);

    // A stale partial still must not commit.
    expect(
      controller.onTranscript("Do you know what", { isFinal: false }),
    ).toEqual([]);
    expect(controller.inTurn).toBe(true);

    // Once the complete final arrives, commit immediately with the full sentence.
    const committed = controller.onTranscript(
      "Do you know what meetings I have this afternoon?",
      { isFinal: true },
    );
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      type: "commit",
      transcript: "Do you know what meetings I have this afternoon?",
    });
    expect(controller.inTurn).toBe(false);
  });

  it("does not emit speculation on mid-sentence finals when requireFinalForCommit disables speculation", async () => {
    const predict = vi.fn().mockResolvedValue(0.55);
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      requireFinalForCommit: true,
      preemptSilenceMs: 240,
      fastCommitSilenceMs: 360,
      mediumCommitSilenceMs: 560,
      shortUtteranceSilenceMs: 360,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    expect(await stepVad(controller, 32, true)).toEqual([
      { type: "speech_started" },
    ]);
    await stepVad(controller, 600, true);

    // Pause reaches 280 ms: EOT evaluates (0.55 -> medium 560 ms), local ASR
    // closes clause 1 and delivers a final. Must NOT speculate.
    expect(await stepVad(controller, 880, false)).toEqual([]);
    expect(
      controller.onTranscript("Yeah, by the way,", { isFinal: true }),
    ).toEqual([]);
    expect(await stepVad(controller, 1_000, false)).toEqual([]);
    expect(controller.speculatedTranscript).toBeUndefined();

    // User resumes speaking: no speculation_canceled is emitted.
    expect(await stepVad(controller, 1_060, true)).toEqual([]);
    await stepVad(controller, 1_800, true);

    // User finishes sentence; local ASR decodes full final and commits cleanly.
    predict.mockResolvedValue(0.85);
    expect(await stepVad(controller, 2_060, false)).toEqual([]);
    expect(
      controller.onTranscript(
        "Yeah, by the way, please search for recent AI news.",
        { isFinal: true },
      ),
    ).toEqual([]);
    const committed = await stepVad(controller, 2_180, false);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      type: "commit",
      transcript: "Yeah, by the way, please search for recent AI news.",
    });
  });

  it("discards stale async EOT predictions when reset, muted, or speech resumes mid-inference", async () => {
    let resolvePredict!: (value: number) => void;
    const predict = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          resolvePredict = resolve;
        }),
    );
    const controller = new AcousticTurnController({
      eotDetector: { predict },
      preemptSilenceMs: 160,
      fastCommitSilenceMs: 180,
    });
    controller.pushAudio16k(new Int16Array(16_000));

    await stepVad(controller, 32, true);
    await stepVad(controller, 500, true);
    controller.updateTranscript("Hello there");

    // Start async EOT evaluation at 180 ms silence.
    const pendingVad = stepVad(controller, 680, false);
    // A concurrent silence frame while predict() is in flight must not start a
    // second predict() call or commit prematurely.
    expect(await stepVad(controller, 712, false)).toEqual([]);
    expect(predict).toHaveBeenCalledTimes(1);

    // Flushing on mute invalidates the in-flight EOT prediction.
    const muted = controller.flushOnMute();
    expect(muted).toHaveLength(1);
    expect(muted[0]).toMatchObject({
      type: "commit",
      transcript: "Hello there",
    });

    resolvePredict(0.95);
    expect(await pendingVad).toEqual([]);
    expect(controller.inTurn).toBe(false);
  });

  it("runs real native @livekit/local-inference EOT prediction cleanly", async () => {
    LocalInferenceEotDetector.prewarm();
    const detector = LocalInferenceEotDetector.open();
    const pcm = new Int16Array(16_000 * 2);
    // Prime the native ONNX session once before measuring a steady-state call.
    await detector.predict(pcm);
    const started = performance.now();
    const prob = await detector.predict(pcm);
    const elapsedMs = performance.now() - started;
    expect(prob).toBeGreaterThanOrEqual(0);
    expect(prob).toBeLessThanOrEqual(1);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});
