import type { ASREvent, ASRProvider, ASRStream } from "../src/asr.js";
import {
  CascadedLiveSession,
  type CascadedLiveTurnMetrics,
} from "../src/cascaded-live.js";
import type { CascadedLlmStreamEvent } from "../src/cascaded-llm.js";
import { IncrementalTtsChunker } from "../src/incremental-tts-chunker.js";
import { LocalInferenceEotDetector } from "../src/turn-controller.js";
import {
  SileroSpeechActivityDetector,
  type SpeechActivity,
  type SpeechActivityDetector,
} from "../src/voice-activity.js";

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx]!;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function voicedTone24k(durationSec: number): Int16Array {
  const n = Math.round(24_000 * durationSec);
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i += 1) {
    pcm[i] = Math.round(Math.sin((i / 24_000) * Math.PI * 2 * 240) * 6500);
  }
  return pcm;
}

function createBenchAsr() {
  const queue: ASREvent[] = [];
  let waiter: (() => void) | undefined;
  let closed = false;
  const push = (event: ASREvent) => {
    queue.push(event);
    waiter?.();
    waiter = undefined;
  };
  const stream: ASRStream = {
    sendPCM: async () => undefined,
    finish: async () => undefined,
    close: async () => {
      closed = true;
      waiter?.();
      waiter = undefined;
    },
    async *events() {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (closed) return;
        await new Promise<void>((r) => {
          waiter = r;
        });
      }
    },
  };
  const provider: ASRProvider = { open: async () => stream };
  return { provider, push };
}

function createScriptedVad(speechSchedule: boolean[]): SpeechActivityDetector {
  let cursor = 0;
  let throughSample = 0;
  return {
    async pushPCM(frame: Int16Array): Promise<SpeechActivity[]> {
      const windows = Math.max(1, Math.floor(frame.length / 512));
      const out: SpeechActivity[] = [];
      for (let i = 0; i < windows; i += 1) {
        const speech = speechSchedule[cursor] ?? false;
        cursor += 1;
        throughSample += 512;
        out.push({
          throughSample,
          speech,
          levelDb: speech ? -20 : -62,
          probability: speech ? 0.93 : 0.04,
        });
      }
      return out;
    },
    close() {
      // no-op
    },
  };
}

async function benchNativeVadAndEot() {
  const vad = await SileroSpeechActivityDetector.open();
  LocalInferenceEotDetector.prewarm();
  const eot = LocalInferenceEotDetector.open();

  const frame32ms = new Int16Array(512);
  for (let i = 0; i < frame32ms.length; i += 1) {
    frame32ms[i] = Math.round(
      Math.sin((i / 16_000) * Math.PI * 2 * 180) * 5000,
    );
  }
  const eotWindow = new Int16Array(19_200);
  for (let i = 0; i < eotWindow.length; i += 1) {
    eotWindow[i] = Math.round(
      Math.sin((i / 16_000) * Math.PI * 2 * 180) * (i < 15_000 ? 5000 : 10),
    );
  }

  // Warm up JIT / native runtime.
  await vad.pushPCM(frame32ms);
  await eot.predict(eotWindow);

  const vadTimes: number[] = [];
  for (let i = 0; i < 40; i += 1) {
    const t0 = performance.now();
    await vad.pushPCM(frame32ms);
    vadTimes.push(performance.now() - t0);
  }

  const eotTimes: number[] = [];
  let lastScore = 0;
  for (let i = 0; i < 20; i += 1) {
    const t0 = performance.now();
    lastScore = await eot.predict(eotWindow);
    eotTimes.push(performance.now() - t0);
  }
  vad.close();

  return {
    vadP50Ms: Number(percentile(vadTimes, 50).toFixed(2)),
    vadP95Ms: Number(percentile(vadTimes, 95).toFixed(2)),
    eotP50Ms: Number(percentile(eotTimes, 50).toFixed(2)),
    eotP95Ms: Number(percentile(eotTimes, 95).toFixed(2)),
    eotMeanMs: Number(mean(eotTimes).toFixed(2)),
    sampleEotScore: Number(lastScore.toFixed(3)),
  };
}

