import { randomUUID } from "node:crypto";
import { asError } from "@linger/service-kit";
import { log } from "@livekit/agents";
import type { ASRProvider, ASRStream } from "./asr.js";
import type {
  CascadedLlmStreamEvent,
  CascadedLlmStreamFn,
} from "./cascaded-llm.js";
import {
  applyBoundaryCrossfade,
  IncrementalTtsChunker,
  truncateSpokenLedger,
  type EmittedSpeechClause,
  type SpokenClauseLedgerEntry,
} from "./incremental-tts-chunker.js";
import {
  DICTATION_TTS_TARGET_SAMPLE_RATE,
  isLocalTtsStreamUnsupportedError,
  resamplePcm16,
  StreamingPcm16Resampler,
  type LocalTTSSynthesizeFn,
  type LocalTTSSynthesizeOutput,
  type LocalTTSSynthesizeStreamFn,
} from "./local-tts.js";
import {
  LiveSessionError,
  type LiveEvent,
  type LiveSession,
  type LiveSetup,
} from "./live-session.js";
import { cascadedInstructions } from "./realtime.js";
import {
  AcousticTurnController,
  LocalInferenceEotDetector,
  type EndOfTurnDetector,
  type TurnControllerEvent,
  type TurnControllerOptions,
} from "./turn-controller.js";
import {
  isFrameStreamingAutoregressiveTts,
  joinSpeechSegments,
  weightedSpeechLength,
} from "./tts-text.js";
import {
  LongSilenceCapper,
  remainingInterSegmentPauseMs,
} from "./tts-silence.js";
import {
  createDetectorResampler,
  SileroSpeechActivityDetector,
  type SpeechActivityDetector,
} from "./voice-activity.js";

const REPLY_SAMPLE_RATE = DICTATION_TTS_TARGET_SAMPLE_RATE; // 24 kHz
const REPLY_FRAME_SAMPLES = 480; // 20 ms at 24 kHz
const CROSSFADE_TAIL_SAMPLES = 120; // 5 ms at 24 kHz
const CAP_FADEOUT_SAMPLES = 240; // 10 ms at 24 kHz
const MAX_HISTORY_MESSAGES = 40;
const MAX_PENDING_NOTES = 32;
/**
 * Closes every turn that answers tool results. Without it a small local model
 * narrates each step ("let me look further") and ends the round on "I have
 * seen enough" without ever telling the result the user is waiting for.
 */
const AFTER_TOOL_RULE =
  "The user is waiting for the outcome. If another tool can advance the remaining work, return only its tool_calls now, with no spoken words. This includes switching sources and completing the next requested action. Do not repeat a successful action to recover from a later failure. Otherwise tell the user, in their language, the final result itself: the facts these results hold (for news, the two or three items that matter), never only that you found, read or looked at them. If you need the user to choose or confirm, ask that one question. For partial completion, include what is already done.";
const TTS_LOOKAHEAD_WHOLE_CHUNK = 1;
const SILENCE_INSPECT_SLICE_SAMPLES = 1_920; // 80 ms at 24 kHz (1 MOSS frame)
const MOSS_POST_SPEECH_SILENCE_ABORT_SECONDS = 2.5;
const MOSS_FIRST_CLAUSE_MIN_WEIGHT = 32;
const MOSS_FIRST_CLAUSE_FORCE_WEIGHT = 140;
const MOSS_LATER_CLAUSE_MIN_WEIGHT = 120;
const MOSS_LATER_CLAUSE_MAX_WEIGHT = 260;
const MOSS_CONTINUATION_INTER_CLAUSE_PAUSE_MS = 120;
const DEFAULT_LLM_WARMUP_JOIN_TIMEOUT_MS = 15_000;
const TRAILING_WEAK_CLAUSE_PUNCT_RE =
  /[,;:\u3001\uff0c\uff1b\uff1a\u2014\u2013]+$/u;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/u;

function prepareTtsClauseText(
  text: string,
  autoregressiveTts: boolean,
): string {
  if (!autoregressiveTts) return text;
  const trimmed = text.trim();
  if (!TRAILING_WEAK_CLAUSE_PUNCT_RE.test(trimmed)) return trimmed;
  // Autoregressive TTS (MOSS) treats a dangling trailing comma as an unfinished
  // thought and is prone to missing EOS; close the synthesis prompt cleanly
  // without altering the transcript text shown in the room.
  const terminal = CJK_CHAR_RE.test(trimmed) ? "\u3002" : ".";
  return trimmed.replace(TRAILING_WEAK_CLAUSE_PUNCT_RE, terminal);
}

interface ClauseAudioCaps {
  readonly maxRawSamples: number;
  readonly minVoicedBeforeSilenceAbortSamples: number;
  readonly postSpeechSilenceAbortSamples: number;
}

function maxClauseAudioCaps(text: string, speed: number): ClauseAudioCaps {
  const effectiveSpeed = Math.max(0.5, Math.min(2.0, speed || 1.0));
  const weight = Math.max(1, weightedSpeechLength(text));
  // Generous ~2x ceiling keeps slow prose intact while stopping missed-EOS
  // silence loops and phantom trailing speech from autoregressive TTS.
  const maxRawSeconds = Math.min(30, (2.2 + weight * 0.12) / effectiveSpeed);
  const minVoicedBeforeSilenceAbortSeconds = Math.max(
    0.35,
    (weight * 0.024) / effectiveSpeed,
  );
  const postSpeechSilenceSeconds =
    MOSS_POST_SPEECH_SILENCE_ABORT_SECONDS / effectiveSpeed;
  return {
    maxRawSamples: Math.max(
      REPLY_FRAME_SAMPLES,
      Math.round(maxRawSeconds * REPLY_SAMPLE_RATE),
    ),
    minVoicedBeforeSilenceAbortSamples: Math.max(
      REPLY_FRAME_SAMPLES,
      Math.round(minVoicedBeforeSilenceAbortSeconds * REPLY_SAMPLE_RATE),
    ),
    postSpeechSilenceAbortSamples: Math.max(
      REPLY_FRAME_SAMPLES,
      Math.round(postSpeechSilenceSeconds * REPLY_SAMPLE_RATE),
    ),
  };
}

function applyTailFadeOut(pcm: Int16Array): Int16Array {
  const fade = Math.min(CAP_FADEOUT_SAMPLES, pcm.length);
  if (fade <= 1) return pcm;
  const out = new Int16Array(pcm);
  const start = out.length - fade;
  for (let i = 0; i < fade; i += 1) {
    const gain = (fade - 1 - i) / (fade - 1);
    out[start + i] = Math.round(out[start + i]! * gain);
  }
  return out;
}

export interface CascadedLiveTurnMetrics {
  readonly turnId: string;
  readonly update: boolean;
  readonly eouWaitMs: number;
  readonly eotInferenceMs: number;
  readonly asrTailMs: number;
  readonly llmTtftMs: number;
  readonly speculationHit: boolean;
  readonly firstClauseMs: number;
  readonly ttsTtfaMs: number;
  readonly v2vLatencyMs: number;
  readonly canceled: boolean;
  readonly bargeInStopMs?: number;
}

export interface CascadedTtsConfig {
  readonly synthesize: LocalTTSSynthesizeFn;
  readonly synthesizeStream?: LocalTTSSynthesizeStreamFn;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  /** Pre-warm the local TTS worker in the background when the session opens. */
  readonly warmUp?: boolean;
}

export interface CascadedLiveSessionOptions {
  readonly voiceSessionId?: string;
  readonly asr: ASRProvider;
  readonly llmStream: CascadedLlmStreamFn;
  readonly tts: CascadedTtsConfig;
  readonly setup: LiveSetup | Promise<LiveSetup>;
  readonly vad?: SpeechActivityDetector;
  readonly eotDetector?: EndOfTurnDetector;
  readonly turnControllerOptions?: Omit<TurnControllerOptions, "eotDetector">;
  /**
   * When true (Cascaded Live Voice sessions), silently pre-warms the stateful
   * foreground LLM session and prompt prefix cache as soon as the call opens so
   * the user's first spoken turn hits a warm cache instead of paying cold
   * process/prefill latency.
   */
  readonly warmUpLlm?: boolean;
  /** Maximum total wall time from session open that Turn 1 waits to join an in-flight LLM warm-up. */
  readonly llmWarmupJoinTimeoutMs?: number;
  readonly onTurnMetrics?: (metrics: CascadedLiveTurnMetrics) => void;
}

interface ConversationMessage {
  readonly role: "user" | "assistant" | "system";
  text: string;
}

interface PendingNote {
  readonly id: number;
  readonly text: string;
}

interface FormattedTurnInput {
  readonly input: string;
  readonly maxConsumedNoteId: number;
}

interface SpeculativeRun {
  readonly transcript: string;
  readonly normalized: string;
  readonly startedAtMs: number;
  readonly maxConsumedNoteId: number;
  readonly abort: AbortController;
  readonly buffered: CascadedLlmStreamEvent[];
  firstTokenAtMs?: number;
  done: boolean;
  error?: Error;
  waiter?: () => void;
}

interface PreparedClauseAudio {
  readonly clause: EmittedSpeechClause;
  readonly chunks: AsyncIterable<Int16Array>;
  readonly abort: AbortController;
  readonly startedAtMs: number;
}

interface QueuedSpeechClause {
  readonly clause: EmittedSpeechClause;
  prepared?: PreparedClauseAudio;
}

function safeLogInfo(fields: Record<string, unknown>, message: string): void {
  try {
    log().info(fields, message);
  } catch {
    // @livekit/agents logger is uninitialized in standalone unit/benchmark harnesses.
  }
}

