import { describe, expect, it, vi } from "vitest";
import type { ASREvent, ASRProvider, ASRStream } from "./asr.js";
import {
  CascadedLiveSession,
  type CascadedLiveTurnMetrics,
} from "./cascaded-live.js";
import type {
  CascadedLlmStreamEvent,
  CascadedLlmTurnInput,
} from "./cascaded-llm.js";
import type { LiveEvent } from "./live-session.js";
import type {
  SpeechActivity,
  SpeechActivityDetector,
} from "./voice-activity.js";

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function createFakeAsr() {
  const queue: Array<{ event: ASREvent; consumed: Deferred }> = [];
  let waiter: (() => void) | undefined;
  let closed = false;
  let finalizeWaiter: (() => void) | undefined;

  const push = (event: ASREvent): Promise<void> => {
    const consumed = createDeferred();
    queue.push({ event, consumed });
    waiter?.();
    waiter = undefined;
    return consumed.promise;
  };

  let discardCount = 0;
  let finalizeCount = 0;

  const stream: ASRStream = {
    sendPCM: async () => undefined,
    finalize: async () => {
      finalizeCount += 1;
      finalizeWaiter?.();
      finalizeWaiter = undefined;
    },
    discardPending: () => {
      discardCount += 1;
    },
    finish: async () => undefined,
    close: async () => {
      closed = true;
      waiter?.();
      waiter = undefined;
      while (queue.length > 0) {
        queue.shift()!.consumed.resolve();
      }
    },
    async *events() {
      while (true) {
        if (queue.length > 0) {
          const entry = queue.shift()!;
          yield entry.event;
          // Consumer processed the yielded event synchronously before pulling
          // the next iteration.
          entry.consumed.resolve();
          continue;
        }
        if (closed) return;
        await new Promise<void>((resolve) => {
          waiter = resolve;
        });
      }
    },
  };

  const provider: ASRProvider = {
    open: async () => stream,
  };

  return {
    provider,
    push,
    getDiscardCount: () => discardCount,
    getFinalizeCount: () => finalizeCount,
    waitForFinalize: () =>
      finalizeCount > 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            finalizeWaiter = resolve;
          }),
  };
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
          levelDb: speech ? -20 : -60,
          probability: speech ? 0.92 : 0.05,
        });
      }
      return out;
    },
    close() {
      // no-op
    },
  };
}

async function collectUntil(
  iterator: AsyncIterator<LiveEvent>,
  predicate: (event: LiveEvent) => boolean,
  timeoutMs = 3_000,
): Promise<LiveEvent[]> {
  const collected: LiveEvent[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const next = await Promise.race([
      iterator.next(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("Timed out waiting for LiveEvent")),
          2_000,
        ),
      ),
    ]);
    if (next.done) break;
    collected.push(next.value);
    if (predicate(next.value)) return collected;
  }
  throw new Error(
    `Condition not met; saw events: ${collected.map((e) => e.type).join(", ")}`,
  );
}

function syntheticSpeechPcm(durationSec: number): Int16Array {
  const samples = Math.round(24_000 * durationSec);
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) {
    pcm[i] = Math.round(Math.sin((i / 24_000) * Math.PI * 2 * 220) * 6000);
  }
  return pcm;
}