async function benchChunkerStreaming() {
  const samples = [
    {
      label: "English reply",
      tokens: [
        "Got",
        " it,",
        " your",
        " Thursday",
        " design",
        " review",
        " is",
        " moved",
        " to",
        " three.",
        " I",
        " also",
        " sent",
        " the",
        " updated",
        " invite",
        " to",
        " the",
        " team.",
      ],
    },
    {
      label: "CJK reply (escaped)",
      tokens: [
        "\u4eca\u5929",
        "\u4e0b\u5348",
        "\u7684\u4f1a",
        "\u8bae\u6539",
        "\u5230\u5468",
        "\u56db\uff0c",
        "\u6211\u5df2",
        "\u7ecf\u5e2e",
        "\u4f60\u66f4",
        "\u65b0\u597d",
        "\u5171\u4eab",
        "\u65e5\u5386",
        "\u5e76\u901a",
        "\u77e5\u8bbe",
        "\u8ba1\u56e2",
        "\u961f\u4e86\u3002",
      ],
    },
    {
      label: "Mixed EN/CJK (escaped)",
      tokens: [
        "\u6ca1\u95ee",
        "\u9898\uff0c",
        "\u6211\u73b0",
        "\u5728\u5c31",
        "\u67e5\u4e00",
        "\u4e0b ",
        "project",
        " roadmap",
        " \u7684\u6700",
        "\u65b0\u8fdb",
        "\u5ea6\u3002",
      ],
    },
  ];

  // Simulate realistic 60 tokens/sec streaming (~16.7 ms per token).
  const tokenIntervalMs = 16.7;
  const rows = [];
  for (const sample of samples) {
    const chunker = new IncrementalTtsChunker();
    let firstClauseTokenIdx = -1;
    let firstClauseText = "";
    for (let i = 0; i < sample.tokens.length; i += 1) {
      const emitted = chunker.push(sample.tokens[i]!);
      if (firstClauseTokenIdx < 0 && emitted.length > 0) {
        firstClauseTokenIdx = i + 1;
        firstClauseText = emitted[0]!.text;
      }
    }
    chunker.flush();
    const ttfcMs = Math.round(firstClauseTokenIdx * tokenIntervalMs);
    const fullReplyWaitMs = Math.round(sample.tokens.length * tokenIntervalMs);
    rows.push({
      label: sample.label,
      firstClauseChars: firstClauseText.length,
      incrementalTtfcMs: ttfcMs,
      fullReplyWaitMs,
      savedMs: fullReplyWaitMs - ttfcMs,
    });
  }
  return rows;
}

async function benchCascadedSessionProfile(config: {
  readonly name: string;
  readonly runs: number;
  readonly llmTtftMs: number;
  readonly llmTokenIntervalMs: number;
  readonly ttsFirstClauseMs: number;
  readonly ttsLaterClauseMs: number;
  readonly asrTailOverheadMs: number;
  readonly fixedSilenceMs?: number;
  readonly disablePreemption?: boolean;
}) {
  const v2vSamples: number[] = [];
  const eouSamples: number[] = [];
  const ttfaSamples: number[] = [];
  const specHits: number[] = [];

  for (let run = 0; run < config.runs; run += 1) {
    const asr = createBenchAsr();
    const silenceWindows = config.fixedSilenceMs
      ? Math.ceil(config.fixedSilenceMs / 32) + 2
      : 10;
    const vad = createScriptedVad([
      ...Array<boolean>(10).fill(true),
      ...Array<boolean>(silenceWindows).fill(false),
    ]);
    const metricsList: CascadedLiveTurnMetrics[] = [];
    let clauseIdx = 0;

    const session = await CascadedLiveSession.open({
      voiceSessionId: `bench_${config.name}_${run}`,
      asr: asr.provider,
      vad,
      eotDetector: config.fixedSilenceMs
        ? { predict: async () => 0.1 }
        : { predict: async () => 0.88 },
      turnControllerOptions: config.fixedSilenceMs
        ? {
            preemptSilenceMs: config.fixedSilenceMs,
            fastCommitSilenceMs: config.fixedSilenceMs,
            mediumCommitSilenceMs: config.fixedSilenceMs,
            patientCommitSilenceMs: config.fixedSilenceMs,
            shortUtteranceSilenceMs: config.fixedSilenceMs,
            preemptMinProbability: 1.0,
          }
        : config.disablePreemption
          ? { preemptMinProbability: 1.0 }
          : undefined,
      setup: {
        instructions: "Speak naturally and briefly.",
        tools: [],
        history: [],
        tenantId: "bench_tenant",
        liveEngine: "cascaded",
      },
      llmStream: async function* (
        input,
      ): AsyncIterable<CascadedLlmStreamEvent> {
        await sleep(config.llmTtftMs);
        if (input.signal.aborted) return;
        const tokens = [
          "Sure thing, ",
          "the meeting moved to Thursday, ",
          "and I updated the shared calendar for the design team.",
        ];
        for (const tok of tokens) {
          if (input.signal.aborted) return;
          yield { type: "delta", text: tok };
          await sleep(config.llmTokenIntervalMs);
        }
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => {
          const delay =
            clauseIdx === 0 ? config.ttsFirstClauseMs : config.ttsLaterClauseMs;
          clauseIdx += 1;
          await sleep(delay);
          return { pcm: voicedTone24k(0.6), sampleRate: 24_000 };
        },
      },
      onTurnMetrics: (m) => metricsList.push(m),
    });

    const iter = session.events()[Symbol.asyncIterator]();
    const frame32ms = new Int16Array(768);
    for (let i = 0; i < 10; i += 1) {
      await session.appendAudio(frame32ms);
      if (i === 7) {
        asr.push({
          kind: "partial",
          text: "Did the Thursday meeting move?",
          startOffsetMs: 0,
          endOffsetMs: 256,
        });
        await sleep(2);
      }
    }
    // Pace silence windows to mirror real-time 32 ms frames so speculation overlaps EOU!
    for (let i = 0; i < silenceWindows; i += 1) {
      await sleep(32);
      await session.appendAudio(frame32ms);
    }

    while (true) {
      const next = await iter.next();
      if (next.done || next.value.type === "response_finished") break;
    }

    const m = metricsList[0];
    if (m) {
      v2vSamples.push(m.v2vLatencyMs + config.asrTailOverheadMs);
      eouSamples.push(m.eouWaitMs);
      ttfaSamples.push(m.ttsTtfaMs);
      specHits.push(m.speculationHit ? 1 : 0);
    }
    await session.close();
  }

  return {
    profile: config.name,
    runs: config.runs,
    eouWaitP50Ms: Math.round(percentile(eouSamples, 50)),
    ttsTtfaP50Ms: Math.round(percentile(ttfaSamples, 50)),
    v2vP50Ms: Math.round(percentile(v2vSamples, 50)),
    v2vP95Ms: Math.round(percentile(v2vSamples, 95)),
    speculationHitRate: `${Math.round(mean(specHits) * 100)}%`,
  };
}