function normalizeForSpeculationMatch(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s,.!?;:\u3002\uff0c\uff01\uff1f\u3001\uff1b\uff1a]+$/gu, "")
    .replace(/\s+/gu, " ");
}

class AsyncEventChannel<T> {
  readonly #queue: T[] = [];
  readonly #waiters: Array<(result: IteratorResult<T>) => void> = [];
  #closed = false;
  #error: Error | undefined;

  push(item: T): void {
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    this.#queue.push(item);
  }

  close(error?: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#error = error === undefined ? undefined : asError(error);
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift()!;
      waiter({ value: undefined as T, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterableIterator<T> {
    while (true) {
      if (this.#queue.length > 0) {
        yield this.#queue.shift()!;
        continue;
      }
      if (this.#closed) {
        if (this.#error !== undefined) throw this.#error;
        return;
      }
      const next = await new Promise<IteratorResult<T>>((resolve) => {
        this.#waiters.push(resolve);
      });
      if (next.done) {
        if (this.#error !== undefined) throw this.#error;
        return;
      }
      yield next.value;
    }
  }
}

/**
 * Full-duplex cascaded Live session implementing `LiveSession` via a
 * Pipecat-inspired concurrent pipeline:
 *   24 kHz mic -> 16 kHz Streaming ASR + Silero VAD + Acoustic EOT
 *              -> Preemptive low-reasoning LLM (effort: "none")
 *              -> Asymmetric incremental clause chunker
 *              -> Lookahead-1 streaming Local TTS (Kokoro INT8 / MOSS)
 *              -> 24 kHz audio_delta + spoken-text truncation ledger.
 */
export class CascadedLiveSession implements LiveSession {
  readonly #sessionId: string;
  readonly #asr: ASRProvider;
  readonly #llmStream: CascadedLlmStreamFn;
  readonly #tts: CascadedTtsConfig;
  readonly #vad: SpeechActivityDetector;
  readonly #turnController: AcousticTurnController;
  readonly #onTurnMetrics?: (metrics: CascadedLiveTurnMetrics) => void;
  readonly #warmUpLlm: boolean;
  readonly #llmWarmupJoinTimeoutMs: number;
  readonly #instructions: string;
  readonly #events = new AsyncEventChannel<LiveEvent>();

  #setup: LiveSetup;
  #history: ConversationMessage[];
  #asrStream: ASRStream | undefined;
  #asrAbort = new AbortController();
  #ttsWarmupAbort = new AbortController();
  #llmWarmup:
    | {
        readonly epoch: number;
        readonly startedAtMs: number;
        readonly abort: AbortController;
        readonly promise: Promise<void>;
      }
    | undefined;
  #asrReaderTask: Promise<void> | undefined;
  #closed = false;
  #muted = false;
  #muteEpoch = 0;
  #speed: number;
  #ttsStreamSupported: boolean;

  #turnEpoch = 0;
  #turnSeq = 0;
  #llmSessionEpoch = 0;
  #llmSessionSeeded = false;
  #llmSessionHistoryDelivered = false;
  #llmSessionInstanceId: string | undefined;
  #activeItemId: string | undefined;
  #uncommittedSpeechPending = false;
  #committedSegments: string[] = [];
  #currentPartial = "";
  #carriedUserText: string | undefined;
  #pendingNoteSeq = 0;
  #pendingNotes: PendingNote[] = [];
  #lastUpdateCue: { id: string; cue: string } | undefined;

  #speculation: SpeculativeRun | undefined;
  readonly #micResampler = createDetectorResampler();
  #activeTurnAbort: AbortController | undefined;
  #activeTurnUpdate = false;
  #activeTurnUpdateId: string | undefined;
  #activeTurnUserText: string | undefined;
  #activeTurnRunning = false;
  #activeTurnLlmStarted = false;
  #activeTurnLlmCompleted = false;
  #activeTurnSpokenLedger: SpokenClauseLedgerEntry[] = [];
  #activeTurnCommittedToHistory = false;
  #activeTurnAudioStarted = false;
  #activeTurnPendingToolSummaries: string[] = [];
  #activeTurnPendingToolReply = false;
  #lastToolCallWasUpdate = false;
  #lastToolCallUpdateId: string | undefined;
  #lastSpokenTail = "";
  #queuedUpdate: { cue: string; allowTools: boolean; id: string } | undefined;

  static async open(
    options: CascadedLiveSessionOptions,
  ): Promise<CascadedLiveSession> {
    const [setup, vad] = await Promise.all([
      options.setup,
      options.vad ?? SileroSpeechActivityDetector.openPrewarmed(),
    ]);
    let eotDetector = options.eotDetector;
    if (!eotDetector) {
      try {
        eotDetector = LocalInferenceEotDetector.open();
      } catch {
        eotDetector = undefined;
      }
    }
    const session = new CascadedLiveSession(options, setup, vad, eotDetector);
    await session.#startAsrStream();
    session.#startTtsWarmup();
    session.#startLlmWarmup();
    return session;
  }

  private constructor(
    options: CascadedLiveSessionOptions,
    setup: LiveSetup,
    vad: SpeechActivityDetector,
    eotDetector: EndOfTurnDetector | undefined,
  ) {
    this.#sessionId = options.voiceSessionId ?? `cascaded_${randomUUID()}`;
    this.#asr = options.asr;
    this.#llmStream = options.llmStream;
    this.#tts = options.tts;
    this.#vad = vad;
    this.#setup = setup;
    this.#instructions = cascadedInstructions(
      setup.instructions,
      setup.tools,
      new Date(),
    );
    this.#onTurnMetrics = options.onTurnMetrics;
    this.#warmUpLlm = options.warmUpLlm ?? false;
    this.#llmWarmupJoinTimeoutMs =
      options.llmWarmupJoinTimeoutMs ?? DEFAULT_LLM_WARMUP_JOIN_TIMEOUT_MS;
    this.#speed = options.tts.speed ?? 1.0;
    this.#ttsStreamSupported = Boolean(options.tts.synthesizeStream);
    this.#history = setup.history.slice(-MAX_HISTORY_MESSAGES).map((msg) => ({
      role: msg.role,
      text: msg.text,
    }));
    this.#turnController = new AcousticTurnController({
      ...options.turnControllerOptions,
      eotDetector,
    });
  }

  #startTtsWarmup(): void {
    if (!this.#tts.warmUp || this.#closed) return;
    const warmAbort = new AbortController();
    this.#ttsWarmupAbort.signal.addEventListener(
      "abort",
      () => warmAbort.abort(),
      { once: true },
    );
    const input = {
      text: "ok",
      modelId: this.#tts.modelId,
      voice: this.#tts.voice,
      speed: this.#speed,
      useGpu: this.#tts.useGpu,
      keepLoadedSeconds: this.#tts.keepLoadedSeconds,
      signal: warmAbort.signal,
    };
    void (async () => {
      try {
        if (this.#ttsStreamSupported && this.#tts.synthesizeStream) {
          try {
            // Stop immediately after the first frame so autoregressive TTS
            // warms its ONNX worker without ever risking a long tail holding
            // the worker lock when the user's first reply arrives.
            for await (const chunk of this.#tts.synthesizeStream(input)) {
              if (chunk.pcm.length > 0) {
                warmAbort.abort();
                return;
              }
            }
            return;
          } catch (error) {
            if (warmAbort.signal.aborted) return;
            if (isLocalTtsStreamUnsupportedError(error)) {
              this.#ttsStreamSupported = false;
            } else {
              return;
            }
          }
        }
        await this.#tts.synthesize(input);
      } catch {
        // Warm-up is best-effort; real turn synthesis reports errors if TTS is down.
      }
    })();
  }

  #startLlmWarmup(): void {
    if (!this.#warmUpLlm || this.#closed || this.#llmWarmup) return;
    const warmupEpoch = this.#llmSessionEpoch;
    const sessionKey = this.#currentLlmSessionKey();
    const startedAtMs = performance.now();
    const abort = new AbortController();
    const readinessCue =
      this.#setup.tools.length > 0
        ? 'Silent internal readiness probe (never played to the user). Acknowledge with {"speech":"ready","tool_calls":[]} only. On every following USER turn, answer the user directly in spoken language inside speech.'
        : "Silent internal readiness probe (never played to the user). Reply with OK.";
    // Warm only the stable instructions and tool prefix; defer pre-call Room
    // history to the first real turn so an unanswered historical user message
    // in the Room can never trigger tool calls during warm-up and force a reset.
    const input = `## Session Readiness\n${readinessCue}`;

    const warmup = {
      epoch: warmupEpoch,
      startedAtMs,
      abort,
      promise: Promise.resolve(),
    };
    const promise = (async () => {
      let failed = false;
      let sawToolCalls = false;
      let statefulSession = false;
      let sessionInstanceId: string | undefined;
      try {
        for await (const ev of this.#llmStream({
          tenantId: this.#setup.tenantId ?? "default",
          ownerActorId: this.#setup.ownerActorId,
          agentActorId: this.#setup.agentActorId,
          sessionKey,
          turnKey: `${this.#sessionId}:warmup`,
          instructions: this.#instructions,
          input,
          tools: this.#setup.tools,
          ...(this.#llmWarmupJoinTimeoutMs >= 1_000
            ? {
                timeoutMs: Math.min(60_000, this.#llmWarmupJoinTimeoutMs),
              }
            : {}),
          signal: abort.signal,
        })) {
          if (abort.signal.aborted || this.#closed) return;
          if (ev.type === "error") {
            failed = true;
          } else if (ev.type === "tool_calls" && ev.calls.length > 0) {
            sawToolCalls = true;
          } else if (ev.type === "done") {
            statefulSession = ev.statefulSession === true;
            sessionInstanceId = statefulSession
              ? ev.sessionInstanceId
              : undefined;
          }
        }
        if (
          !abort.signal.aborted &&
          !this.#closed &&
          warmupEpoch === this.#llmSessionEpoch
        ) {
          if (!failed && !sawToolCalls) {
            // Only mark the thread seeded when the underlying Runtime actually
            // persisted state for sessionKey (Codex / Antigravity / Claude / Pi).
            // Stateless Runtimes still benefit from prefix and KV cache warm-up
            // while continuing to send full history.
            this.#llmSessionSeeded = statefulSession;
            this.#llmSessionHistoryDelivered = false;
            this.#llmSessionInstanceId = statefulSession
              ? sessionInstanceId
              : undefined;
            safeLogInfo(
              {
                voiceSessionId: this.#sessionId,
                durationMs: Math.round(performance.now() - startedAtMs),
                statefulSession,
              },
              "Voice cascaded live LLM warm-up completed",
            );
          } else {
            this.#resetLlmSession();
          }
        }
      } catch {
        if (
          !abort.signal.aborted &&
          !this.#closed &&
          warmupEpoch === this.#llmSessionEpoch
        ) {
          this.#resetLlmSession();
        }
      } finally {
        if (this.#llmWarmup === warmup) {
          this.#llmWarmup = undefined;
        }
      }
    })();
    warmup.promise = promise;
    this.#llmWarmup = warmup;
  }

  async #awaitLlmWarmup(signal: AbortSignal): Promise<void> {
    const warmup = this.#llmWarmup;
    if (!warmup || warmup.epoch !== this.#llmSessionEpoch) return;
    const remainingMs = Math.max(
      0,
      this.#llmWarmupJoinTimeoutMs - (performance.now() - warmup.startedAtMs),
    );
    if (remainingMs === 0) {
      warmup.abort.abort();
      this.#llmWarmup = undefined;
      this.#resetLlmSession();
      return;
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      warmup.promise,
      new Promise<void>((resolve) => {
        const onAbort = () => {
          if (timer !== undefined) clearTimeout(timer);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          timedOut = true;
          resolve();
        }, remainingMs);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (signal.aborted) return;
    if (timedOut && this.#llmWarmup === warmup) {
      warmup.abort.abort();
      this.#llmWarmup = undefined;
      this.#resetLlmSession();
    }
  }

  #resetLlmSession(): void {
    this.#llmWarmup?.abort.abort();
    this.#llmWarmup = undefined;
    this.#llmSessionEpoch += 1;
    this.#llmSessionSeeded = false;
    this.#llmSessionHistoryDelivered = false;
    this.#llmSessionInstanceId = undefined;
  }

  #currentLlmSessionKey(): string {
    return `voice-live:${this.#sessionId}:${this.#llmSessionEpoch}`;
  }

  async #startAsrStream(): Promise<void> {
    const stream = await this.#asr.open(this.#asrAbort.signal);
    this.#asrStream = stream;
    this.#asrReaderTask = this.#consumeAsr(stream);
  }

  async #consumeAsr(stream: ASRStream): Promise<void> {
    try {
      for await (const event of stream.events()) {
        if (this.#closed) return;
        if (event.kind === "partial") {
          const text = (event.text ?? "").trim();
          if (!text) continue;
          if (!this.#turnController.inTurn && !this.#uncommittedSpeechPending) {
            continue;
          }
          this.#currentPartial = text;
          const combined = this.#composeUserTranscript();
          if (this.#activeItemId) {
            this.#events.push({
              type: "transcript_delta",
              itemId: this.#activeItemId,
              text: combined,
            });
          }
          const turnEvents = this.#turnController.onTranscript(combined, {
            isFinal: false,
          });
          if (turnEvents.length > 0) {
            this.#handleTurnEvents(turnEvents);
          }
        } else if (event.kind === "final") {
          const text = (event.text ?? "").trim();
          if (!text) continue;
          if (!this.#turnController.inTurn && !this.#uncommittedSpeechPending) {
            continue;
          }
          this.#committedSegments.push(text);
          this.#currentPartial = "";
          const combined = this.#composeUserTranscript();
          if (this.#activeItemId) {
            this.#events.push({
              type: "transcript_delta",
              itemId: this.#activeItemId,
              text: combined,
            });
          }
          const turnEvents = this.#turnController.onTranscript(combined, {
            isFinal: true,
          });
          if (turnEvents.length > 0) {
            this.#handleTurnEvents(turnEvents);
          } else if (
            !this.#turnController.inTurn &&
            this.#uncommittedSpeechPending
          ) {
            // Delayed local ASR final arrived after VAD silence window closed
            // without committing (for example on cold model load): commit once.
            this.#handleTurnEvents([
              {
                type: "commit",
                transcript: combined,
                eotProbability: 1,
                eouWaitMs: 0,
                eotInferenceMs: 0,
              },
            ]);
          }
        } else if (event.kind === "finalization_ack") {
          const turnEvents = this.#turnController.onFinalizationAck();
          if (turnEvents.length > 0) {
            this.#handleTurnEvents(turnEvents);
          } else if (!this.#turnController.inTurn && this.#carriedUserText) {
            this.#handleTurnEvents([
              {
                type: "commit",
                transcript: "",
                eotProbability: 1,
                eouWaitMs: 0,
                eotInferenceMs: 0,
              },
            ]);
          }
        }
      }
    } catch (error) {
      if (!this.#closed) {
        this.#events.push({
          type: "provider_error",
          code: "cascaded_asr_error",
          detail:
            error instanceof Error ? error.message.slice(0, 200) : "ASR failed",
        });
      }
    }
  }

  #handleTurnEvents(turnEvents: readonly TurnControllerEvent[]): void {
    for (const event of turnEvents) {
      if (this.#closed) return;
      if (event.type === "speech_started") {
        // User started talking: drop any queued background update so LiveVoiceWorker
        // keeps ownership of retrying it once the conversation goes quiet.
        this.#queuedUpdate = undefined;
        // If the user resumes speaking before any reply audio has played
        // (e.g. during cold LLM startup after a brief pause), cancel the
        // silent reply and carry the prior utterance so both parts merge into
        // one turn via voice-live-arbiter's continuesTurn() deduplication.
        if (this.#activeTurnRunning && !this.#activeTurnAudioStarted) {
          const prevUserText = !this.#activeTurnUpdate
            ? this.#activeTurnUserText
            : undefined;
          if (prevUserText) {
            this.#carriedUserText = prevUserText;
            const last = this.#history.at(-1);
            if (last?.role === "user" && last.text === prevUserText) {
              this.#history.pop();
            }
          }
          this.#abortActiveReply({
            forceResetLlmSession: Boolean(prevUserText),
          });
        }
        this.#activeItemId = `item_${++this.#turnSeq}`;
        this.#uncommittedSpeechPending = true;
        this.#committedSegments = [];
        this.#currentPartial = "";
        this.#events.push({
          type: "speech_started",
          itemId: this.#activeItemId,
        });
      } else if (event.type === "speculate") {
        this.#startSpeculation(event.transcript);
      } else if (event.type === "speculation_canceled") {
        this.#cancelSpeculation();
      } else if (event.type === "request_final") {
        void this.#asrStream?.finalize?.().catch(() => undefined);
      } else if (event.type === "commit") {
        const itemId = this.#activeItemId ?? `item_${++this.#turnSeq}`;
        const spoken = this.#composeUserTranscript() || event.transcript;
        const carried = this.#carriedUserText;
        this.#carriedUserText = undefined;
        const finalTranscript = carried
          ? spoken
            ? `${carried} ${spoken}`
            : carried
          : spoken;
        this.#activeItemId = undefined;
        this.#uncommittedSpeechPending = false;
        this.#committedSegments = [];
        this.#currentPartial = "";
        // Discard any buffered local ASR audio for the utterance we just
        // committed so silence frames after the reply finishes cannot flush
        // the same speech segment a second time as a duplicate final.
        this.#asrStream?.discardPending?.();
        this.#events.push({
          type: "transcript_completed",
          itemId,
          text: finalTranscript,
        });
        this.#pushHistory({ role: "user", text: finalTranscript });
        void this.#runReplyTurn({
          buildInput: () =>
            this.#formatTurnInput({
              deltaLines: [`USER: ${finalTranscript}`],
            }),
          userText: finalTranscript,
          userTranscriptForSpeculation: finalTranscript,
          eouWaitMs: event.eouWaitMs,
          eotInferenceMs: event.eotInferenceMs,
          update: false,
          allowTools: true,
        });
      }
    }
  }

  #composeUserTranscript(): string {
    const parts = [
      ...this.#committedSegments,
      ...(this.#currentPartial ? [this.#currentPartial] : []),
    ];
    return parts.join(" ").trim();
  }

  async appendAudio(frame: Int16Array): Promise<void> {
    if (this.#closed || this.#muted || frame.length === 0) return;
    const muteEpoch = this.#muteEpoch;
    // LiveVoiceWorker already gates echo to digital silence while reply audio
    // plays and forwards real user audio whenever no audio is playing or after
    // admitting barge-in. Keep feeding VAD/ASR continuously so continued speech
    // during LLM thinking and barge-in onsets are never dropped.
    const pcm16k = this.#micResampler(frame);
    if (pcm16k.length === 0) return;

    this.#turnController.pushAudio16k(pcm16k);
    if (this.#asrStream) {
      await this.#asrStream.sendPCM(pcm16k);
      if (this.#closed || this.#muted || muteEpoch !== this.#muteEpoch) return;
    }

    const vadObservations = await this.#vad.pushPCM(pcm16k);
    if (this.#closed || this.#muted || muteEpoch !== this.#muteEpoch) return;
    for (const activity of vadObservations) {
      const turnEvents = await this.#turnController.onVadActivity(activity);
      if (this.#closed || this.#muted || muteEpoch !== this.#muteEpoch) return;
      this.#handleTurnEvents(turnEvents);
    }
  }

  mute(): void {
    if (this.#muted) return;
    this.#muted = true;
    this.#muteEpoch += 1;
    if (this.#closed) return;
    const turnEvents = this.#turnController.flushOnMute();
    if (turnEvents.length > 0) {
      this.#handleTurnEvents(turnEvents);
      if (
        turnEvents.some((ev) => ev.type === "request_final") &&
        !this.#asrStream?.finalize
      ) {
        this.#handleTurnEvents(this.#turnController.onFinalizationAck());
      }
    } else if (this.#uncommittedSpeechPending) {
      const text = this.#composeUserTranscript();
      if (text || this.#carriedUserText) {
        this.#handleTurnEvents([
          {
            type: "commit",
            transcript: text,
            eotProbability: 1,
            eouWaitMs: 0,
            eotInferenceMs: 0,
          },
        ]);
      } else {
        this.#uncommittedSpeechPending = false;
        this.#activeItemId = undefined;
      }
    }
  }

  unmute(): void {
    if (!this.#muted) return;
    this.#muted = false;
    if (!this.#turnController.inTurn && !this.#uncommittedSpeechPending) {
      this.#asrStream?.discardPending?.();
    }
  }

  #resetInputState(): void {
    this.#activeItemId = undefined;
    this.#uncommittedSpeechPending = false;
    this.#committedSegments = [];
    this.#currentPartial = "";
    this.#carriedUserText = undefined;
    this.#turnController.reset();
    this.#asrStream?.discardPending?.();
    this.#cancelSpeculation();
  }

  #abortActiveReply(options?: {
    playedMs?: number;
    localSpeech?: boolean;
    forceResetLlmSession?: boolean;
  }): void {
    const cancelStartedAt = performance.now();
    this.#turnEpoch += 1;

    const wasRunning = this.#activeTurnRunning;
    const llmStarted = this.#activeTurnLlmStarted;
    const llmCompleted = this.#activeTurnLlmCompleted;
    const wasUpdate = this.#activeTurnUpdate;
    const updateId = this.#activeTurnUpdateId;
    const ledger = this.#activeTurnSpokenLedger;
    const alreadyCommitted = this.#activeTurnCommittedToHistory;
    const pendingToolSummaries = this.#activeTurnPendingToolSummaries.splice(0);

    this.#activeTurnAbort?.abort();
    this.#activeTurnAbort = undefined;
    this.#activeTurnRunning = false;
    this.#activeTurnLlmStarted = false;
    this.#activeTurnLlmCompleted = false;
    this.#activeTurnUpdate = false;
    this.#activeTurnUpdateId = undefined;
    this.#activeTurnUserText = undefined;
    this.#activeTurnSpokenLedger = [];
    this.#activeTurnCommittedToHistory = false;
    this.#activeTurnPendingToolReply = false;
    this.#lastToolCallWasUpdate = false;
    this.#lastToolCallUpdateId = undefined;
    this.#lastSpokenTail = "";

    if (wasRunning && !alreadyCommitted) {
      const heardText =
        options?.playedMs !== undefined
          ? truncateSpokenLedger(ledger, options.playedMs)
          : "";
      if (heardText) {
        this.#pushHistory({
          role: "assistant",
          text: `${heardText} [interrupted]`,
        });
      }
      for (const summary of pendingToolSummaries) {
        this.#pushHistory({ role: "system", text: summary });
      }
      if (!llmStarted) {
        // Turn was canceled before sending any input to the LLM (for example
        // continued user speech while joining background warm-up): keep the
        // warm session thread intact so the merged turn still hits cache.
      } else if (
        !options?.forceResetLlmSession &&
        llmCompleted &&
        this.#llmSessionSeeded
      ) {
        // Keep the warm stateful LLM thread (and its prompt prefix cache)
        // alive when the LLM already finished cleanly and only TTS playout
        // was interrupted; report the truncation incrementally instead.
        this.note(
          heardText
            ? `Your previous spoken reply was interrupted by the user; they only heard: "${heardText}" [interrupted]`
            : "Your previous spoken reply was interrupted by the user before any audio was heard [interrupted].",
        );
      } else {
        // An in-flight LLM turn was aborted mid-stream (or an unheard user
        // turn is being continued): rotate the thread so the next turn starts
        // cleanly from history.
        this.#resetLlmSession();
      }
      if (this.#activeTurnAudioStarted) {
        this.#activeTurnAudioStarted = false;
        this.#events.push({ type: "audio_done" });
      }
      this.#events.push({
        type: "response_finished",
        canceled: true,
        ...(wasUpdate && updateId ? { updateId } : {}),
      });
      const bargeInStopMs = Math.round(performance.now() - cancelStartedAt);
      safeLogInfo(
        {
          voiceSessionId: this.#sessionId,
          bargeInStopMs,
          playedMs: options?.playedMs ?? 0,
        },
        "Voice cascaded live turn canceled on barge-in",
      );
    }
  }

  cancel(options?: { playedMs?: number; localSpeech?: boolean }): void {
    this.#queuedUpdate = undefined;
    // Preserve an active barge-in utterance already opened in the turn
    // controller when LiveVoiceWorker interrupts the playing reply.
    if (!this.#turnController.inTurn) {
      this.#resetInputState();
    } else {
      this.#cancelSpeculation();
    }
    this.#abortActiveReply(options);
  }

  respond(): void {
    if (this.#closed) return;
    void this.#runReplyTurn({
      buildInput: () => this.#formatTurnInput({}),
      eouWaitMs: 0,
      eotInferenceMs: 0,
      update: false,
      allowTools: true,
    });
  }

  tell(cue: string, allowTools: boolean, id: string): void {
    if (this.#closed) return;
    this.#lastUpdateCue = { id, cue };
    // Never abort an active user turn for an incoming background update; queue
    // it to run once the user's turn finishes cleanly.
    if (this.#activeTurnRunning && !this.#activeTurnUpdate) {
      this.#queuedUpdate = { cue, allowTools, id };
      return;
    }
    this.#queuedUpdate = undefined;
    this.#events.push({ type: "update_accepted", id });
    void this.#runReplyTurn({
      buildInput: () =>
        this.#formatTurnInput({
          updateCue: cue,
          disallowTools: !allowTools && this.#setup.tools.length > 0,
        }),
      eouWaitMs: 0,
      eotInferenceMs: 0,
      update: true,
      updateId: id,
      allowTools,
    });
  }

  repeatUpdate(id: string, allowTools: boolean): void {
    if (this.#closed || !this.#lastUpdateCue || this.#lastUpdateCue.id !== id) {
      return;
    }
    this.tell(this.#lastUpdateCue.cue, allowTools, id);
  }

  abandon(code: string): void {
    this.#llmWarmup?.abort.abort();
    this.#llmWarmup = undefined;
    this.#queuedUpdate = undefined;
    this.#resetInputState();
    this.#abortActiveReply();
    this.#closed = true;
    this.#events.close(new LiveSessionError(code, true));
  }

  note(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.#pendingNotes.push({ id: ++this.#pendingNoteSeq, text: trimmed });
    if (this.#pendingNotes.length > MAX_PENDING_NOTES) {
      this.#pendingNotes.shift();
    }
  }

  sendToolResults(
    results: Array<{ callId: string; output: string }>,
    options?: { reply?: boolean },
  ): void {
    if (this.#closed) return;
    const summary = results
      .map((item) => `[tool_result call_id=${item.callId}]\n${item.output}`)
      .join("\n\n");
    // Tools launch in parallel with opening speech TTS; if the opening turn is
    // still streaming audio, queue the tool result so it commits after the
    // opening speech and chains seamlessly without cutting off the intro.
    if (this.#activeTurnRunning) {
      if (summary) {
        this.#activeTurnPendingToolSummaries.push(summary);
      }
      if (options?.reply !== false) {
        this.#activeTurnPendingToolReply = true;
      }
      return;
    }
    if (summary) {
      this.#pushHistory({ role: "system", text: summary });
    }
    const continueUpdate = this.#lastToolCallWasUpdate;
    const continueUpdateId = this.#lastToolCallUpdateId;
    const previousSpokenTail = this.#lastSpokenTail;
    this.#lastToolCallWasUpdate = false;
    this.#lastToolCallUpdateId = undefined;
    this.#lastSpokenTail = "";
    if (options?.reply !== false) {
      void this.#runReplyTurn({
        buildInput: () =>
          this.#formatTurnInput({
            deltaLines: summary ? [`SYSTEM: ${summary}`] : [],
            afterTool: true,
          }),
        eouWaitMs: 0,
        eotInferenceMs: 0,
        update: continueUpdate,
        ...(continueUpdate && continueUpdateId
          ? { updateId: continueUpdateId }
          : {}),
        allowTools: true,
        previousSpokenTail,
      });
    }
  }

  setSpeed(speed: number): boolean {
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2.0) return false;
    this.#speed = speed;
    return true;
  }

  events(): AsyncIterable<LiveEvent> {
    return this.#events;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#asrAbort.abort();
    this.#ttsWarmupAbort.abort();
    this.#llmWarmup?.abort.abort();
    this.#llmWarmup = undefined;
    this.#resetInputState();
    this.#abortActiveReply();
    this.#vad.close();
    if (this.#asrStream) {
      await this.#asrStream.close().catch(() => undefined);
      this.#asrStream = undefined;
    }
    await this.#asrReaderTask?.catch(() => undefined);
    this.#events.close();
  }

  #startSpeculation(transcript: string): void {
    // Skip speculative calls once a stateful LLM thread (e.g. Codex) is seeded:
    // running speculation on the shared thread risks discarding its KV cache on
    // pause-cancel, while a detached stateless speculation would pay cold prefill.
    if (
      this.#closed ||
      this.#activeTurnRunning ||
      this.#llmWarmup ||
      this.#llmSessionSeeded
    ) {
      return;
    }
    const normalized = normalizeForSpeculationMatch(transcript);
    if (!normalized) return;
    if (this.#speculation?.normalized === normalized) return;
    this.#cancelSpeculation();

    const abort = new AbortController();
    // Run speculation statelessly (without sessionKey) against full formatted
    // conversation input so canceling on a mid-sentence pause never pollutes
    // or discards the warmed stateful LLM thread and its prompt prefix cache.
    const preview = this.#formatConversationInput(undefined, transcript);
    const run: SpeculativeRun = {
      transcript,
      normalized,
      startedAtMs: performance.now(),
      maxConsumedNoteId: preview.maxConsumedNoteId,
      abort,
      buffered: [],
      done: false,
    };
    this.#speculation = run;

    const turnKey = `${this.#sessionId}:spec:${++this.#turnSeq}`;
    void (async () => {
      try {
        // Speculation buffers deltas and tool calls only: it NEVER executes
        // tool calls and NEVER emits audio until promoted by commit().
        for await (const ev of this.#llmStream({
          tenantId: this.#setup.tenantId ?? "default",
          ownerActorId: this.#setup.ownerActorId,
          agentActorId: this.#setup.agentActorId,
          turnKey,
          instructions: this.#instructions,
          input: preview.input,
          tools: this.#setup.tools,
          signal: abort.signal,
        })) {
          if (abort.signal.aborted) return;
          if (ev.type === "delta" && run.firstTokenAtMs === undefined) {
            run.firstTokenAtMs = performance.now();
          }
          run.buffered.push(ev);
          run.waiter?.();
          run.waiter = undefined;
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          run.error = asError(error);
        }
      } finally {
        run.done = true;
        run.waiter?.();
        run.waiter = undefined;
      }
    })();
  }

  #cancelSpeculation(): void {
    if (!this.#speculation) return;
    this.#speculation.abort.abort();
    this.#speculation = undefined;
  }

  async *#iterateSpeculation(
    run: SpeculativeRun,
    signal: AbortSignal,
  ): AsyncIterable<CascadedLlmStreamEvent> {
    let index = 0;
    while (!signal.aborted) {
      while (index < run.buffered.length) {
        yield run.buffered[index]!;
        index += 1;
      }
      if (run.done) {
        if (run.error !== undefined) throw run.error;
        return;
      }
      await new Promise<void>((resolve) => {
        run.waiter = resolve;
        const onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  async #runReplyTurn(params: {
    readonly buildInput: () => FormattedTurnInput;
    readonly userText?: string;
    readonly userTranscriptForSpeculation?: string;
    readonly eouWaitMs: number;
    readonly eotInferenceMs: number;
    readonly update: boolean;
    readonly updateId?: string;
    readonly allowTools: boolean;
    readonly previousSpokenTail?: string;
  }): Promise<void> {
    if (this.#closed) return;
    // Defensive guard: a background update never preempts an active user turn.
    if (params.update && this.#activeTurnRunning && !this.#activeTurnUpdate) {
      return;
    }
    // Cancel any background warm-up still holding the local TTS worker lock.
    this.#ttsWarmupAbort.abort();
    // Preempt any prior active turn cleanly.
    if (this.#activeTurnRunning) {
      this.#abortActiveReply();
    }

    const epoch = ++this.#turnEpoch;
    const turnId = `turn_${++this.#turnSeq}`;
    const commitAtMs = performance.now();
    const abort = new AbortController();

    this.#activeTurnAbort = abort;
    this.#activeTurnRunning = true;
    this.#activeTurnLlmStarted = false;
    this.#activeTurnLlmCompleted = false;
    this.#activeTurnUpdate = params.update;
    this.#activeTurnUpdateId = params.updateId;
    this.#activeTurnUserText = params.userText;
    this.#activeTurnSpokenLedger = [];
    this.#activeTurnCommittedToHistory = false;
    this.#activeTurnAudioStarted = false;
    this.#activeTurnPendingToolSummaries = [];
    this.#activeTurnPendingToolReply = false;

    if (!params.update) {
      this.#events.push({ type: "response_started" });
    }

    let speculationHit = false;
    const wasSeededBeforeTurn = this.#llmSessionSeeded;
    let streamSource: AsyncIterable<CascadedLlmStreamEvent>;
    let llmStartedAtMs = commitAtMs;
    let firstTokenAtMs: number | undefined;
    let consumedNoteUpToId = 0;
    let sentDeltaTurn = false;

    const openLlmStream = (
      turnKeySuffix: string,
    ): AsyncIterable<CascadedLlmStreamEvent> => {
      sentDeltaTurn = this.#llmSessionSeeded;
      const expectedSessionInstanceId = sentDeltaTurn
        ? this.#llmSessionInstanceId
        : undefined;
      const built = params.buildInput();
      consumedNoteUpToId = Math.max(
        consumedNoteUpToId,
        built.maxConsumedNoteId,
      );
      // Keep the declared tool schema constant across every turn in the session
      // so tool-disabled update turns never change the daemon's resident session
      // signature and force a cold reset. Tool calls are forbidden via an inline
      // turn constraint and suppressed in the stream handler when !allowTools.
      return this.#llmStream({
        tenantId: this.#setup.tenantId ?? "default",
        ownerActorId: this.#setup.ownerActorId,
        agentActorId: this.#setup.agentActorId,
        sessionKey: this.#currentLlmSessionKey(),
        ...(expectedSessionInstanceId ? { expectedSessionInstanceId } : {}),
        turnKey: `${this.#sessionId}:${turnId}${turnKeySuffix}`,
        instructions: this.#instructions,
        input: built.input,
        tools: this.#setup.tools,
        signal: abort.signal,
      });
    };

    const activeSpec = this.#speculation;
    this.#speculation = undefined;
    if (
      activeSpec &&
      !params.update &&
      params.userTranscriptForSpeculation &&
      activeSpec.normalized ===
        normalizeForSpeculationMatch(params.userTranscriptForSpeculation)
    ) {
      speculationHit = true;
      consumedNoteUpToId = activeSpec.maxConsumedNoteId;
      this.#activeTurnLlmStarted = true;
      llmStartedAtMs = activeSpec.startedAtMs;
      firstTokenAtMs = activeSpec.firstTokenAtMs;
      abort.signal.addEventListener("abort", () => activeSpec.abort.abort(), {
        once: true,
      });
      streamSource = this.#iterateSpeculation(activeSpec, abort.signal);
    } else {
      if (activeSpec) {
        // Speculation ran statelessly without sessionKey, so aborting it leaves
        // the warmed stateful LLM thread intact.
        activeSpec.abort.abort();
      }
      await this.#awaitLlmWarmup(abort.signal);
      if (abort.signal.aborted || epoch !== this.#turnEpoch) return;
      this.#activeTurnLlmStarted = true;
      streamSource = openLlmStream("");
    }

    // Autoregressive frame-streaming TTS (MOSS-TTS-Nano) streams audio in ~160 ms
    // regardless of sentence length, but can miss EOS and hallucinate trailing
    // speech on short fragments or dangling commas. Wait for complete terminal
    // sentences for MOSS while keeping fast comma-level opening clauses for
    // whole-chunk CPU TTS (Kokoro).
    const autoregressiveTts = isFrameStreamingAutoregressiveTts(
      this.#tts.modelId,
    );
    const ttsLookahead = autoregressiveTts ? 0 : TTS_LOOKAHEAD_WHOLE_CHUNK;
    // Share one continuation context across all clauses of the same MOSS turn
    // so later sentences inherit Clause 0's acoustic state (timbre/pitch/energy).
    const ttsContextId = autoregressiveTts
      ? `${this.#sessionId}:${turnId}`.slice(0, 128)
      : undefined;
    const chunker = autoregressiveTts
      ? new IncrementalTtsChunker({
          speed: this.#speed,
          firstClauseMinWeight: MOSS_FIRST_CLAUSE_MIN_WEIGHT,
          firstClauseForceWeight: MOSS_FIRST_CLAUSE_FORCE_WEIGHT,
          laterClauseMinWeight: MOSS_LATER_CLAUSE_MIN_WEIGHT,
          laterClauseMaxWeight: MOSS_LATER_CLAUSE_MAX_WEIGHT,
          splitFirstClauseOnComma: false,
        })
      : new IncrementalTtsChunker({
          speed: this.#speed,
          firstClauseMinWeight: 10,
          firstClauseForceWeight: 26,
          laterClauseMinWeight: 24,
          laterClauseMaxWeight: 96,
          splitFirstClauseOnComma: true,
        });
    const pendingClauses: QueuedSpeechClause[] = [];
    let clauseWaiter: (() => void) | undefined;
    let llmFinished = false;
    let llmErrored = false;
    let firstClauseAtMs: number | undefined;
    let firstAudioAtMs: number | undefined;
    let firstClauseSynthStartedAtMs: number | undefined;
    const spokenTexts: string[] = [];
    let emittedToolCalls = false;

    const startClause = (
      entry: QueuedSpeechClause,
      prefetch: boolean,
    ): PreparedClauseAudio => {
      if (entry.prepared) return entry.prepared;
      if (firstClauseSynthStartedAtMs === undefined) {
        firstClauseSynthStartedAtMs = performance.now();
      }
      const clauseAbort = new AbortController();
      abort.signal.addEventListener("abort", () => clauseAbort.abort(), {
        once: true,
      });
      const ttsText = prepareTtsClauseText(
        entry.clause.text,
        autoregressiveTts,
      );
      const prepared: PreparedClauseAudio = {
        clause: entry.clause,
        chunks: this.#synthesizeClause(
          ttsText,
          clauseAbort.signal,
          prefetch,
          ttsContextId,
        ),
        abort: clauseAbort,
        startedAtMs: performance.now(),
      };
      entry.prepared = prepared;
      return prepared;
    };

    const primeLookahead = () => {
      if (abort.signal.aborted || epoch !== this.#turnEpoch) return;
      const limit = Math.min(ttsLookahead, pendingClauses.length);
      for (let i = 0; i < limit; i += 1) {
        startClause(pendingClauses[i]!, true);
      }
    };

    const enqueueClause = (clause: EmittedSpeechClause) => {
      if (abort.signal.aborted || epoch !== this.#turnEpoch) return;
      if (firstClauseAtMs === undefined) {
        firstClauseAtMs = performance.now();
      }
      pendingClauses.push({ clause });
      primeLookahead();
      clauseWaiter?.();
      clauseWaiter = undefined;
    };

    const producer = (async () => {
      let statefulSession = false;
      let sessionInstanceId: string | undefined;
      let retriedAfterStale = false;
      let emittedAnyOutput = false;
      try {
        // Drain the LLM stream without blocking on TTS playout so
        // #activeTurnLlmCompleted flips true as soon as the model finishes,
        // preserving the stateful prompt cache when the user barges in later.
        let currentSource = streamSource;
        while (true) {
          let retryStaleSession = false;
          for await (const ev of currentSource) {
            if (abort.signal.aborted || epoch !== this.#turnEpoch) return;
            if (ev.type === "delta" && ev.text) {
              emittedAnyOutput = true;
              if (firstTokenAtMs === undefined) {
                firstTokenAtMs = performance.now();
              }
              for (const clause of chunker.push(ev.text)) {
                enqueueClause(clause);
              }
            } else if (ev.type === "tool_calls" && ev.calls.length > 0) {
              if (!params.allowTools) {
                continue;
              }
              emittedAnyOutput = true;
              // Dispatch tool calls the moment the LLM emits them so tool
              // execution overlaps with opening-speech TTS instead of waiting
              // for all intro audio to finish synthesizing.
              emittedToolCalls = true;
              this.#lastToolCallWasUpdate = params.update;
              this.#lastToolCallUpdateId = params.updateId;
              this.#events.push({
                type: "function_calls",
                calls: [...ev.calls],
                update: params.update,
              });
            } else if (ev.type === "done") {
              statefulSession = ev.statefulSession === true;
              sessionInstanceId = statefulSession
                ? ev.sessionInstanceId
                : undefined;
            } else if (ev.type === "error") {
              if (
                ev.code === "session_stale" &&
                !speculationHit &&
                sentDeltaTurn &&
                !retriedAfterStale &&
                !emittedAnyOutput
              ) {
                retriedAfterStale = true;
                retryStaleSession = true;
                safeLogInfo(
                  {
                    voiceSessionId: this.#sessionId,
                    turnId,
                  },
                  "Voice cascaded live LLM session stale; re-seeding with full history",
                );
                this.#resetLlmSession();
                break;
              }
              llmErrored = true;
              this.#events.push({
                type: "provider_error",
                code: ev.code,
                detail: ev.message.slice(0, 200),
              });
            }
          }
          if (
            retryStaleSession &&
            !abort.signal.aborted &&
            epoch === this.#turnEpoch
          ) {
            statefulSession = false;
            sessionInstanceId = undefined;
            currentSource = openLlmStream(":reseed");
            continue;
          }
          break;
        }
        if (!abort.signal.aborted && epoch === this.#turnEpoch) {
          if (!llmErrored) {
            this.#activeTurnLlmCompleted = true;
            if (!speculationHit) {
              if (sentDeltaTurn && !statefulSession) {
                // Rotate the session epoch before the next full-history turn so
                // full history can never be appended into a lingering process
                // from the old sessionKey.
                this.#resetLlmSession();
              } else {
                this.#llmSessionSeeded = statefulSession;
                this.#llmSessionHistoryDelivered = statefulSession;
                this.#llmSessionInstanceId = statefulSession
                  ? sessionInstanceId
                  : undefined;
              }
            }
          } else if (!speculationHit) {
            this.#resetLlmSession();
          }
          for (const clause of chunker.flush()) {
            enqueueClause(clause);
          }
        }
      } catch (error) {
        llmErrored = true;
        if (!abort.signal.aborted && epoch === this.#turnEpoch) {
          if (!speculationHit) {
            this.#resetLlmSession();
          }
          this.#events.push({
            type: "provider_error",
            code: "cascaded_llm_error",
            detail:
              error instanceof Error
                ? error.message.slice(0, 200)
                : "LLM stream failed",
          });
        }
      } finally {
        llmFinished = true;
        clauseWaiter?.();
        clauseWaiter = undefined;
      }
    })();

    // Consumer: streams synthesized PCM clauses in strict order with crossfade
    // and natural inter-clause pauses. Whole-chunk TTS prefetches one clause
    // ahead while single-locked frame-streaming TTS (MOSS) synthesizes serially.
    let playedCursorMs = 0;
    let previousTail = new Int16Array(0);
    let audioStarted = false;

    const consumer = (async () => {
      while (!abort.signal.aborted && epoch === this.#turnEpoch) {
        const queued = pendingClauses.shift();
        if (!queued) {
          if (llmFinished) break;
          await new Promise<void>((resolve) => {
            clauseWaiter = resolve;
          });
          continue;
        }
        // Frame-streaming TTS (MOSS) starts in ~160 ms regardless of length;
        // merge any adjacent un-prepared later sentences already buffered while
        // the prior clause played so MOSS keeps continuous prosody across them.
        let activeQueued = queued;
        if (autoregressiveTts && queued.clause.index > 0 && !queued.prepared) {
          let mergedText = queued.clause.text;
          let mergedPauseAfterMs = queued.clause.pauseAfterMs;
          while (pendingClauses.length > 0) {
            const peek = pendingClauses[0]!;
            if (peek.prepared) break;
            const candidate = joinSpeechSegments(mergedText, peek.clause.text);
            if (
              weightedSpeechLength(candidate) > MOSS_LATER_CLAUSE_MAX_WEIGHT
            ) {
              break;
            }
            pendingClauses.shift();
            mergedText = candidate;
            mergedPauseAfterMs = peek.clause.pauseAfterMs;
          }
          if (mergedText !== queued.clause.text) {
            activeQueued = {
              clause: {
                index: queued.clause.index,
                text: mergedText,
                pauseAfterMs: mergedPauseAfterMs,
              },
            };
          }
        }
        const next = startClause(activeQueued, ttsLookahead > 0);
        primeLookahead();
        const clauseStartMs = playedCursorMs;
        let clauseSamples = 0;
        let clauseCapped = false;
        let capReason: "duration" | "post_speech_silence" | undefined;
        const caps = maxClauseAudioCaps(next.clause.text, this.#speed);
        let firstChunkOfClause = true;
        const capper = new LongSilenceCapper(REPLY_SAMPLE_RATE);
        // Stage samples into exact 20 ms (480-sample) frames across streaming
        // chunks so LiveVoiceWorker playout never receives ragged partial frames.
        const stage = new Int16Array(REPLY_FRAME_SAMPLES);
        let staged = 0;

        try {
          const flushStage = (): void => {
            if (
              staged <= 0 ||
              abort.signal.aborted ||
              epoch !== this.#turnEpoch
            ) {
              staged = 0;
              return;
            }
            const tail = stage.slice(0, staged);
            staged = 0;
            this.#events.push({ type: "audio_delta", pcm: tail });
          };
          const emitAudioChunk = (
            capped: Int16Array,
            forceFadeAndCut = false,
          ): boolean => {
            if (
              capped.length === 0 ||
              clauseCapped ||
              abort.signal.aborted ||
              epoch !== this.#turnEpoch
            ) {
              return clauseCapped;
            }
            const remaining = caps.maxRawSamples - clauseSamples;
            let bounded = capped;
            if (remaining <= 0) {
              clauseCapped = true;
              capReason ??= "duration";
              next.abort.abort();
              return true;
            }
            if (capped.length >= remaining || forceFadeAndCut) {
              const take = Math.min(capped.length, remaining);
              bounded = applyTailFadeOut(capped.subarray(0, take));
              clauseCapped = true;
              capReason ??= "duration";
              next.abort.abort();
            }
            const smoothed =
              firstChunkOfClause && previousTail.length > 0
                ? applyBoundaryCrossfade(
                    previousTail,
                    bounded,
                    CROSSFADE_TAIL_SAMPLES,
                  )
                : bounded;
            firstChunkOfClause = false;

            if (!audioStarted) {
              audioStarted = true;
              this.#activeTurnAudioStarted = true;
              firstAudioAtMs = performance.now();
              this.#events.push({
                type: "audio_started",
                update: params.update,
              });
            }

            if (clauseSamples === 0) {
              const prevSpoken =
                spokenTexts.at(-1) ??
                (params.previousSpokenTail
                  ? params.previousSpokenTail
                  : undefined);
              spokenTexts.push(next.clause.text);
              const needsSpace =
                prevSpoken !== undefined &&
                (prevSpoken.codePointAt(prevSpoken.length - 1) ?? 0) <= 0x7f &&
                !/^\s/u.test(next.clause.text);
              this.#events.push({
                type: "text_delta",
                text: needsSpace ? ` ${next.clause.text}` : next.clause.text,
                update: params.update,
              });
            }

            let offset = 0;
            while (offset < smoothed.length) {
              if (abort.signal.aborted || epoch !== this.#turnEpoch)
                return true;
              const take = Math.min(
                REPLY_FRAME_SAMPLES - staged,
                smoothed.length - offset,
              );
              stage.set(smoothed.subarray(offset, offset + take), staged);
              staged += take;
              offset += take;
              if (staged === REPLY_FRAME_SAMPLES) {
                staged = 0;
                this.#events.push({ type: "audio_delta", pcm: stage.slice() });
              }
            }

            clauseSamples += smoothed.length;
            const tailLen = Math.min(CROSSFADE_TAIL_SAMPLES, smoothed.length);
            previousTail = smoothed.slice(smoothed.length - tailLen);
            return clauseCapped;
          };

          for await (const rawPcm of next.chunks) {
            if (abort.signal.aborted || epoch !== this.#turnEpoch) return;
            // Inspect in 80 ms slices so a post-speech silence runaway inside a
            // batched chunk trips BEFORE any trailing phantom syllables play.
            for (
              let offset = 0;
              offset < rawPcm.length;
              offset += SILENCE_INSPECT_SLICE_SAMPLES
            ) {
              const slice = rawPcm.subarray(
                offset,
                Math.min(rawPcm.length, offset + SILENCE_INSPECT_SLICE_SAMPLES),
              );
              const capped = capper.push(slice);
              const hitSilenceAbort =
                autoregressiveTts &&
                capper.voicedSamples >=
                  caps.minVoicedBeforeSilenceAbortSamples &&
                capper.currentQuietSamples >=
                  caps.postSpeechSilenceAbortSamples;
              const hitDurationCap = capper.rawSamples >= caps.maxRawSamples;
              if (emitAudioChunk(capped, !hitSilenceAbort && hitDurationCap)) {
                break;
              }
              if (hitSilenceAbort) {
                clauseCapped = true;
                capReason = "post_speech_silence";
                next.abort.abort();
                break;
              }
              if (hitDurationCap) {
                clauseCapped = true;
                capReason = "duration";
                next.abort.abort();
                break;
              }
            }
            if (clauseCapped) break;
          }
          if (!clauseCapped) {
            emitAudioChunk(capper.flush());
          }
          flushStage();
          if (clauseCapped) {
            safeLogInfo(
              {
                voiceSessionId: this.#sessionId,
                modelId: this.#tts.modelId,
                clauseIndex: next.clause.index,
                capReason: capReason ?? "duration",
                rawDurationMs: Math.round(
                  (capper.rawSamples * 1_000) / REPLY_SAMPLE_RATE,
                ),
                voicedDurationMs: Math.round(
                  (capper.voicedSamples * 1_000) / REPLY_SAMPLE_RATE,
                ),
                cappedDurationMs: Math.round(
                  (clauseSamples * 1_000) / REPLY_SAMPLE_RATE,
                ),
              },
              "Voice cascaded live TTS clause capped",
            );
          }

          if (clauseSamples > 0) {
            const clauseDurationMs =
              (clauseSamples * 1_000) / REPLY_SAMPLE_RATE;
            this.#activeTurnSpokenLedger.push({
              text: next.clause.text,
              startMs: clauseStartMs,
              durationMs: clauseDurationMs,
            });
            playedCursorMs += clauseDurationMs;

            // Add natural inter-clause pause when another clause follows,
            // deducting trailing quiet audio already emitted by this clause.
            // Autoregressive continuation (MOSS with contextId) synthesizes
            // its own natural sentence breath, so keep the artificial floor compact.
            if (pendingClauses.length > 0 || !llmFinished) {
              const targetPauseMs = ttsContextId
                ? Math.min(
                    next.clause.pauseAfterMs,
                    MOSS_CONTINUATION_INTER_CLAUSE_PAUSE_MS,
                  )
                : next.clause.pauseAfterMs;
              const remainingPauseMs = remainingInterSegmentPauseMs(
                targetPauseMs,
                capper.emittedTrailingQuietSamples,
                REPLY_SAMPLE_RATE,
              );
              const pauseSamples = Math.round(
                (remainingPauseMs * REPLY_SAMPLE_RATE) / 1_000,
              );
              if (pauseSamples > 0 && !abort.signal.aborted) {
                const pausePcm = new Int16Array(pauseSamples);
                const lastSample = previousTail[previousTail.length - 1] ?? 0;
                if (lastSample !== 0) {
                  const fadeLen = Math.min(
                    CROSSFADE_TAIL_SAMPLES,
                    pauseSamples,
                  );
                  for (let i = 0; i < fadeLen; i += 1) {
                    const gain =
                      0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fadeLen));
                    pausePcm[i] = Math.round(lastSample * gain);
                  }
                }
                for (
                  let pauseOffset = 0;
                  pauseOffset < pausePcm.length;
                  pauseOffset += REPLY_FRAME_SAMPLES
                ) {
                  this.#events.push({
                    type: "audio_delta",
                    pcm: pausePcm.slice(
                      pauseOffset,
                      Math.min(
                        pausePcm.length,
                        pauseOffset + REPLY_FRAME_SAMPLES,
                      ),
                    ),
                  });
                }
                playedCursorMs += remainingPauseMs;
                previousTail = new Int16Array(CROSSFADE_TAIL_SAMPLES);
              }
            }
          }
        } catch (error) {
          if (!abort.signal.aborted && epoch === this.#turnEpoch) {
            this.#events.push({
              type: "provider_error",
              code: "cascaded_tts_error",
              detail:
                error instanceof Error
                  ? error.message.slice(0, 200)
                  : "TTS synthesis failed",
            });
          }
        }
      }
    })();

    await Promise.all([producer, consumer]);

    if (epoch !== this.#turnEpoch || abort.signal.aborted) {
      return;
    }

    if (audioStarted) {
      this.#activeTurnAudioStarted = false;
      this.#events.push({ type: "audio_done" });
    }

    const fullSpoken = spokenTexts
      .reduce((acc, part) => joinSpeechSegments(acc, part), "")
      .trim();
    if (fullSpoken) {
      this.#pushHistory({ role: "assistant", text: fullSpoken });
    }
    if (!llmErrored && consumedNoteUpToId > 0) {
      this.#pendingNotes = this.#pendingNotes.filter(
        (entry) => entry.id > consumedNoteUpToId,
      );
    }
    // If a stateless speculative turn was promoted while a warm stateful LLM
    // thread is active, feed the promoted exchange incrementally on the next
    // turn so the stateful thread stays synchronized without losing its cache.
    if (speculationHit && wasSeededBeforeTurn && !llmErrored) {
      const syncLines: string[] = [];
      if (params.userText) syncLines.push(`USER: ${params.userText}`);
      if (fullSpoken) syncLines.push(`ASSISTANT: ${fullSpoken}`);
      if (syncLines.length > 0) {
        this.note(syncLines.join("\n"));
      }
    }
    const queuedToolSummaries = this.#activeTurnPendingToolSummaries.splice(0);
    for (const summary of queuedToolSummaries) {
      this.#pushHistory({ role: "system", text: summary });
    }
    const queuedToolReply = this.#activeTurnPendingToolReply;
    const queuedUpdate = this.#queuedUpdate;
    this.#activeTurnCommittedToHistory = true;
    this.#activeTurnRunning = false;
    this.#activeTurnLlmStarted = false;
    this.#activeTurnLlmCompleted = false;
    this.#activeTurnUserText = undefined;
    this.#activeTurnAbort = undefined;
    this.#activeTurnPendingToolReply = false;
    if (emittedToolCalls && !queuedToolReply) {
      this.#lastSpokenTail = fullSpoken;
    }

    if (queuedToolReply) {
      // Tools already completed before opening speech finished; chain directly
      // into the follow-up turn without emitting a premature response_finished.
      this.#lastToolCallWasUpdate = false;
      this.#lastToolCallUpdateId = undefined;
      this.#lastSpokenTail = "";
      void this.#runReplyTurn({
        buildInput: () =>
          this.#formatTurnInput({
            deltaLines: queuedToolSummaries.map((item) => `SYSTEM: ${item}`),
            afterTool: true,
          }),
        eouWaitMs: 0,
        eotInferenceMs: 0,
        update: params.update,
        ...(params.update && params.updateId
          ? { updateId: params.updateId }
          : {}),
        allowTools: true,
        previousSpokenTail: fullSpoken,
      });
    } else {
      this.#events.push({
        type: "response_finished",
        canceled: false,
        ...(params.update && params.updateId
          ? { updateId: params.updateId }
          : {}),
      });
      if (
        !params.update &&
        !emittedToolCalls &&
        queuedUpdate &&
        !this.#closed &&
        !this.#turnController.inTurn
      ) {
        this.#queuedUpdate = undefined;
        this.tell(queuedUpdate.cue, queuedUpdate.allowTools, queuedUpdate.id);
      }
    }

    const llmTtftMs =
      firstTokenAtMs !== undefined
        ? Math.max(0, Math.round(firstTokenAtMs - llmStartedAtMs))
        : 0;
    const firstClauseMs =
      firstClauseAtMs !== undefined && firstTokenAtMs !== undefined
        ? Math.max(0, Math.round(firstClauseAtMs - firstTokenAtMs))
        : 0;
    const ttsTtfaMs =
      firstAudioAtMs !== undefined && firstClauseSynthStartedAtMs !== undefined
        ? Math.max(0, Math.round(firstAudioAtMs - firstClauseSynthStartedAtMs))
        : 0;
    const v2vLatencyMs =
      firstAudioAtMs !== undefined
        ? Math.max(
            0,
            Math.round(params.eouWaitMs + (firstAudioAtMs - commitAtMs)),
          )
        : 0;

    const metrics: CascadedLiveTurnMetrics = {
      turnId,
      update: params.update,
      eouWaitMs: params.eouWaitMs,
      eotInferenceMs: Math.round(params.eotInferenceMs),
      asrTailMs: 0,
      llmTtftMs,
      speculationHit,
      firstClauseMs,
      ttsTtfaMs,
      v2vLatencyMs,
      canceled: false,
    };
    this.#onTurnMetrics?.(metrics);
    safeLogInfo(
      {
        voiceSessionId: this.#sessionId,
        ...metrics,
      },
      "Voice cascaded live turn metrics",
    );
  }

  #synthesizeClause(
    text: string,
    signal: AbortSignal,
    prefetch: boolean,
    contextId?: string,
  ): AsyncIterable<Int16Array> {
    const input = {
      text,
      modelId: this.#tts.modelId,
      voice: this.#tts.voice,
      speed: this.#speed,
      useGpu: this.#tts.useGpu,
      keepLoadedSeconds: this.#tts.keepLoadedSeconds,
      ...(contextId ? { contextId } : {}),
      signal,
    };
    const streamFn = this.#tts.synthesizeStream;
    const synthFn = this.#tts.synthesize;
    const useStreaming = this.#ttsStreamSupported && Boolean(streamFn);
    const markStreamUnsupported = () => {
      this.#ttsStreamSupported = false;
    };

    if (!prefetch) {
      return {
        async *[Symbol.asyncIterator]() {
          if (useStreaming && streamFn) {
            let resampler: StreamingPcm16Resampler | undefined;
            let resamplerRate: number | undefined;
            try {
              for await (const chunk of streamFn(input)) {
                if (signal.aborted) return;
                if (chunk.pcm.length === 0) continue;
                if (chunk.sampleRate === REPLY_SAMPLE_RATE) {
                  yield chunk.pcm;
                } else {
                  if (!resampler || resamplerRate !== chunk.sampleRate) {
                    resampler = new StreamingPcm16Resampler(
                      chunk.sampleRate,
                      REPLY_SAMPLE_RATE,
                    );
                    resamplerRate = chunk.sampleRate;
                  }
                  const resampled = resampler.pushSamples(chunk.pcm);
                  if (resampled.length > 0) yield resampled;
                }
              }
              if (resampler && !signal.aborted) {
                const tail = resampler.flush();
                if (tail.length > 0) yield tail;
              }
              return;
            } catch (error) {
              if (signal.aborted) return;
              if (isLocalTtsStreamUnsupportedError(error)) {
                markStreamUnsupported();
              } else {
                throw error;
              }
            }
          }
          const result: LocalTTSSynthesizeOutput = await synthFn(input);
          if (!signal.aborted && result.pcm.length > 0) {
            yield resamplePcm16(
              result.pcm,
              result.sampleRate,
              REPLY_SAMPLE_RATE,
            );
          }
        },
      };
    }

    // Kick off synthesis immediately (lookahead prefetch) into a buffered
    // async iterable so clause N+1 computes while clause N plays.
    const buffer: Int16Array[] = [];
    let waiter: (() => void) | undefined;
    let done = false;
    let failure: Error | undefined;

    void (async () => {
      try {
        if (useStreaming && streamFn) {
          let resampler: StreamingPcm16Resampler | undefined;
          let resamplerRate: number | undefined;
          try {
            for await (const chunk of streamFn(input)) {
              if (signal.aborted) return;
              if (chunk.pcm.length === 0) continue;
              let out: Int16Array;
              if (chunk.sampleRate === REPLY_SAMPLE_RATE) {
                out = chunk.pcm;
              } else {
                if (!resampler || resamplerRate !== chunk.sampleRate) {
                  resampler = new StreamingPcm16Resampler(
                    chunk.sampleRate,
                    REPLY_SAMPLE_RATE,
                  );
                  resamplerRate = chunk.sampleRate;
                }
                out = resampler.pushSamples(chunk.pcm);
              }
              if (out.length > 0) {
                buffer.push(out);
                waiter?.();
                waiter = undefined;
              }
            }
            if (resampler && !signal.aborted) {
              const tail = resampler.flush();
              if (tail.length > 0) {
                buffer.push(tail);
                waiter?.();
                waiter = undefined;
              }
            }
            return;
          } catch (error) {
            if (isLocalTtsStreamUnsupportedError(error)) {
              markStreamUnsupported();
            } else {
              throw error;
            }
          }
        }
        const result: LocalTTSSynthesizeOutput = await synthFn(input);
        if (!signal.aborted && result.pcm.length > 0) {
          buffer.push(
            resamplePcm16(result.pcm, result.sampleRate, REPLY_SAMPLE_RATE),
          );
        }
      } catch (error) {
        if (!signal.aborted) {
          failure = asError(error);
        }
      } finally {
        done = true;
        waiter?.();
        waiter = undefined;
      }
    })();

    return {
      async *[Symbol.asyncIterator]() {
        let index = 0;
        while (!signal.aborted) {
          while (index < buffer.length) {
            yield buffer[index]!;
            index += 1;
          }
          if (done) {
            if (failure !== undefined) throw failure;
            return;
          }
          await new Promise<void>((resolve) => {
            waiter = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      },
    };
  }

  #pushHistory(message: ConversationMessage): void {
    this.#history.push(message);
    if (this.#history.length > MAX_HISTORY_MESSAGES) {
      this.#history.splice(0, this.#history.length - MAX_HISTORY_MESSAGES);
    }
  }

  #formatTurnInput(params: {
    readonly deltaLines?: readonly string[];
    readonly updateCue?: string;
    readonly speculativeUserText?: string;
    readonly disallowTools?: boolean;
    /** The turn answers tool results the user is waiting on. */
    readonly afterTool?: boolean;
  }): FormattedTurnInput {
    if (!this.#llmSessionSeeded || !this.#llmSessionHistoryDelivered) {
      return this.#formatConversationInput(
        params.updateCue,
        params.speculativeUserText,
        params.disallowTools,
        params.afterTool,
      );
    }
    // Thread is already seeded via sessionKey: send only incremental notes and
    // this turn's new input to avoid O(N^2) prompt bloat across turns.
    const lines: string[] = [];
    const maxConsumedNoteId = this.#pendingNotes.at(-1)?.id ?? 0;
    if (this.#pendingNotes.length > 0) {
      lines.push("## Latest Context Notes");
      for (const note of this.#pendingNotes) {
        lines.push(note.text);
      }
      lines.push("");
    }
    if (params.deltaLines && params.deltaLines.length > 0) {
      for (const line of params.deltaLines) {
        lines.push(line);
      }
    }
    if (params.updateCue) {
      if (lines.length > 0) lines.push("");
      lines.push("## Coordinator Update Cue");
      lines.push(params.updateCue);
    }
    if (params.disallowTools) {
      if (lines.length > 0) lines.push("");
      lines.push("## Turn Constraint");
      lines.push(
        "Do not call any tools on this turn. Return tool_calls: [] and speak directly.",
      );
    }
    if (params.afterTool) {
      if (lines.length > 0) lines.push("");
      lines.push("## Current Response");
      lines.push(AFTER_TOOL_RULE);
    }
    const text = lines.join("\n").trim();
    if (!text) {
      return this.#formatConversationInput(
        params.updateCue,
        undefined,
        params.disallowTools,
        params.afterTool,
      );
    }
    return {
      input: text,
      maxConsumedNoteId,
    };
  }

  #formatConversationInput(
    updateCue?: string,
    speculativeUserText?: string,
    disallowTools?: boolean,
    afterTool?: boolean,
  ): FormattedTurnInput {
    const lines: string[] = [];
    lines.push("## Conversation");
    for (const msg of this.#history) {
      lines.push(`${msg.role.toUpperCase()}: ${msg.text}`);
    }
    if (speculativeUserText) {
      lines.push(`USER: ${speculativeUserText}`);
    }
    const maxConsumedNoteId = this.#pendingNotes.at(-1)?.id ?? 0;
    // Place transient notes after the conversation history so stateless
    // runtimes keep a stable conversation prefix for KV/prompt cache reuse.
    if (this.#pendingNotes.length > 0) {
      lines.push("");
      lines.push("## Latest Context Notes");
      for (const note of this.#pendingNotes) {
        lines.push(note.text);
      }
    }
    if (updateCue) {
      lines.push("");
      lines.push("## Coordinator Update Cue");
      lines.push(updateCue);
    }
    if (disallowTools) {
      lines.push("");
      lines.push("## Turn Constraint");
      lines.push(
        "Do not call any tools on this turn. Return tool_calls: [] and speak directly.",
      );
    }
    if (afterTool) {
      lines.push("");
      lines.push("## Current Response");
      lines.push(AFTER_TOOL_RULE);
    }
    return {
      input: lines.join("\n"),
      maxConsumedNoteId,
    };
  }
}