describe("CascadedLiveSession", () => {
  it("runs a full turn with preemptive LLM promotion, incremental TTS, and metrics", async () => {
    const asr = createFakeAsr();
    // 10 speech windows (320 ms) followed by 8 silence windows (256 ms).
    const vad = createScriptedVad([
      ...Array<boolean>(10).fill(true),
      ...Array<boolean>(8).fill(false),
    ]);
    const llmCalls: CascadedLlmTurnInput[] = [];
    const metricsList: CascadedLiveTurnMetrics[] = [];

    const firstDeltaReady = createDeferred();
    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_test_1",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.86 },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [],
        tenantId: "tenant_1",
        agentActorId: "agent_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        await firstDeltaReady.promise;
        yield { type: "delta", text: "It is Friday today, " };
        await Promise.resolve();
        yield { type: "delta", text: "and your afternoon is clear." };
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.4), // 400 ms voiced tone @ 24 kHz
          sampleRate: 24_000,
        }),
      },
      onTurnMetrics: (m) => metricsList.push(m),
    });

    const iter = session.events()[Symbol.asyncIterator]();
    // 24 kHz frame of 768 samples downsamples to 512 samples (32 ms @ 16 kHz).
    const frame32ms = new Int16Array(768);
    for (let i = 0; i < 10; i += 1) {
      await session.appendAudio(frame32ms);
      if (i === 5) {
        await asr.push({
          kind: "partial",
          text: "What day is it today?",
          startOffsetMs: 0,
          endOffsetMs: 200,
        });
      }
    }
    for (let i = 0; i < 8; i += 1) {
      await session.appendAudio(frame32ms);
    }
    firstDeltaReady.resolve();

    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );

    expect(events.some((e) => e.type === "speech_started")).toBe(true);
    expect(events.some((e) => e.type === "transcript_completed")).toBe(true);
    expect(events.some((e) => e.type === "audio_started")).toBe(true);
    expect(events.some((e) => e.type === "audio_delta")).toBe(true);
    expect(events.some((e) => e.type === "audio_done")).toBe(true);
    // Preemptive generation promoted cleanly -> only ONE LLM request was made!
    expect(llmCalls).toHaveLength(1);
    expect(metricsList).toHaveLength(1);
    expect(metricsList[0]?.speculationHit).toBe(true);
    expect(metricsList[0]?.eouWaitMs).toBeLessThanOrEqual(220);

    await session.close();
  });

  it("aborts in-flight LLM and TTS on barge-in and truncates history to playedMs", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const receivedInputs: string[] = [];
    const synthSpy = vi.fn(async ({ text }: { text: string }) => ({
      pcm: syntheticSpeechPcm(1.0), // 1000 ms voiced tone @ 24 kHz
      sampleRate: 24_000,
      model: text,
    }));

    const releaseSecondSentence = createDeferred();
    const secondSentenceYielded = createDeferred();
    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_barge",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Tell me the whole status update." }],
        tenantId: "tenant_1",
      },
      llmStream: async function* (input) {
        receivedInputs.push(input.input);
        yield {
          type: "delta",
          text: "First sentence played in full. ",
        };
        if (receivedInputs.length === 1) {
          await releaseSecondSentence.promise;
          if (input.signal.aborted) return;
          yield {
            type: "delta",
            text: "Second sentence cut short by barge-in. ",
          };
          secondSentenceYielded.resolve();
          await new Promise<void>((resolve) => {
            if (input.signal.aborted) {
              resolve();
              return;
            }
            input.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
          if (input.signal.aborted) return;
          yield { type: "delta", text: "Third sentence never spoken." };
        }
        yield { type: "done" };
      },
      tts: { synthesize: synthSpy },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();

    // Wait until audio starts streaming for clause 1, let clause 2 enter the
    // stream while clause 3 is blocked, then interrupt at 600 ms.
    await collectUntil(iter, (ev) => ev.type === "audio_started");
    releaseSecondSentence.resolve();
    await secondSentenceYielded.promise;
    await flushMicrotasks();
    session.cancel({ playedMs: 600, localSpeech: true });

    const cancelEvents = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished" && ev.canceled === true,
    );
    expect(cancelEvents.some((e) => e.type === "response_finished")).toBe(true);

    // Next turn's prompt should contain truncated spoken text + [interrupted]
    // and MUST NOT contain the unplayed third sentence.
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    expect(receivedInputs.length).toBeGreaterThanOrEqual(2);
    const secondPrompt = receivedInputs[1] ?? "";
    expect(secondPrompt).toContain("[interrupted]");
    expect(secondPrompt).not.toContain("Third sentence never spoken.");

    await session.close();
  });

  it("forwards tool calls and resumes cleanly on sendToolResults and tell()", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    let callCount = 0;

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_tools",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Coordinate tasks.",
        tools: [
          {
            name: "start_task",
            description: "Start background task",
            parameters: { type: "object" },
          },
        ],
        history: [{ role: "user", text: "Research top five TTS models." }],
        tenantId: "tenant_1",
      },
      llmStream: async function* (): AsyncIterable<CascadedLlmStreamEvent> {
        callCount += 1;
        if (callCount === 1) {
          yield { type: "delta", text: "On it, starting that deep dive now." };
          yield {
            type: "tool_calls",
            calls: [
              {
                callId: "call_1",
                name: "start_task",
                arguments: '{"goal":"Research top five TTS models"}',
              },
            ],
          };
          yield { type: "done" };
          return;
        }
        yield {
          type: "delta",
          text: "Your research task finished with Kokoro at the top.",
        };
        yield { type: "done" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.2),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    const turn1 = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );
    const toolEv = turn1.find((e) => e.type === "function_calls");
    expect(toolEv).toBeDefined();
    if (toolEv?.type === "function_calls") {
      expect(toolEv.calls[0]?.name).toBe("start_task");
    }

    // Background task finishes later -> note() + tell()
    session.note("Task t1 finished: Kokoro v1.0 INT8 ranked #1.");
    session.tell("Task t1 ended its turn.", false, "upd_1");
    const updateEvents = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished" && ev.updateId === "upd_1",
    );
    expect(updateEvents.some((e) => e.type === "update_accepted")).toBe(true);
    expect(
      updateEvents.some((e) => e.type === "audio_started" && e.update === true),
    ).toBe(true);

    await session.close();
  });

  it("asks for the result itself on the turn that answers tool results", async () => {
    const seenInputs: string[] = [];
    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_after_tool",
      asr: createFakeAsr().provider,
      vad: createScriptedVad([]),
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Browse with the user.",
        tools: [
          {
            name: "computer_browser",
            description: "Use the browser",
            parameters: { type: "object" },
          },
        ],
        history: [{ role: "user", text: "Search the latest AI news." }],
        tenantId: "tenant_1",
      },
      llmStream: async function* (
        input,
      ): AsyncIterable<CascadedLlmStreamEvent> {
        seenInputs.push(input.input);
        if (seenInputs.length === 1) {
          yield {
            type: "tool_calls",
            calls: [
              {
                callId: "call_search",
                name: "computer_browser",
                arguments: '{"action":"search"}',
              },
            ],
          };
          yield { type: "done" };
          return;
        }
        yield { type: "delta", text: "Two new models shipped today." };
        yield { type: "done" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");
    expect(seenInputs[0]).not.toContain("## Current Response");

    session.sendToolResults([
      { callId: "call_search", output: '{"headlines":["Two new models"]}' },
    ]);
    await collectUntil(iter, (ev) => ev.type === "response_finished");
    expect(seenInputs[1]).toContain("[tool_result call_id=call_search]");
    expect(seenInputs[1]).toContain("## Current Response");
    expect(seenInputs[1]).toContain("the final result itself");

    await session.close();
  });

  it("discards buffered ASR state on commit and ignores late finals after the reply finishes", async () => {
    const asr = createFakeAsr();
    // 10 speech windows (320 ms) followed by 8 silence windows (256 ms).
    const vad = createScriptedVad([
      ...Array<boolean>(10).fill(true),
      ...Array<boolean>(8).fill(false),
    ]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_no_dup",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        yield { type: "delta", text: "Sure, I know your background." };
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.2),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    const frame32ms = new Int16Array(768);
    for (let i = 0; i < 10; i += 1) {
      await session.appendAudio(frame32ms);
      if (i === 5) {
        await asr.push({
          kind: "partial",
          text: "Do you have some background of me.",
          startOffsetMs: 0,
          endOffsetMs: 200,
        });
      }
    }
    for (let i = 0; i < 8; i += 1) {
      await session.appendAudio(frame32ms);
    }

    await collectUntil(iter, (ev) => ev.type === "response_finished");
    expect(llmCalls).toHaveLength(1);
    expect(asr.getDiscardCount()).toBe(1);

    // Even if a provider emits a stale post-commit final after playback ends,
    // it must NOT re-trigger a duplicate turn.
    await asr.push({
      kind: "final",
      text: "Do you have some background of me.",
      startOffsetMs: 0,
      endOffsetMs: 400,
    });
    await flushMicrotasks();
    expect(llmCalls).toHaveLength(1);

    await session.close();
  });

  it("waits for a complete final instead of truncating on an early partial when requireFinalForCommit is enabled", async () => {
    const asr = createFakeAsr();
    // 10 speech windows (320 ms) followed by 16 silence windows (512 ms).
    const vad = createScriptedVad([
      ...Array<boolean>(10).fill(true),
      ...Array<boolean>(16).fill(false),
    ]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_local_final",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.92 },
      turnControllerOptions: {
        requireFinalForCommit: true,
        preemptSilenceMs: 280,
        fastCommitSilenceMs: 480,
        shortUtteranceSilenceMs: 480,
      },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        yield { type: "delta", text: "You have one meeting at three." };
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.2),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    const frame32ms = new Int16Array(768);
    for (let i = 0; i < 10; i += 1) {
      await session.appendAudio(frame32ms);
      if (i === 5) {
        await asr.push({
          kind: "partial",
          text: "Do you know.",
          startOffsetMs: 0,
          endOffsetMs: 200,
        });
      }
    }
    for (let i = 0; i < 16; i += 1) {
      await session.appendAudio(frame32ms);
    }

    // Silence exceeded 480 ms without a final: must have nudged finalize()
    // and MUST NOT have launched LLM with the truncated partial "Do you know.".
    await asr.waitForFinalize();
    await flushMicrotasks();
    expect(asr.getFinalizeCount()).toBe(1);
    expect(llmCalls).toHaveLength(0);

    // Local ASR finishes decoding the complete utterance -> commits full text!
    await asr.push({
      kind: "final",
      text: "Do you know what meetings I have today?",
      startOffsetMs: 0,
      endOffsetMs: 900,
    });
    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );
    const completed = events.find((ev) => ev.type === "transcript_completed");
    expect(completed).toMatchObject({
      type: "transcript_completed",
      text: "Do you know what meetings I have today?",
    });
    expect(llmCalls).toHaveLength(1);
    expect(llmCalls[0]?.input).toContain(
      "Do you know what meetings I have today?",
    );

    await session.close();
  });

  it("preserves the warm LLM sessionKey across mid-sentence pauses when local ASR disables speculation", async () => {
    const asr = createFakeAsr();
    // Turn 1: 8 speech windows (256 ms) + 12 silence windows (384 ms -> commits).
    // Turn 2: 8 speech windows, 11 silence windows (352 ms breath pause < 560 ms medium),
    //         8 resumed speech windows, 18 silence windows (576 ms -> commits).
    const vad = createScriptedVad([
      ...Array<boolean>(8).fill(true),
      ...Array<boolean>(12).fill(false),
      ...Array<boolean>(8).fill(true),
      ...Array<boolean>(11).fill(false),
      ...Array<boolean>(8).fill(true),
      ...Array<boolean>(18).fill(false),
    ]);
    const eotScores = [0.9, 0.55, 0.55];
    let eotIndex = 0;
    const llmCalls: CascadedLlmTurnInput[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_keep_cache",
      asr: asr.provider,
      vad,
      eotDetector: {
        predict: async () =>
          eotScores[Math.min(eotIndex++, eotScores.length - 1)]!,
      },
      turnControllerOptions: {
        requireFinalForCommit: true,
        disableSpeculation: true,
        preemptSilenceMs: 240,
        fastCommitSilenceMs: 360,
        mediumCommitSilenceMs: 560,
        shortUtteranceSilenceMs: 360,
      },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        yield { type: "delta", text: "Got it." };
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.15),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    const frame32ms = new Int16Array(768);

    // Turn 1 seeds sessionKey epoch 0.
    for (let i = 0; i < 8; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "final",
      text: "Hello there.",
      startOffsetMs: 0,
      endOffsetMs: 256,
    });
    for (let i = 0; i < 12; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await collectUntil(iter, (ev) => ev.type === "response_finished");
    expect(llmCalls).toHaveLength(1);

    // Turn 2: speak first clause, take a 352 ms breath pause where local ASR
    // emits a final, then resume speaking the second clause.
    for (let i = 0; i < 8; i += 1) {
      await session.appendAudio(frame32ms);
    }
    for (let i = 0; i < 11; i += 1) {
      await session.appendAudio(frame32ms);
      if (i === 8) {
        await asr.push({
          kind: "final",
          text: "Yeah, by the way,",
          startOffsetMs: 0,
          endOffsetMs: 256,
        });
      }
    }
    // No throwaway speculative LLM call should have fired during the breath pause.
    expect(llmCalls).toHaveLength(1);

    // Resume speaking clause 2 and then finish cleanly.
    for (let i = 0; i < 8; i += 1) {
      await session.appendAudio(frame32ms);
    }
    for (let i = 0; i < 18; i += 1) {
      await session.appendAudio(frame32ms);
      if (i === 9) {
        await asr.push({
          kind: "final",
          text: "search for recent AI news.",
          startOffsetMs: 300,
          endOffsetMs: 600,
        });
      }
    }
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    // Still exactly 2 LLM calls total and BOTH share epoch 0 (warm cache preserved!).
    expect(llmCalls).toHaveLength(2);
    expect(llmCalls[0]?.sessionKey).toBe("voice-live:vs_keep_cache:0");
    expect(llmCalls[1]?.sessionKey).toBe("voice-live:vs_keep_cache:0");
    expect(llmCalls[1]?.input).toContain(
      "Yeah, by the way, search for recent AI news.",
    );

    await session.close();
  });

  it("keeps the warm LLM sessionKey on barge-in during TTS playout after LLM finishes", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const llmCalls: CascadedLlmTurnInput[] = [];
    let releaseSecondClause!: () => void;
    let synthCount = 0;

    const firstLlmDone = createDeferred();
    const secondClauseBlocked = createDeferred();
    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_barge_keep_cache",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Give me a detailed briefing." }],
        tenantId: "tenant_1",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        if (llmCalls.length === 1) {
          yield {
            type: "delta",
            text: "Sure thing, here is the first point. And here is the second point that takes longer to play.",
          };
          yield { type: "done", effort: "none", statefulSession: true };
          firstLlmDone.resolve();
          return;
        }
        yield { type: "delta", text: "Okay, switching topics." };
        yield { type: "done", effort: "none", statefulSession: true };
      },
      tts: {
        synthesize: async () => {
          synthCount += 1;
          if (synthCount === 2) {
            secondClauseBlocked.resolve();
            await new Promise<void>((resolve) => {
              releaseSecondClause = resolve;
            });
          }
          return {
            pcm: syntheticSpeechPcm(1.0),
            sampleRate: 24_000,
          };
        },
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();

    // Wait for first clause audio while LLM has already completed and clause 2
    // is still synthesizing, then interrupt mid-playback.
    await collectUntil(iter, (ev) => ev.type === "audio_started");
    await Promise.all([firstLlmDone.promise, secondClauseBlocked.promise]);
    await flushMicrotasks();
    session.cancel({ playedMs: 500, localSpeech: true });
    releaseSecondClause?.();

    await collectUntil(
      iter,
      (ev) => ev.type === "response_finished" && ev.canceled === true,
    );

    // Next turn reuses the SAME warm sessionKey (no cache wipe!) and carries
    // the incremental interruption note.
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    expect(llmCalls).toHaveLength(2);
    expect(llmCalls[0]?.sessionKey).toBe("voice-live:vs_barge_keep_cache:0");
    expect(llmCalls[1]?.sessionKey).toBe("voice-live:vs_barge_keep_cache:0");
    expect(llmCalls[1]?.input).toContain("[interrupted]");

    await session.close();
  });

  it("merges short opening fragments for MOSS streaming TTS and caps runaway audio duration", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const synthesizedClauses: string[] = [];
    let firstStreamSignal: AbortSignal | undefined;

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_moss_guard",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Introduce yourself." }],
        tenantId: "tenant_1",
      },
      llmStream: async function* () {
        // 4-char opening ("\u5f53\u7136\u5440\u3002") followed by a full multi-sentence reply.
        yield {
          type: "delta",
          text: "\u5f53\u7136\u5440\u3002\u6211\u662f Linger\uff0c\u4f60\u7684\u529e\u516c\u642d\u5b50\u3002\u6bd4\u5982\u4f60\u5f00\u5b8c\u4f1a\uff0c\u6211\u53ef\u4ee5\u5e2e\u4f60\u7ffb\u4e00\u4e0b\u8bb0\u5f55\u3002",
        };
        yield { type: "done", effort: "none" };
      },
      tts: {
        modelId: "moss-tts-nano-100m",
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.2),
          sampleRate: 24_000,
        }),
        synthesizeStream: async function* (input) {
          const isFirst = synthesizedClauses.length === 0;
          if (isFirst) firstStreamSignal = input.signal;
          synthesizedClauses.push(input.text);
          // Simulate a missed-EOS runaway stream emitting 20 seconds of audio
          // on the first clause, and normal 0.5 s audio on subsequent clauses.
          const chunks = isFirst ? 40 : 1;
          for (let i = 0; i < chunks; i += 1) {
            if (input.signal.aborted) return;
            yield {
              pcm: syntheticSpeechPcm(0.5),
              sampleRate: 24_000,
            };
          }
        },
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );

    // Must merge the 4-char opening ("\u5f53\u7136\u5440\u3002") through the full
    // terminal sentence rather than splitting at a weak mid-sentence comma.
    expect(synthesizedClauses).toHaveLength(2);
    expect(synthesizedClauses[0]).toBe(
      "\u5f53\u7136\u5440\u3002\u6211\u662f Linger\uff0c\u4f60\u7684\u529e\u516c\u642d\u5b50\u3002",
    );
    expect(synthesizedClauses[1]).toBe(
      "\u6bd4\u5982\u4f60\u5f00\u5b8c\u4f1a\uff0c\u6211\u53ef\u4ee5\u5e2e\u4f60\u7ffb\u4e00\u4e0b\u8bb0\u5f55\u3002",
    );

    // Runaway 20 s stream on clause 1 must be capped cleanly and aborted
    // upstream without failing the turn.
    const totalSamples = events.reduce(
      (sum, ev) => (ev.type === "audio_delta" ? sum + ev.pcm.length : sum),
      0,
    );
    const totalSeconds = totalSamples / 24_000;
    expect(totalSeconds).toBeGreaterThan(2);
    expect(totalSeconds).toBeLessThan(10);
    expect(firstStreamSignal?.aborted).toBe(true);
    expect(events.some((ev) => ev.type === "provider_error")).toBe(false);

    await session.close();
  });

  it("aborts MOSS post-speech silence runaways before phantom speech plays and advances to the next clause", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const synthesizedClauses: string[] = [];
    let firstStreamSignal: AbortSignal | undefined;
    let activeStreams = 0;
    let maxConcurrentStreams = 0;
    let phantomChunkEmitted = false;

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_moss_silence_breaker",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Check meetings." }],
        tenantId: "tenant_1",
      },
      llmStream: async function* () {
        // Long run-on exceeding MOSS firstClauseForceWeight (140) hits a forced
        // comma split so TTS closes the trailing comma with a period while UI
        // preserves the original comma.
        yield {
          type: "delta",
          text: "\u597d\u5440\uff0c\u6211\u7ffb\u4e00\u4e0b\u4f60\u6700\u8fd1\u7684\u4f1a\u8bae\u8bb0\u5f55\uff0c\u770b\u770b\u5927\u5bb6\u804a\u4e86\u4ec0\u4e48\u5185\u5bb9\uff0c\u6709\u6ca1\u6709\u9700\u8981\u4f60\u4eb2\u81ea\u8ddf\u8fdb\u7684\u91cd\u70b9\u4e8b\u9879\uff0c\u7b49\u4f1a\u513f\u4e00\u8d77\u544a\u8bc9\u4f60\u3002",
        };
        yield { type: "done", effort: "none" };
      },
      tts: {
        modelId: "moss-tts-nano-100m",
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.2),
          sampleRate: 24_000,
        }),
        synthesizeStream: async function* (input) {
          activeStreams += 1;
          maxConcurrentStreams = Math.max(maxConcurrentStreams, activeStreams);
          const isFirst = synthesizedClauses.length === 0;
          if (isFirst) firstStreamSignal = input.signal;
          synthesizedClauses.push(input.text);
          try {
            if (isFirst) {
              // 3.5 s real speech (covers clause length), then 3.0 s dead
              // silence (missed EOS), then phantom speech that must NEVER play.
              yield { pcm: syntheticSpeechPcm(3.5), sampleRate: 24_000 };
              for (let i = 0; i < 6; i += 1) {
                if (input.signal.aborted) return;
                yield { pcm: new Int16Array(24_000 * 0.5), sampleRate: 24_000 };
              }
              if (!input.signal.aborted) {
                phantomChunkEmitted = true;
                yield { pcm: syntheticSpeechPcm(1.0), sampleRate: 24_000 };
              }
            } else {
              yield { pcm: syntheticSpeechPcm(0.4), sampleRate: 24_000 };
            }
          } finally {
            activeStreams -= 1;
          }
        },
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );

    // MOSS serializes synthesis (never queues concurrent streams behind the lock).
    expect(maxConcurrentStreams).toBe(1);
    expect(synthesizedClauses).toHaveLength(2);
    // Forced trailing comma is closed with a fullwidth period for MOSS TTS only.
    expect(synthesizedClauses[0]?.endsWith("\u3002")).toBe(true);
    // UI text_delta preserves the original LLM punctuation and delivers BOTH clauses.
    const displayedText = events
      .filter((ev) => ev.type === "text_delta")
      .map((ev) => ev.text)
      .join("");
    expect(displayedText).toContain(
      "\u6709\u6ca1\u6709\u9700\u8981\u4f60\u4eb2\u81ea\u8ddf\u8fdb\u7684\u91cd\u70b9\u4e8b\u9879\uff0c",
    );
    expect(displayedText).toContain(
      "\u7b49\u4f1a\u513f\u4e00\u8d77\u544a\u8bc9\u4f60\u3002",
    );

    // Clause 0 aborted on the 2.5 s post-speech silence stretch before phantom speech.
    expect(firstStreamSignal?.aborted).toBe(true);
    expect(phantomChunkEmitted).toBe(false);
    expect(events.some((ev) => ev.type === "provider_error")).toBe(false);

    await session.close();
  });

  it("does not prematurely cut a MOSS sentence on an opening interjection pause", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const synthesizedClauses: string[] = [];
    let firstStreamSignal: AbortSignal | undefined;
    let tailSpeechEmitted = false;

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_moss_interjection_pause",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Can you hear me?" }],
        tenantId: "tenant_1",
      },
      llmStream: async function* () {
        // 32-char single sentence (weight 112 <= MOSS firstClauseForceWeight 140)
        // must stay intact as one clause without mid-sentence comma splitting.
        yield {
          type: "delta",
          text: "\u55ef\uff0c\u4f60\u8bf4\u7684\u8bdd\u6211\u542c\u5f97\u6e05\uff0c\u4f46\u5149\u51ed\u8fd9\u6bb5\u901a\u8bdd\uff0c\u6211\u5206\u8fa8\u4e0d\u51fa\u5916\u9762\u6709\u4ec0\u4e48\u58f0\u97f3\u3002",
        };
        yield { type: "done", effort: "none" };
      },
      tts: {
        modelId: "moss-tts-nano-100m",
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.2),
          sampleRate: 24_000,
        }),
        synthesizeStream: async function* (input) {
          firstStreamSignal = input.signal;
          synthesizedClauses.push(input.text);
          // Opening interjection ("en,") = 440 ms voiced, followed by a 2.0 s
          // pause, followed by 3.0 s for the rest of the sentence.
          yield { pcm: syntheticSpeechPcm(0.44), sampleRate: 24_000 };
          for (let i = 0; i < 4; i += 1) {
            if (input.signal.aborted) return;
            yield { pcm: new Int16Array(24_000 * 0.5), sampleRate: 24_000 };
          }
          if (!input.signal.aborted) {
            tailSpeechEmitted = true;
            yield { pcm: syntheticSpeechPcm(3.0), sampleRate: 24_000 };
          }
        },
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );

    expect(synthesizedClauses).toHaveLength(1);
    expect(firstStreamSignal?.aborted).toBe(false);
    expect(tailSpeechEmitted).toBe(true);
    const totalSamples = events
      .filter((ev) => ev.type === "audio_delta")
      .reduce((sum, ev) => sum + ev.pcm.length, 0);
    // All 3.44 s of speech (plus capped pause) must play completely.
    expect(totalSamples / 24_000).toBeGreaterThan(3.5);
    expect(events.some((ev) => ev.type === "provider_error")).toBe(false);

    await session.close();
  });

  it("drains multi-clause LLM replies immediately so barge-in keeps the warm prompt cache", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const llmCalls: Array<{ sessionKey?: string; input: string }> = [];
    let releaseFirstAudio: (() => void) | undefined;
    const firstLlmDrained = createDeferred();

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_long_barge_cache",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Give me a full summary." }],
        tenantId: "tenant_1",
      },
      llmStream: async function* (input) {
        llmCalls.push({ sessionKey: input.sessionKey, input: input.input });
        if (llmCalls.length === 1) {
          // 5 distinct sentences (more than lookahead + 1).
          yield {
            type: "delta",
            text: "Sentence one is complete here. Sentence two adds more details. Sentence three continues the list. Sentence four adds context. Sentence five wraps everything up.",
          };
          yield { type: "done", effort: "none", statefulSession: true };
          firstLlmDrained.resolve();
          return;
        } else {
          yield { type: "delta", text: "Got it, moving on." };
        }
        yield { type: "done", effort: "none", statefulSession: true };
      },
      tts: {
        modelId: "moss-tts-nano-100m",
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.2),
          sampleRate: 24_000,
        }),
        synthesizeStream: async function* (input) {
          yield { pcm: syntheticSpeechPcm(0.4), sampleRate: 24_000 };
          if (llmCalls.length === 1 && !input.signal.aborted) {
            await new Promise<void>((resolve) => {
              releaseFirstAudio = resolve;
              input.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
          }
        },
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "audio_started");
    // Wait until the producer finishes draining the 5-sentence LLM stream while
    // clause 0 is still streaming audio.
    await firstLlmDrained.promise;
    await flushMicrotasks();
    session.cancel({ playedMs: 300, localSpeech: true });
    releaseFirstAudio?.();
    await collectUntil(
      iter,
      (ev) => ev.type === "response_finished" && ev.canceled === true,
    );

    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    expect(llmCalls).toHaveLength(2);
    expect(llmCalls[0]?.sessionKey).toBe("voice-live:vs_long_barge_cache:0");
    expect(llmCalls[1]?.sessionKey).toBe("voice-live:vs_long_barge_cache:0");
    expect(llmCalls[1]?.input).toContain("[interrupted]");

    await session.close();
  });

  it("keeps listening while the LLM is thinking and merges continued speech into one turn", async () => {
    const asr = createFakeAsr();
    // Utterance part 1: 6 speech + 12 silence -> commits -> slow cold LLM starts.
    // While LLM is still thinking (zero audio yet), user continues speaking:
    // 6 speech + 12 silence -> cancels silent LLM and merges part 1 + part 2.
    const vad = createScriptedVad([
      ...Array<boolean>(6).fill(true),
      ...Array<boolean>(12).fill(false),
      ...Array<boolean>(6).fill(true),
      ...Array<boolean>(12).fill(false),
    ]);
    const llmCalls: Array<{ input: string; aborted: boolean }> = [];
    let firstLlmSignal: AbortSignal | undefined;

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_continue_while_thinking",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.85 },
      turnControllerOptions: {
        requireFinalForCommit: true,
        disableSpeculation: true,
        preemptSilenceMs: 160,
        fastCommitSilenceMs: 320,
        mediumCommitSilenceMs: 480,
        shortUtteranceSilenceMs: 320,
      },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        const entry = { input: input.input, aborted: false };
        llmCalls.push(entry);
        if (llmCalls.length === 1) {
          firstLlmSignal = input.signal;
          await new Promise<void>((resolve) => {
            if (input.signal.aborted) {
              entry.aborted = true;
              resolve();
              return;
            }
            input.signal.addEventListener(
              "abort",
              () => {
                entry.aborted = true;
                resolve();
              },
              { once: true },
            );
          });
          if (input.signal.aborted) return;
        }
        yield { type: "delta", text: "Good evening, tomorrow will be sunny." };
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.2),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    const frame32ms = new Int16Array(768);

    // Part 1 commits and starts the slow cold LLM call.
    for (let i = 0; i < 6; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "final",
      text: "Hello, good evening.",
      startOffsetMs: 0,
      endOffsetMs: 192,
    });
    for (let i = 0; i < 12; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await collectUntil(iter, (ev) => ev.type === "response_started");
    expect(llmCalls).toHaveLength(1);

    // User keeps speaking while the cold LLM has not emitted any audio yet.
    for (let i = 0; i < 6; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "final",
      text: "Can you check tomorrow's weather?",
      startOffsetMs: 600,
      endOffsetMs: 800,
    });
    for (let i = 0; i < 12; i += 1) {
      await session.appendAudio(frame32ms);
    }

    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished" && ev.canceled === false,
    );

    expect(firstLlmSignal?.aborted).toBe(true);
    expect(llmCalls).toHaveLength(2);
    const completed = events.find((ev) => ev.type === "transcript_completed");
    expect(completed).toMatchObject({
      type: "transcript_completed",
      text: "Hello, good evening. Can you check tomorrow's weather?",
    });
    expect(llmCalls[1]?.input).toContain(
      "Hello, good evening. Can you check tomorrow's weather?",
    );

    await session.close();
  });

  it("preserves an active barge-in utterance when cancel() stops playback", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([
      ...Array<boolean>(6).fill(true),
      ...Array<boolean>(12).fill(false),
    ]);
    const llmCalls: string[] = [];
    let releaseSecondClause: (() => void) | undefined;
    let synthCount = 0;

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_barge_preserve_input",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      turnControllerOptions: {
        requireFinalForCommit: true,
        disableSpeculation: true,
        preemptSilenceMs: 160,
        fastCommitSilenceMs: 320,
        shortUtteranceSilenceMs: 320,
      },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Read the whole summary." }],
        tenantId: "tenant_1",
      },
      llmStream: async function* (input) {
        llmCalls.push(input.input);
        if (llmCalls.length === 1) {
          yield {
            type: "delta",
            text: "First sentence playing now. Second sentence waiting.",
          };
        } else {
          yield {
            type: "delta",
            text: "Stopped, listening to your new topic.",
          };
        }
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => {
          synthCount += 1;
          if (synthCount === 2) {
            await new Promise<void>((resolve) => {
              releaseSecondClause = resolve;
            });
          }
          return {
            pcm: syntheticSpeechPcm(0.8),
            sampleRate: 24_000,
          };
        },
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    const frame32ms = new Int16Array(768);
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "audio_started");

    // LiveVoiceWorker admits barge-in audio and forwards pre-roll + speech.
    for (let i = 0; i < 6; i += 1) {
      await session.appendAudio(frame32ms);
    }
    // LiveVoiceWorker sees speech_started and cancels the playing reply.
    await collectUntil(iter, (ev) => ev.type === "speech_started");
    session.cancel({ playedMs: 400, localSpeech: false });
    releaseSecondClause?.();
    await collectUntil(
      iter,
      (ev) => ev.type === "response_finished" && ev.canceled === true,
    );

    // The barge-in utterance opened before cancel() must finish and commit intact.
    await asr.push({
      kind: "final",
      text: "Wait, check my calendar instead.",
      startOffsetMs: 0,
      endOffsetMs: 192,
    });
    for (let i = 0; i < 12; i += 1) {
      await session.appendAudio(frame32ms);
    }

    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished" && ev.canceled === false,
    );
    const completed = events.find((ev) => ev.type === "transcript_completed");
    expect(completed).toMatchObject({
      type: "transcript_completed",
      text: "Wait, check my calendar instead.",
    });
    expect(llmCalls).toHaveLength(2);
    expect(llmCalls[1]).toContain("Wait, check my calendar instead.");

    await session.close();
  });

  it("deducts trailing clause silence from inter-clause pauses instead of stacking both", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    let synthIndex = 0;

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_deduct_pause",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Give me two short sentences." }],
        tenantId: "tenant_1",
      },
      llmStream: async function* () {
        yield {
          type: "delta",
          text: "First sentence ends. Second sentence follows right after.",
        };
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => {
          synthIndex += 1;
          if (synthIndex === 1) {
            // 200 ms voiced + 200 ms trailing silence -> only 160 ms extra pause needed for 360 ms total.
            const voiced = syntheticSpeechPcm(0.2);
            const trailingSilence = new Int16Array(24_000 * 0.2);
            const combined = new Int16Array(
              voiced.length + trailingSilence.length,
            );
            combined.set(voiced);
            return { pcm: combined, sampleRate: 24_000 };
          }
          return { pcm: syntheticSpeechPcm(0.2), sampleRate: 24_000 };
        },
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );

    const totalSamples = events
      .filter((ev) => ev.type === "audio_delta")
      .reduce((sum, ev) => sum + ev.pcm.length, 0);
    // Expected: 200 ms voiced + 200 ms trailing silence + 160 ms deducted pause + 200 ms voiced = 760 ms
    // (NOT 960 ms from stacking 200 ms + 360 ms).
    expect(synthIndex).toBe(2);
    expect(totalSamples).toBe(Math.round(24_000 * 0.76));

    await session.close();
  });

  it("merges consecutive short sentences for MOSS into continuous synthesis calls", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const synthesizedClauses: string[] = [];

    const llmStreamDone = createDeferred();
    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_moss_merge_short",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Summarize my afternoon." }],
        tenantId: "tenant_1",
      },
      llmStream: async function* () {
        // Stream 5 short CJK sentences token-by-token like real LLM output.
        yield {
          type: "delta",
          text: "\u597d\u7684\u3002\u6211\u5e2e\u4f60\u770b\u4e86\u4e00\u4e0b\u4eca\u5929\u4e0b\u5348\u7684\u5b89\u6392\u3002",
        };
        await Promise.resolve();
        yield {
          type: "delta",
          text: "\u4e09\u70b9\u6709\u4e2a\u4ea7\u54c1\u8bc4\u5ba1\u3002",
        };
        await Promise.resolve();
        yield {
          type: "delta",
          text: "\u56db\u70b9\u534a\u8981\u548c\u8bbe\u8ba1\u5bf9\u4e00\u4e0b\u7a3f\u5b50\u3002",
        };
        await Promise.resolve();
        yield {
          type: "delta",
          text: "\u53e6\u5916\u6709\u4e00\u5c01\u90ae\u4ef6\u9700\u8981\u4f60\u786e\u8ba4\u3002",
        };
        await Promise.resolve();
        yield {
          type: "delta",
          text: "\u9700\u8981\u6211\u5148\u8d77\u8349\u56de\u590d\u5417\uff1f",
        };
        yield { type: "done", effort: "none" };
        llmStreamDone.resolve();
      },
      tts: {
        modelId: "moss-tts-nano-100m",
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.2),
          sampleRate: 24_000,
        }),
        synthesizeStream: async function* (input) {
          synthesizedClauses.push(input.text);
          // Let the LLM finish streaming while clause 0 is synthesizing.
          await llmStreamDone.promise;
          await flushMicrotasks();
          yield { pcm: syntheticSpeechPcm(0.4), sampleRate: 24_000 };
        },
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    // Clause 0 starts fast on the opening two short sentences; the remaining
    // four short sentences merge into ONE continuous MOSS synthesis call.
    expect(synthesizedClauses).toHaveLength(2);
    expect(synthesizedClauses[0]).toBe(
      "\u597d\u7684\u3002\u6211\u5e2e\u4f60\u770b\u4e86\u4e00\u4e0b\u4eca\u5929\u4e0b\u5348\u7684\u5b89\u6392\u3002",
    );
    expect(synthesizedClauses[1]).toBe(
      "\u4e09\u70b9\u6709\u4e2a\u4ea7\u54c1\u8bc4\u5ba1\u3002\u56db\u70b9\u534a\u8981\u548c\u8bbe\u8ba1\u5bf9\u4e00\u4e0b\u7a3f\u5b50\u3002\u53e6\u5916\u6709\u4e00\u5c01\u90ae\u4ef6\u9700\u8981\u4f60\u786e\u8ba4\u3002\u9700\u8981\u6211\u5148\u8d77\u8349\u56de\u590d\u5417\uff1f",
    );

    await session.close();
  });

  it("pre-warms the stateful LLM session on open so Turn 1 reuses the seeded thread and sends incremental input", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([
      ...Array<boolean>(8).fill(true),
      ...Array<boolean>(12).fill(false),
      ...Array<boolean>(8).fill(true),
      ...Array<boolean>(12).fill(false),
    ]);
    const llmCalls: CascadedLlmTurnInput[] = [];
    let releaseWarmup!: () => void;
    let activeCalls = 0;
    let maxConcurrentCalls = 0;

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_llm_warmup",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      warmUpLlm: true,
      turnControllerOptions: {
        requireFinalForCommit: true,
        disableSpeculation: true,
        preemptSilenceMs: 200,
        fastCommitSilenceMs: 320,
        shortUtteranceSilenceMs: 320,
      },
      setup: {
        instructions: "Speak concisely.",
        tools: [
          {
            name: "check_reminders",
            description: "Check reminders",
            parameters: { type: "object" },
          },
        ],
        history: [{ role: "user", text: "Earlier room history context." }],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        activeCalls += 1;
        maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
        try {
          if (llmCalls.length === 1) {
            await new Promise<void>((resolve) => {
              releaseWarmup = resolve;
            });
            yield {
              type: "done",
              effort: "none",
              statefulSession: true,
              sessionInstanceId: "inst_warmup",
            };
            return;
          }
          yield {
            type: "delta",
            text:
              llmCalls.length === 2 ? "Here and ready." : "Got your follow-up.",
          };
          yield {
            type: "done",
            effort: "none",
            statefulSession: true,
            sessionInstanceId: "inst_warmup",
          };
        } finally {
          activeCalls -= 1;
        }
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.15),
          sampleRate: 24_000,
        }),
      },
    });

    // Warm-up started immediately on open with the exact same tools and
    // sessionKey, warming only the stable prefix without pre-call Room history.
    expect(llmCalls).toHaveLength(1);
    expect(llmCalls[0]?.turnKey).toBe("vs_llm_warmup:warmup");
    expect(llmCalls[0]?.sessionKey).toBe("voice-live:vs_llm_warmup:0");
    expect(llmCalls[0]?.tools).toHaveLength(1);
    expect(llmCalls[0]?.input).not.toContain("Earlier room history context.");
    expect(llmCalls[0]?.input).toContain('{"speech":"ready","tool_calls":[]}');
    expect(llmCalls[0]?.input).not.toContain('{"speech":"","tool_calls":[]}');

    const iter = session.events()[Symbol.asyncIterator]();
    const frame32ms = new Int16Array(768);
    // User speaks while warm-up is still running; Turn 1 must join warm-up
    // serially rather than colliding on the same sessionKey.
    for (let i = 0; i < 8; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "final",
      text: "Hello there.",
      startOffsetMs: 0,
      endOffsetMs: 256,
    });
    for (let i = 0; i < 12; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await collectUntil(iter, (ev) => ev.type === "response_started");
    await flushMicrotasks();
    expect(llmCalls).toHaveLength(1);

    releaseWarmup();
    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );

    expect(maxConcurrentCalls).toBe(1);
    expect(llmCalls).toHaveLength(2);
    // Turn 1 reuses epoch 0 (with expectedSessionInstanceId from warm-up) and
    // delivers the deferred Room history once alongside the first user turn.
    expect(llmCalls[1]?.sessionKey).toBe("voice-live:vs_llm_warmup:0");
    expect(llmCalls[1]?.expectedSessionInstanceId).toBe("inst_warmup");
    expect(llmCalls[1]?.input).toContain("Earlier room history context.");
    expect(llmCalls[1]?.input).toContain("USER: Hello there.");
    expect(events.some((ev) => ev.type === "provider_error")).toBe(false);

    // Turn 2 reuses the same epoch 0 thread and switches to incremental delta input.
    for (let i = 0; i < 8; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "final",
      text: "And a second question.",
      startOffsetMs: 400,
      endOffsetMs: 656,
    });
    for (let i = 0; i < 12; i += 1) {
      await session.appendAudio(frame32ms);
    }
    const turn2Events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );

    expect(llmCalls).toHaveLength(3);
    expect(llmCalls[2]?.sessionKey).toBe("voice-live:vs_llm_warmup:0");
    expect(llmCalls[2]?.expectedSessionInstanceId).toBe("inst_warmup");
    expect(llmCalls[2]?.input).toContain("USER: And a second question.");
    expect(llmCalls[2]?.input).not.toContain("Earlier room history context.");
    expect(llmCalls[2]?.input).not.toContain("USER: Hello there.");
    expect(turn2Events.some((ev) => ev.type === "provider_error")).toBe(false);

    await session.close();
  });

  it("preserves deferred Room history across session_stale reseed on Turn 1 after warm-up", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([
      ...Array<boolean>(6).fill(true),
      ...Array<boolean>(12).fill(false),
      ...Array<boolean>(6).fill(true),
      ...Array<boolean>(12).fill(false),
    ]);
    const llmCalls: CascadedLlmTurnInput[] = [];
    const warmupDone = createDeferred();

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_warmup_stale_turn1",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      warmUpLlm: true,
      turnControllerOptions: {
        requireFinalForCommit: true,
        disableSpeculation: true,
        preemptSilenceMs: 200,
        fastCommitSilenceMs: 320,
        shortUtteranceSilenceMs: 320,
      },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Unanswered earlier room request." }],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        if (input.turnKey.endsWith(":warmup")) {
          yield {
            type: "done",
            effort: "none",
            statefulSession: true,
            sessionInstanceId: "inst_old",
          };
          warmupDone.resolve();
          return;
        }
        if (input.expectedSessionInstanceId === "inst_old") {
          yield {
            type: "error",
            code: "session_stale",
            message: "Resident session expired before Turn 1",
          };
          return;
        }
        yield {
          type: "delta",
          text: input.turnKey.endsWith(":reseed")
            ? "Reseeded answer."
            : "Incremental follow-up.",
        };
        yield {
          type: "done",
          effort: "none",
          statefulSession: true,
          sessionInstanceId: "inst_fresh",
        };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.15),
          sampleRate: 24_000,
        }),
      },
    });

    await warmupDone.promise;
    await flushMicrotasks();

    const iter = session.events()[Symbol.asyncIterator]();
    const frame32ms = new Int16Array(768);
    // Turn 1 hits session_stale on epoch 0 and transparently reseeds on epoch 1.
    for (let i = 0; i < 6; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "final",
      text: "Hello after stale.",
      startOffsetMs: 0,
      endOffsetMs: 192,
    });
    for (let i = 0; i < 12; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    // Turn 2 continues incrementally on epoch 1.
    for (let i = 0; i < 6; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "final",
      text: "Next question.",
      startOffsetMs: 400,
      endOffsetMs: 592,
    });
    for (let i = 0; i < 12; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    expect(llmCalls).toHaveLength(4);
    expect(llmCalls[0]?.input).not.toContain(
      "Unanswered earlier room request.",
    );
    expect(llmCalls[1]?.sessionKey).toBe("voice-live:vs_warmup_stale_turn1:0");
    expect(llmCalls[1]?.input).toContain("Unanswered earlier room request.");
    expect(llmCalls[2]?.sessionKey).toBe("voice-live:vs_warmup_stale_turn1:1");
    expect(llmCalls[2]?.expectedSessionInstanceId).toBeUndefined();
    expect(llmCalls[2]?.input).toContain("Unanswered earlier room request.");
    expect(llmCalls[2]?.input).toContain("USER: Hello after stale.");
    expect(llmCalls[3]?.sessionKey).toBe("voice-live:vs_warmup_stale_turn1:1");
    expect(llmCalls[3]?.expectedSessionInstanceId).toBe("inst_fresh");
    expect(llmCalls[3]?.input).toContain("USER: Next question.");
    expect(llmCalls[3]?.input).not.toContain(
      "Unanswered earlier room request.",
    );

    await session.close();
  });

  it("rotates sessionKey and proceeds cleanly if background LLM warm-up stalls past budget", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const llmCalls: CascadedLlmTurnInput[] = [];
    let warmupSignal: AbortSignal | undefined;

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_llm_warmup_timeout",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      warmUpLlm: true,
      llmWarmupJoinTimeoutMs: 30,
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Prior context to preserve." }],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        if (llmCalls.length === 1) {
          warmupSignal = input.signal;
          await new Promise<void>((resolve) => {
            input.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
          return;
        }
        yield { type: "delta", text: "Recovered cleanly." };
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.15),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );

    expect(warmupSignal?.aborted).toBe(true);
    expect(llmCalls).toHaveLength(2);
    expect(llmCalls[0]?.sessionKey).toBe("voice-live:vs_llm_warmup_timeout:0");
    expect(llmCalls[1]?.sessionKey).toBe("voice-live:vs_llm_warmup_timeout:1");
    expect(llmCalls[1]?.input).toContain("Prior context to preserve.");
    expect(events.some((ev) => ev.type === "provider_error")).toBe(false);

    await session.close();
  });

  it("keeps full conversation history across warm-up and turns on stateless runtimes", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([
      ...Array<boolean>(6).fill(true),
      ...Array<boolean>(12).fill(false),
      ...Array<boolean>(6).fill(true),
      ...Array<boolean>(12).fill(false),
    ]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const warmupDone = createDeferred();
    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_stateless_runtime",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      warmUpLlm: true,
      turnControllerOptions: {
        requireFinalForCommit: true,
        disableSpeculation: true,
        preemptSilenceMs: 200,
        fastCommitSilenceMs: 320,
        shortUtteranceSilenceMs: 320,
      },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Room background context." }],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        if (llmCalls.length === 1) {
          // Stateless runtime (Claude Code / local or BYOK Pi): statefulSession=false.
          yield { type: "done", effort: "none", statefulSession: false };
          warmupDone.resolve();
          return;
        }
        if (llmCalls.length === 2) {
          yield { type: "delta", text: "First answer." };
          yield { type: "done", effort: "none", statefulSession: false };
          return;
        }
        yield { type: "delta", text: "Second answer." };
        // Omitted statefulSession also defaults conservatively to stateless.
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.15),
          sampleRate: 24_000,
        }),
      },
    });

    await warmupDone.promise;
    await flushMicrotasks();
    expect(llmCalls).toHaveLength(1);

    const iter = session.events()[Symbol.asyncIterator]();
    const frame32ms = new Int16Array(768);
    // Turn 1
    for (let i = 0; i < 6; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "final",
      text: "My favorite color is blue.",
      startOffsetMs: 0,
      endOffsetMs: 192,
    });
    for (let i = 0; i < 12; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    // Turn 2
    for (let i = 0; i < 6; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "final",
      text: "What color did I mention?",
      startOffsetMs: 600,
      endOffsetMs: 800,
    });
    for (let i = 0; i < 12; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    expect(llmCalls).toHaveLength(3);
    // Turn 1 must still include pre-call room history because warm-up was stateless.
    expect(llmCalls[1]?.input).toContain("Room background context.");
    expect(llmCalls[1]?.input).toContain("USER: My favorite color is blue.");
    // Turn 2 must include full conversation history (room history + Turn 1 + Turn 2).
    expect(llmCalls[2]?.input).toContain("Room background context.");
    expect(llmCalls[2]?.input).toContain("USER: My favorite color is blue.");
    expect(llmCalls[2]?.input).toContain("ASSISTANT: First answer.");
    expect(llmCalls[2]?.input).toContain("USER: What color did I mention?");

    await session.close();
  });

  it("shares one TTS contextId across clauses of an autoregressive MOSS turn and stages 20 ms frames", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const seenContexts: Array<string | undefined> = [];
    const seenTexts: string[] = [];

    const firstClauseStarted = createDeferred();
    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_moss_ctx",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak naturally.",
        tools: [],
        history: [],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* () {
        yield {
          type: "delta",
          text: "First complete sentence that triggers clause zero right away. ",
        };
        await firstClauseStarted.promise;
        yield {
          type: "delta",
          text: "Second sentence follows in the same turn.",
        };
        yield { type: "done", effort: "none" };
      },
      tts: {
        modelId: "moss-tts-nano-100m",
        voice: "Weiguo",
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.15),
          sampleRate: 24_000,
        }),
        synthesizeStream: async function* (input) {
          seenContexts.push(input.contextId);
          seenTexts.push(input.text);
          firstClauseStarted.resolve();
          // Emit non-480-aligned chunks (300 + 300 + 360 = 960 samples = 2x20ms)
          // so frame staging merges ragged chunks cleanly into 480-sample frames.
          yield { pcm: new Int16Array(300).fill(1200), sampleRate: 24_000 };
          yield { pcm: new Int16Array(300).fill(1200), sampleRate: 24_000 };
          yield { pcm: new Int16Array(360).fill(1200), sampleRate: 24_000 };
        },
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );

    expect(seenTexts).toHaveLength(2);
    expect(seenContexts[0]).toBeTruthy();
    expect(seenContexts[1]).toBe(seenContexts[0]);

    const audioFrames = events.filter(
      (ev): ev is Extract<LiveEvent, { type: "audio_delta" }> =>
        ev.type === "audio_delta",
    );
    expect(audioFrames.length).toBeGreaterThanOrEqual(4);
    for (const frame of audioFrames) {
      expect(frame.pcm.length).toBe(480);
    }

    await session.close();
  });

  it("dispatches function_calls in parallel with opening speech TTS and chains fast tool results without cutting off intro audio", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    let releaseIntroTts!: () => void;
    let llmCallIndex = 0;
    const seenInputs: string[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_parallel_tools",
      asr: asr.provider,
      vad,
      setup: {
        instructions: "Speak naturally.",
        tools: [
          {
            name: "read_document",
            description: "Read a document",
            parameters: { type: "object" },
          },
        ],
        history: [],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        seenInputs.push(input.input);
        llmCallIndex += 1;
        if (llmCallIndex === 1) {
          yield {
            type: "delta",
            text: "Let me check the draft right now.",
          };
          yield {
            type: "tool_calls",
            calls: [
              {
                callId: "call_parallel_1",
                name: "read_document",
                arguments: "{}",
              },
            ],
          };
          yield { type: "done", effort: "none" };
          return;
        }
        yield {
          type: "delta",
          text: "It is ready to send.",
        };
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async ({ text }) => {
          if (text.includes("check the draft")) {
            await new Promise<void>((resolve) => {
              releaseIntroTts = resolve;
            });
          }
          return {
            pcm: syntheticSpeechPcm(0.12),
            sampleRate: 24_000,
          };
        },
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();

    // function_calls MUST arrive while intro TTS is still blocked.
    const beforeTts = await collectUntil(
      iter,
      (ev) => ev.type === "function_calls",
    );
    expect(beforeTts.some((ev) => ev.type === "function_calls")).toBe(true);
    expect(beforeTts.some((ev) => ev.type === "audio_done")).toBe(false);
    expect(beforeTts.some((ev) => ev.type === "response_finished")).toBe(false);

    // Deliver the tool result BEFORE intro TTS finishes; intro speech must
    // finish cleanly and chain directly into the follow-up answer without
    // emitting a premature response_finished in between.
    session.sendToolResults([
      { callId: "call_parallel_1", output: '{"title":"Draft"}' },
    ]);
    releaseIntroTts();

    const afterTool = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );
    const spoken = afterTool
      .filter(
        (ev): ev is Extract<LiveEvent, { type: "text_delta" }> =>
          ev.type === "text_delta",
      )
      .map((ev) => ev.text)
      .join("");
    expect(spoken).toContain("Let me check the draft right now.");
    expect(spoken).toContain("It is ready to send.");
    expect(
      afterTool.filter((ev) => ev.type === "response_finished"),
    ).toHaveLength(1);
    expect(seenInputs[1]).toContain(
      "ASSISTANT: Let me check the draft right now.",
    );
    expect(seenInputs[1]).toContain("[tool_result call_id=call_parallel_1]");
    expect(seenInputs[1]).toContain("## Current Response");

    await session.close();
  });

  it("queues an incoming tell() update instead of preempting an active user turn", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    let releaseUserLlm!: () => void;
    let llmCallIndex = 0;

    const userLlmStarted = createDeferred();
    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_update_guard",
      asr: asr.provider,
      vad,
      setup: {
        instructions: "Speak naturally.",
        tools: [],
        history: [],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* () {
        llmCallIndex += 1;
        if (llmCallIndex === 1) {
          userLlmStarted.resolve();
          await new Promise<void>((resolve) => {
            releaseUserLlm = resolve;
          });
          yield { type: "delta", text: "User turn finished." };
          yield { type: "done", effort: "none" };
          return;
        }
        yield { type: "delta", text: "Background update announced." };
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    await userLlmStarted.promise;

    // A background update arrives mid-turn; it must NOT cancel the user turn.
    session.tell("Task done.", false, "upd_1");
    releaseUserLlm();

    const firstTurn = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );
    const firstFinished = firstTurn.find(
      (ev): ev is Extract<LiveEvent, { type: "response_finished" }> =>
        ev.type === "response_finished",
    );
    expect(firstFinished?.canceled).toBe(false);
    expect(firstFinished?.updateId).toBeUndefined();
    expect(
      firstTurn
        .filter(
          (ev): ev is Extract<LiveEvent, { type: "text_delta" }> =>
            ev.type === "text_delta",
        )
        .map((ev) => ev.text)
        .join(""),
    ).toContain("User turn finished.");

    // Once the user turn completes cleanly, the queued update runs next.
    const updateTurn = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished" && ev.updateId === "upd_1",
    );
    expect(
      updateTurn.some(
        (ev) => ev.type === "update_accepted" && ev.id === "upd_1",
      ),
    ).toBe(true);
    expect(
      updateTurn
        .filter(
          (ev): ev is Extract<LiveEvent, { type: "text_delta" }> =>
            ev.type === "text_delta",
        )
        .map((ev) => ev.text)
        .join(""),
    ).toContain("Background update announced.");

    await session.close();
  });

  it("keeps the warm stateful LLM thread intact when a mid-sentence speculation is canceled", async () => {
    const asr = createFakeAsr();
    // 10 speech -> 8 silence (triggers speculation at 256 ms) -> 4 speech (cancels speculation) -> 10 silence (commits)
    const vad = createScriptedVad([
      ...Array<boolean>(10).fill(true),
      ...Array<boolean>(8).fill(false),
      ...Array<boolean>(4).fill(true),
      ...Array<boolean>(10).fill(false),
    ]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const warmupDone = createDeferred();
    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_spec_cache",
      asr: asr.provider,
      vad,
      warmUpLlm: true,
      eotDetector: { predict: async () => 0.45 },
      turnControllerOptions: {
        preemptSilenceMs: 200,
        fastCommitSilenceMs: 280,
        mediumCommitSilenceMs: 320,
        patientCommitSilenceMs: 320,
        shortUtteranceSilenceMs: 320,
      },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [{ role: "user", text: "Seeded history." }],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        if (input.turnKey.endsWith(":warmup")) {
          yield { type: "done", effort: "none", statefulSession: true };
          warmupDone.resolve();
          return;
        }
        if (input.turnKey.includes(":spec:")) {
          await new Promise<void>((resolve) => {
            if (input.signal.aborted) {
              resolve();
              return;
            }
            input.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
          if (input.signal.aborted) return;
          yield { type: "delta", text: "Speculative draft." };
          yield { type: "done", effort: "none" };
          return;
        }
        yield { type: "delta", text: "Final committed answer." };
        yield { type: "done", effort: "none", statefulSession: true };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    // Wait for background warm-up to seed epoch 0.
    await warmupDone.promise;
    await flushMicrotasks();
    expect(llmCalls).toHaveLength(1);
    expect(llmCalls[0]?.sessionKey).toBe("voice-live:vs_spec_cache:0");

    const iter = session.events()[Symbol.asyncIterator]();
    const frame32ms = new Int16Array(768);
    // Initial phrase + short pause triggers stateless speculation.
    for (let i = 0; i < 10; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "partial",
      text: "Check my calendar",
      startOffsetMs: 0,
      endOffsetMs: 320,
    });
    for (let i = 0; i < 8; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await flushMicrotasks();

    // User resumes speaking, canceling speculation, then finishes the turn.
    for (let i = 0; i < 4; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "final",
      text: "Check my calendar for tomorrow afternoon.",
      startOffsetMs: 0,
      endOffsetMs: 700,
    });
    for (let i = 0; i < 10; i += 1) {
      await session.appendAudio(frame32ms);
    }

    await collectUntil(iter, (ev) => ev.type === "response_finished");

    const specCall = llmCalls.find((call) => call.turnKey.includes(":spec:"));
    const finalCall = llmCalls.at(-1);
    // Warm stateful threads skip detached/polluting speculation altogether so
    // mid-sentence pauses never discard epoch 0 or pay a cold prefill. Because
    // warm-up omits Room history, Turn 1 delivers it once on epoch 0.
    expect(specCall).toBeUndefined();
    expect(llmCalls[0]?.input).not.toContain("Seeded history.");
    expect(finalCall?.sessionKey).toBe("voice-live:vs_spec_cache:0");
    expect(finalCall?.input).toContain("Seeded history.");
    expect(finalCall?.input).toContain(
      "USER: Check my calendar for tomorrow afternoon.",
    );

    await session.close();
  });

  it("keeps session epoch intact when stateless speculation is canceled mid-sentence", async () => {
    const asr = createFakeAsr();
    // 10 speech -> 8 silence (speculation starts) -> 4 speech (speculation canceled) -> 10 silence (commit with different final)
    const vad = createScriptedVad([
      ...Array<boolean>(10).fill(true),
      ...Array<boolean>(8).fill(false),
      ...Array<boolean>(4).fill(true),
      ...Array<boolean>(10).fill(false),
    ]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_spec_stateless",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.45 },
      turnControllerOptions: {
        preemptSilenceMs: 200,
        fastCommitSilenceMs: 280,
        mediumCommitSilenceMs: 320,
        patientCommitSilenceMs: 320,
        shortUtteranceSilenceMs: 320,
      },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        if (input.turnKey.includes(":spec:")) {
          await new Promise<void>((resolve) => {
            if (input.signal.aborted) {
              resolve();
              return;
            }
            input.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
          if (input.signal.aborted) return;
          yield { type: "delta", text: "Speculative draft." };
          yield { type: "done", effort: "none" };
          return;
        }
        yield { type: "delta", text: "Committed answer." };
        yield { type: "done", effort: "none", statefulSession: true };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    const frame32ms = new Int16Array(768);
    for (let i = 0; i < 10; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "partial",
      text: "Check my calendar",
      startOffsetMs: 0,
      endOffsetMs: 320,
    });
    for (let i = 0; i < 8; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await flushMicrotasks();

    // User resumes speaking (canceling the first speculation), then finishes with new text.
    for (let i = 0; i < 4; i += 1) {
      await session.appendAudio(frame32ms);
    }
    await asr.push({
      kind: "partial",
      text: "Check my calendar for tomorrow",
      startOffsetMs: 0,
      endOffsetMs: 600,
    });
    for (let i = 0; i < 7; i += 1) {
      await session.appendAudio(frame32ms);
    }
    // Deliver a different final text right before commit so the second speculation misses.
    await asr.push({
      kind: "final",
      text: "Check my calendar for tomorrow afternoon instead.",
      startOffsetMs: 0,
      endOffsetMs: 750,
    });
    for (let i = 0; i < 3; i += 1) {
      await session.appendAudio(frame32ms);
    }

    await collectUntil(iter, (ev) => ev.type === "response_finished");

    const specCalls = llmCalls.filter((call) =>
      call.turnKey.includes(":spec:"),
    );
    const committedCall = llmCalls.find(
      (call) => !call.turnKey.includes(":spec:"),
    );
    expect(specCalls.length).toBeGreaterThanOrEqual(1);
    for (const spec of specCalls) {
      expect(spec.sessionKey).toBeUndefined();
    }
    // Neither canceled nor missed speculation may rotate session epoch 0.
    expect(committedCall?.sessionKey).toBe("voice-live:vs_spec_stateless:0");

    await session.close();
  });

  it("places transient Latest Context Notes after Conversation so stateless history keeps a stable cache prefix", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_notes_after_history",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak concisely.",
        tools: [],
        history: [
          { role: "user", text: "Earlier user message." },
          { role: "assistant", text: "Earlier assistant reply." },
        ],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        yield { type: "delta", text: "Got it." };
        yield { type: "done", effort: "none", statefulSession: false };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.note("Background task finished.");
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    expect(llmCalls).toHaveLength(2);
    const first = llmCalls[0]!.input;
    const second = llmCalls[1]!.input;
    const convIdx = first.indexOf("## Conversation");
    const notesIdx = first.indexOf("## Latest Context Notes");
    expect(convIdx).toBe(0);
    expect(notesIdx).toBeGreaterThan(convIdx);
    const stablePrefix =
      "## Conversation\nUSER: Earlier user message.\nASSISTANT: Earlier assistant reply.";
    expect(first.startsWith(stablePrefix)).toBe(true);
    expect(second.startsWith(stablePrefix)).toBe(true);
    expect(second).not.toContain("## Latest Context Notes");

    await session.close();
  });

  it("enriches instructions once per session with holistic recall routing and local time so cache prefix stays stable", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_holistic_routing",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Base voice persona.",
        tools: [
          { name: "recall_memory", description: "Recall", parameters: {} },
          { name: "check_reminders", description: "Reminders", parameters: {} },
          { name: "start_task", description: "Task", parameters: {} },
        ],
        history: [],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        yield { type: "delta", text: "Checked." };
        yield { type: "done", effort: "none", statefulSession: true };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    expect(llmCalls).toHaveLength(2);
    expect(llmCalls[0]!.instructions).toContain("Base voice persona.");
    expect(llmCalls[0]!.instructions).toContain(
      "Holistic recall and personal lookups",
    );
    expect(llmCalls[0]!.instructions).toContain(
      "Never use start_task for personal memory recall",
    );
    expect(llmCalls[0]!.instructions).toContain("Current local time:");
    expect(llmCalls[1]!.instructions).toBe(llmCalls[0]!.instructions);

    await session.close();
  });

  it("flushes and commits an in-progress utterance when muted instead of hanging indefinitely", async () => {
    const asr = createFakeAsr();
    let finalizeCalls = 0;
    const origOpen = asr.provider.open;
    const providerWithFinalize: ASRProvider = {
      open: async (signal) => {
        const stream = await origOpen(signal);
        return {
          ...stream,
          finalize: async () => {
            finalizeCalls += 1;
            await asr.push({
              kind: "final",
              text: "Hello after mute",
              startOffsetMs: 0,
              endOffsetMs: 500,
            });
          },
        };
      },
    };
    // Only a single speech frame arrives before the user hits Mute; no silence frames follow.
    const vad = createScriptedVad([true, true, true, true]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_mute_flush",
      asr: providerWithFinalize,
      vad,
      eotDetector: { predict: async () => 0.9 },
      turnControllerOptions: {
        requireFinalForCommit: true,
      },
      setup: {
        instructions: "Speak briefly.",
        tools: [],
        history: [],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        yield { type: "delta", text: "Heard you before mute." };
        yield { type: "done", effort: "none" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    await session.appendAudio(new Int16Array(2400).fill(500));
    await asr.push({
      kind: "partial",
      text: "Hello after",
      startOffsetMs: 0,
      endOffsetMs: 300,
    });

    // Muting mid-utterance must immediately finalize ASR and commit the turn.
    session.mute();
    const events = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );

    expect(finalizeCalls).toBe(1);
    expect(llmCalls).toHaveLength(1);
    expect(llmCalls[0]!.input).toContain("Hello after mute");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "transcript_completed",
        text: "Hello after mute",
      }),
    );

    await session.close();
  });

  it("keeps tools constant on tell(..., allowTools: false) to preserve the stateful session and suppresses unexpected tool calls", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_tell_no_tools",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Coordinate tasks.",
        tools: [
          {
            name: "start_task",
            description: "Start task",
            parameters: { type: "object" },
          },
        ],
        history: [{ role: "user", text: "Kick off the build." }],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        if (llmCalls.length === 1) {
          yield { type: "delta", text: "Started." };
          yield {
            type: "done",
            effort: "none",
            statefulSession: true,
            sessionInstanceId: "inst_1",
          };
          return;
        }
        yield { type: "delta", text: "The build finished." };
        yield {
          type: "tool_calls",
          calls: [
            { callId: "unexpected_1", name: "start_task", arguments: "{}" },
          ],
        };
        yield {
          type: "done",
          effort: "none",
          statefulSession: true,
          sessionInstanceId: "inst_1",
        };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    session.tell("Build finished.", false, "upd_no_tools");
    const updateEvents = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished" && ev.updateId === "upd_no_tools",
    );

    expect(llmCalls).toHaveLength(2);
    expect(llmCalls[1]!.tools).toHaveLength(1);
    expect(llmCalls[1]!.sessionKey).toBe("voice-live:vs_tell_no_tools:0");
    expect(llmCalls[1]!.expectedSessionInstanceId).toBe("inst_1");
    expect(llmCalls[1]!.input).toContain("Do not call any tools on this turn");
    expect(updateEvents.some((ev) => ev.type === "function_calls")).toBe(false);

    await session.close();
  });

  it("preserves concurrent note() calls arriving mid-turn for the following turn", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const llmCalls: CascadedLlmTurnInput[] = [];
    const turn1Entered = createDeferred();
    const releaseTurn1 = createDeferred();

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_concurrent_note",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak briefly.",
        tools: [],
        history: [{ role: "user", text: "Check status." }],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        if (llmCalls.length === 1) {
          turn1Entered.resolve();
          await releaseTurn1.promise;
          yield { type: "delta", text: "First reply." };
          yield {
            type: "done",
            effort: "none",
            statefulSession: true,
            sessionInstanceId: "inst_notes",
          };
          return;
        }
        yield { type: "delta", text: "Second reply." };
        yield {
          type: "done",
          effort: "none",
          statefulSession: true,
          sessionInstanceId: "inst_notes",
        };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.note("Before turn 1.");
    session.respond();
    await turn1Entered.promise;

    // A second note arrives while turn 1 is still streaming.
    session.note("Arrived mid-turn 1.");
    releaseTurn1.resolve();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    expect(llmCalls).toHaveLength(2);
    expect(llmCalls[0]!.input).toContain("Before turn 1.");
    expect(llmCalls[0]!.input).not.toContain("Arrived mid-turn 1.");
    expect(llmCalls[1]!.input).not.toContain("Before turn 1.");
    expect(llmCalls[1]!.input).toContain("Arrived mid-turn 1.");

    await session.close();
  });

  it("resets the seeded LLM session after a non-speculative LLM error so the next turn re-seeds full history", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_err_reset",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak briefly.",
        tools: [],
        history: [{ role: "user", text: "Important initial context." }],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        if (llmCalls.length === 1) {
          yield { type: "delta", text: "Seeded reply." };
          yield {
            type: "done",
            effort: "none",
            statefulSession: true,
            sessionInstanceId: "inst_a",
          };
          return;
        }
        if (llmCalls.length === 2) {
          yield { type: "error", code: "runtime_failed", message: "boom" };
          return;
        }
        yield { type: "delta", text: "Recovered reply." };
        yield {
          type: "done",
          effort: "none",
          statefulSession: true,
          sessionInstanceId: "inst_b",
        };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    session.respond();
    const errTurn = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );
    expect(
      errTurn.some(
        (ev) => ev.type === "provider_error" && ev.code === "runtime_failed",
      ),
    ).toBe(true);

    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    expect(llmCalls).toHaveLength(3);
    expect(llmCalls[0]!.sessionKey).toBe("voice-live:vs_err_reset:0");
    expect(llmCalls[1]!.sessionKey).toBe("voice-live:vs_err_reset:0");
    expect(llmCalls[1]!.expectedSessionInstanceId).toBe("inst_a");
    expect(llmCalls[2]!.sessionKey).toBe("voice-live:vs_err_reset:1");
    expect(llmCalls[2]!.expectedSessionInstanceId).toBeUndefined();
    expect(llmCalls[2]!.input).toContain("Important initial context.");
    expect(llmCalls[2]!.input).toContain("ASSISTANT: Seeded reply.");

    await session.close();
  });

  it("transparently re-seeds full history on session_stale and clears seeded state when statefulSession becomes false", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_stale_reseed",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak briefly.",
        tools: [],
        history: [{ role: "user", text: "My project is Apollo." }],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        if (llmCalls.length === 1) {
          yield { type: "delta", text: "Noted Apollo." };
          yield {
            type: "done",
            effort: "none",
            statefulSession: true,
            sessionInstanceId: "inst_1",
          };
          return;
        }
        if (llmCalls.length === 2) {
          // Resident session was evicted on daemon before Turn 2 ran.
          yield {
            type: "error",
            code: "session_stale",
            message: "session instance changed",
          };
          return;
        }
        if (llmCalls.length === 3) {
          // Transparent re-seed succeeds, then retires session (statefulSession: false).
          yield { type: "delta", text: "Apollo is on track." };
          yield { type: "done", effort: "none", statefulSession: false };
          return;
        }
        yield { type: "delta", text: "Still tracking Apollo." };
        yield {
          type: "done",
          effort: "none",
          statefulSession: true,
          sessionInstanceId: "inst_3",
        };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    session.respond();
    const turn2 = await collectUntil(
      iter,
      (ev) => ev.type === "response_finished",
    );
    expect(turn2.some((ev) => ev.type === "provider_error")).toBe(false);
    expect(
      turn2
        .filter(
          (ev): ev is Extract<LiveEvent, { type: "text_delta" }> =>
            ev.type === "text_delta",
        )
        .map((ev) => ev.text)
        .join(""),
    ).toContain("Apollo is on track.");

    // Turn 3 must proactively send full history because Turn 2 returned statefulSession: false.
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    expect(llmCalls).toHaveLength(4);
    expect(llmCalls[1]!.expectedSessionInstanceId).toBe("inst_1");
    expect(llmCalls[2]!.sessionKey).toBe("voice-live:vs_stale_reseed:1");
    expect(llmCalls[2]!.expectedSessionInstanceId).toBeUndefined();
    expect(llmCalls[2]!.input).toContain("My project is Apollo.");
    expect(llmCalls[2]!.input).toContain("ASSISTANT: Noted Apollo.");
    expect(llmCalls[3]!.expectedSessionInstanceId).toBeUndefined();
    expect(llmCalls[3]!.input).toContain("ASSISTANT: Apollo is on track.");

    await session.close();
  });

  it("ignores in-flight appendAudio frames when mute() arrives while awaiting VAD", async () => {
    const asr = createFakeAsr();
    const vadEntered = createDeferred();
    const releaseVad = createDeferred();
    const vad: SpeechActivityDetector = {
      async pushPCM(): Promise<SpeechActivity[]> {
        vadEntered.resolve();
        await releaseVad.promise;
        return [
          {
            throughSample: 512,
            speech: true,
            levelDb: -20,
            probability: 0.95,
          },
        ];
      },
      close() {
        // no-op
      },
    };

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_mute_race",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak briefly.",
        tools: [],
        history: [],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* () {
        yield { type: "done" };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const received: LiveEvent[] = [];
    const reader = (async () => {
      for await (const ev of session.events()) {
        received.push(ev);
      }
    })();

    const appendPromise = session.appendAudio(new Int16Array(768).fill(500));
    await vadEntered.promise;
    session.mute();
    releaseVad.resolve();
    await appendPromise;
    await flushMicrotasks();

    await session.close();
    await reader;
    expect(received.some((ev) => ev.type === "speech_started")).toBe(false);
  });

  it("rotates sessionKey epoch when a seeded delta turn finishes with statefulSession: false so full history never enters a dirty session", async () => {
    const asr = createFakeAsr();
    const vad = createScriptedVad([]);
    const llmCalls: CascadedLlmTurnInput[] = [];

    const session = await CascadedLiveSession.open({
      voiceSessionId: "vs_epoch_rotate_on_unseed",
      asr: asr.provider,
      vad,
      eotDetector: { predict: async () => 0.9 },
      setup: {
        instructions: "Speak briefly.",
        tools: [],
        history: [{ role: "user", text: "Seeded context alpha." }],
        tenantId: "tenant_1",
        liveEngine: "cascaded",
      },
      llmStream: async function* (input) {
        llmCalls.push(input);
        if (llmCalls.length === 1) {
          yield { type: "delta", text: "Turn one." };
          yield {
            type: "done",
            effort: "none",
            statefulSession: true,
            sessionInstanceId: "inst_0",
          };
          return;
        }
        if (llmCalls.length === 2) {
          yield { type: "delta", text: "Turn two." };
          yield { type: "done", effort: "none", statefulSession: false };
          return;
        }
        yield { type: "delta", text: "Turn three." };
        yield {
          type: "done",
          effort: "none",
          statefulSession: true,
          sessionInstanceId: "inst_1",
        };
      },
      tts: {
        synthesize: async () => ({
          pcm: syntheticSpeechPcm(0.1),
          sampleRate: 24_000,
        }),
      },
    });

    const iter = session.events()[Symbol.asyncIterator]();
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");
    session.respond();
    await collectUntil(iter, (ev) => ev.type === "response_finished");

    expect(llmCalls).toHaveLength(3);
    expect(llmCalls[0]!.sessionKey).toBe(
      "voice-live:vs_epoch_rotate_on_unseed:0",
    );
    expect(llmCalls[1]!.sessionKey).toBe(
      "voice-live:vs_epoch_rotate_on_unseed:0",
    );
    expect(llmCalls[1]!.expectedSessionInstanceId).toBe("inst_0");
    // Turn 2 transitioned seeded -> unseeded, so Turn 3 MUST rotate to epoch 1.
    expect(llmCalls[2]!.sessionKey).toBe(
      "voice-live:vs_epoch_rotate_on_unseed:1",
    );
    expect(llmCalls[2]!.expectedSessionInstanceId).toBeUndefined();
    expect(llmCalls[2]!.input).toContain("Seeded context alpha.");
    expect(llmCalls[2]!.input).toContain("ASSISTANT: Turn two.");

    await session.close();
  });
});
