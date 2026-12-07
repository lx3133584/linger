import { defineAgent } from "@livekit/agents";
import type { ASRProvider } from "./asr.js";
import { CascadedLiveSession } from "./cascaded-live.js";
import { createNodeServicesLiveLlmStreamer } from "./cascaded-llm.js";
import {
  loadConfig,
  sonioxLanguageHints,
  sonioxRealtimeModel,
} from "./config.js";
import { TeamHubVoiceRuntimeClient } from "./live-client.js";
import { LiveVoiceWorker } from "./live-worker.js";
import {
  voicePurposeFromMetadata,
  voiceSessionFromRoom,
  voiceSpeechFromMetadata,
} from "./livekit-worker.js";
import { LocalASRProvider } from "./local-asr.js";
import {
  createLocalTtsStreamer,
  createLocalTtsSynthesizer,
} from "./local-tts.js";
import { SonioxASRProvider } from "./soniox.js";
import { LocalInferenceEotDetector } from "./turn-controller.js";
import { SileroSpeechActivityDetector } from "./voice-activity.js";
import { XaiLiveSession } from "./xai-live.js";

// Local batch-segment ASR timing for Live mode: close segments after a 280 ms
// pause so SenseVoice/Qwen3-ASR begins decoding early, pace partials at 900 ms
// so short utterances do not launch a doomed partial right before segment close
// and queue the final behind it on a single-worker sidecar, require a fresh
// final before committing so trailing words are never truncated, and disable
// mid-pause speculation to protect stateful prompt caches.
const CASCADED_LOCAL_ASR_SEGMENT_CLOSE_MS = 280;
const CASCADED_LOCAL_ASR_TURN_END_MS = 900;
const CASCADED_LOCAL_ASR_PARTIAL_INTERVAL_MS = 900;
const CASCADED_LOCAL_TURN_CONTROLLER_OPTIONS = {
  requireFinalForCommit: true,
  disableSpeculation: true,
  preemptSilenceMs: 280,
  fastCommitSilenceMs: 450,
  mediumCommitSilenceMs: 650,
  patientCommitSilenceMs: 950,
  shortUtteranceSilenceMs: 450,
} as const;

export default defineAgent({
  prewarm: () => {
    SileroSpeechActivityDetector.prewarm();
    LocalInferenceEotDetector.prewarm();
  },
  entry: async (ctx) => {
    const config = loadConfig();
    if (voicePurposeFromMetadata(ctx.job.metadata) !== "chat_live") {
      throw new Error("Live worker only accepts live sessions");
    }
    const speech = voiceSpeechFromMetadata(ctx.job.metadata);
    const useCascaded = speech?.liveEngine === "cascaded";
    const client = new TeamHubVoiceRuntimeClient(
      config.teamhubBaseUrl,
      config.teamhubToken,
    );

    if (useCascaded) {
      if (
        !config.nodeServicesInternalUrl ||
        !config.nodeServicesInternalToken
      ) {
        throw new Error(
          "Cascaded Live voice requires NODE_SERVICES_INTERNAL_URL and token",
        );
      }
      const ttsMeta = speech.tts;
      if (
        !ttsMeta ||
        ttsMeta.engine !== "local" ||
        !ttsMeta.computerId ||
        !ttsMeta.tenantId ||
        !ttsMeta.ownerActorId
      ) {
        throw new Error(
          "Cascaded Live voice requires a ready Local TTS target",
        );
      }
      let asr: ASRProvider;
      if (speech.provider === "local") {
        const asrRelay =
          speech.computerId && speech.tenantId && speech.ownerActorId
            ? {
                url: config.nodeServicesInternalUrl,
                token: config.nodeServicesInternalToken,
                tenantId: speech.tenantId,
                ownerActorId: speech.ownerActorId,
                computerId: speech.computerId,
              }
            : undefined;
        if (!asrRelay && !config.localAsrUrl) {
          throw new Error(
            "Local Cascaded Live ASR requires a target Computer or VOICE_LOCAL_ASR_URL",
          );
        }
        asr = new LocalASRProvider({
          mode: "chat_dictation",
          modelId: speech.modelId,
          language: speech.language,
          useGpu: speech.useGpu,
          keepLoadedSeconds: speech.keepLoadedSeconds,
          segmentCloseMs: CASCADED_LOCAL_ASR_SEGMENT_CLOSE_MS,
          turnEndMs: CASCADED_LOCAL_ASR_TURN_END_MS,
          partialIntervalMs: CASCADED_LOCAL_ASR_PARTIAL_INTERVAL_MS,
          relay: asrRelay,
          directUrl: config.localAsrUrl,
          warmUp: true,
        });
      } else {
        if (!config.sonioxApiKey) {
          throw new Error("Cloud Cascaded Live ASR requires SONIOX_API_KEY");
        }
        const languageHints =
          speech.language && speech.language !== "auto"
            ? [speech.language]
            : sonioxLanguageHints;
        asr = new SonioxASRProvider({
          apiKey: config.sonioxApiKey,
          model: sonioxRealtimeModel,
          languageHints,
          diarization: false,
          dictation: true,
          proxy: config.providerProxy,
        });
      }

      const ttsRelay = {
        url: config.nodeServicesInternalUrl,
        token: config.nodeServicesInternalToken,
        tenantId: ttsMeta.tenantId,
        ownerActorId: ttsMeta.ownerActorId,
        computerId: ttsMeta.computerId,
      };
      const voiceSessionId = ctx.job.room?.name
        ? voiceSessionFromRoom(ctx.job.room.name)
        : undefined;

      await new LiveVoiceWorker(
        client,
        (setup) =>
          CascadedLiveSession.open({
            voiceSessionId,
            asr,
            ...(speech.provider === "local"
              ? {
                  turnControllerOptions: CASCADED_LOCAL_TURN_CONTROLLER_OPTIONS,
                }
              : {}),
            llmStream: createNodeServicesLiveLlmStreamer({
              url: config.nodeServicesInternalUrl,
              token: config.nodeServicesInternalToken,
            }),
            tts: {
              synthesize: createLocalTtsSynthesizer(ttsRelay),
              synthesizeStream: createLocalTtsStreamer(ttsRelay),
              modelId: ttsMeta.modelId,
              voice: ttsMeta.voice,
              speed: ttsMeta.speed,
              useGpu: ttsMeta.useGpu ?? speech.useGpu,
              keepLoadedSeconds:
                ttsMeta.keepLoadedSeconds ?? speech.keepLoadedSeconds,
              warmUp: true,
            },
            setup,
            warmUpLlm: true,
          }),
        { startedAt: Date.now() },
      ).run(ctx);
      return;
    }

    if (!config.xaiApiKey) throw new Error("Live voice requires XAI_API_KEY");
    await new LiveVoiceWorker(
      client,
      (setup) =>
        XaiLiveSession.open({
          apiKey: config.xaiApiKey,
          webSocketUrl: config.xaiLiveWebSocketUrl,
          proxy: config.providerProxy,
          audioTransport: config.xaiLiveAudioTransport,
          model: "grok-voice-3.0",
          voice: "carina",
          reasoningEffort: "high",
          setup,
        }),
      { startedAt: Date.now() },
    ).run(ctx);
  },
});