async function benchBargeInStop() {
  const stopTimes: number[] = [];
  let truncationOk = 0;
  const runs = 10;

  for (let i = 0; i < runs; i += 1) {
    const asr = createBenchAsr();
    const vad = createScriptedVad([]);
    const prompts: string[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: `barge_${i}`,
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Brief.",
        tools: [],
        history: [{ role: "user", text: "Explain the release plan." }],
        tenantId: "bench_tenant",
      },
      llmStream: async function* (input) {
        prompts.push(input.input);
        yield { type: "delta", text: "Step one is complete. " };
        await sleep(15);
        if (input.signal.aborted) return;
        yield { type: "delta", text: "Step two is running now. " };
        await sleep(60);
        if (input.signal.aborted) return;
        yield { type: "delta", text: "Step three should never be heard." };
        yield { type: "done" };
      },
      tts: {
        synthesize: async () => ({
          pcm: voicedTone24k(0.8),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();

    while (true) {
      const next = await iter.next();
      if (next.done || next.value.type === "audio_started") break;
    }
    await sleep(20);
    const t0 = performance.now();
    session.cancel({ playedMs: 500, localSpeech: true });
    while (true) {
      const next = await iter.next();
      if (
        next.done ||
        (next.value.type === "response_finished" && next.value.canceled)
      ) {
        break;
      }
    }
    stopTimes.push(performance.now() - t0);

    // Verify next turn's history contains truncated spoken prefix and drops step three.
    session.respond();
    while (true) {
      const next = await iter.next();
      if (next.done || next.value.type === "response_finished") break;
    }
    const nextPrompt = prompts[1] ?? "";
    if (
      nextPrompt.includes("[interrupted]") &&
      !nextPrompt.includes("Step three should never be heard.")
    ) {
      truncationOk += 1;
    }
    await session.close();
  }

  return {
    runs,
    bargeInStopP50Ms: Number(percentile(stopTimes, 50).toFixed(2)),
    bargeInStopP95Ms: Number(percentile(stopTimes, 95).toFixed(2)),
    truncationAccuracy: `${truncationOk}/${runs}`,
  };
}

async function main() {
  const nativeBench = await benchNativeVadAndEot();
  const chunkerBench = await benchChunkerStreaming();
  const profiles = [
    await benchCascadedSessionProfile({
      name: "Naive Cascaded (900ms silence, no preemption, full-sentence TTS)",
      runs: 5,
      llmTtftMs: 240,
      llmTokenIntervalMs: 80,
      ttsFirstClauseMs: 670, // Kokoro INT8 full-sentence Mac median
      ttsLaterClauseMs: 670,
      asrTailOverheadMs: 120,
      fixedSilenceMs: 900,
      disablePreemption: true,
    }),
    await benchCascadedSessionProfile({
      name: "Cascaded Live (Cloud Soniox + Native EOT + Preemption + Kokoro INT8)",
      runs: 5,
      llmTtftMs: 220, // effort: "none"
      llmTokenIntervalMs: 35,
      ttsFirstClauseMs: 175, // Kokoro INT8 6-10 char clause on Mac
      ttsLaterClauseMs: 320,
      asrTailOverheadMs: 60,
    }),
    await benchCascadedSessionProfile({
      name: "Cascaded Live (Local Fast ASR + Native EOT + Preemption + Kokoro INT8)",
      runs: 5,
      llmTtftMs: 220, // effort: "none"
      llmTokenIntervalMs: 35,
      ttsFirstClauseMs: 175,
      ttsLaterClauseMs: 320,
      asrTailOverheadMs: 220,
    }),
  ];
  const bargeIn = await benchBargeInStop();

  // Reference legacy Standard Mode latency from real Mac measurements:
  // 900 ms turnEnd + ~960 ms Qwen3 tail + ~1800 ms high-thinking LLM + ~670 ms post-complete TTS
  const legacyStandardRefMs = 900 + 960 + 1800 + 670;

  process.stdout.write(
    JSON.stringify(
      {
        nativeVadAndEot: nativeBench,
        incrementalChunker: chunkerBench,
        e2eProfiles: profiles,
        legacyStandardReferenceMs: legacyStandardRefMs,
        bargeIn,
      },
      null,
      2,
    ) + "\n",
  );
}

void main();
