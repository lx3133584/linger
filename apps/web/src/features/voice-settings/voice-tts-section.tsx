import { PlayIcon, Shield01Icon, StopIcon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalTtsActionRequest,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
  TeamHubUpdateVoiceSettingsRequest,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import { SettingsCard, SettingsSection } from "./voice-settings-layout";
import {
  DEFAULT_VOICE_SETTINGS,
  localTtsQueryKey,
} from "./voice-settings-queries";
import {
  formatTtsVoiceLabel,
  groupSystemVoices,
  isCloningVoice,
  preferredSystemVoiceLanguages,
  requiresTtsLicenseDisclosure,
  resolveSelectedTtsModel,
  ttsActionErrorCopy,
  ttsFallbackReasonCopy,
  type SystemVoiceDescriptor,
} from "./voice-tts-copy";
import { TtsModelDialogs, VoiceTtsModelRow } from "./voice-tts-model-row";
import {
  createVoiceTtsPlayer,
  type TtsPlaybackState,
  type VoiceTtsPlayer,
} from "./voice-tts-player";
import { staticTtsPreviewUrl } from "./voice-tts-preview-samples";
import {
  actOnLocalComputerTts,
  isValidLocalTtsVoiceId,
  localTtsActionMutationKey,
  localTtsQueryOptions,
  refreshLocalComputerTts,
} from "./voice-tts-queries";

const ACTIVE_DOWNLOAD_POLL_MS = 1_500;
const UNREPORTED_ACTION_LIMIT_MS = 60_000;
const MODEL_DEFAULT_VOICE = "__model_default__";
const SYSTEM_DEFAULT_VOICE = "__system_default__";
const SYSTEM_OTHER_DIVIDER = "__system_other_divider__";

interface RequestedTtsSnapshot {
  modelError: string | undefined;
  modelState: TeamHubLocalTtsModel["state"] | undefined;
  observedAt: string | undefined;
}

interface AcceptedTtsAction {
  action: TeamHubLocalTtsActionRequest["action"];
  modelId: string;
  requestedFrom: RequestedTtsSnapshot;
  unconfirmed?: boolean;
}

function requestedTtsSnapshot(
  view: TeamHubLocalTtsView | undefined,
  modelId: string | undefined,
): RequestedTtsSnapshot {
  const model = view?.models.find((item) => item.id === modelId);
  return {
    modelError: model?.error?.message,
    modelState: model?.state,
    observedAt: view?.observed_at,
  };
}

/**
 * Holds an accepted TTS action's pending UI state until the Computer reports a
 * snapshot reflecting the transition, preventing the row from flashing back to
 * Download/Downloaded between 202 Accepted and the first live status report.
 */
function unreportedTtsAction(
  accepted: AcceptedTtsAction | null,
  view: TeamHubLocalTtsView | undefined,
): AcceptedTtsAction | undefined {
  if (!accepted) return undefined;
  const now = requestedTtsSnapshot(view, accepted.modelId);
  const unmoved =
    now.modelState === accepted.requestedFrom.modelState &&
    now.modelError === accepted.requestedFrom.modelError;
  if (accepted.action === "download") return unmoved ? accepted : undefined;
  return unmoved && now.observedAt === accepted.requestedFrom.observedAt
    ? accepted
    : undefined;
}

export interface VoiceTtsSectionProps {
  computerId?: string;
  computerName?: string;
  computerOffline: boolean;
  onUpdateSettings: (
    patch: TeamHubUpdateVoiceSettingsRequest,
    options?: { forwardTtsConfigure?: boolean },
  ) => void;
  savingSettings: boolean;
  settings: TeamHubVoiceSettings;
  tenantId: string;
}

function readRawSystemVoices(): SystemVoiceDescriptor[] {
  if (
    typeof window === "undefined" ||
    !("speechSynthesis" in window) ||
    typeof window.speechSynthesis?.getVoices !== "function"
  ) {
    return [];
  }
  return window.speechSynthesis.getVoices().map((voice) => ({
    default: voice.default,
    lang: voice.lang,
    localService: voice.localService,
    name: voice.name,
    voiceURI: voice.voiceURI,
  }));
}

function useLocalTtsLibrary({
  computerId,
  computerOffline,
  onBeforeSelect,
  onUpdateSettings,
  settings,
  tenantId,
}: {
  computerId?: string;
  computerOffline: boolean;
  onBeforeSelect?: () => void;
  onUpdateSettings: (
    patch: TeamHubUpdateVoiceSettingsRequest,
    options?: { forwardTtsConfigure?: boolean },
  ) => void;
  settings: TeamHubVoiceSettings;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const [actionError, setActionError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TeamHubLocalTtsModel | null>(
    null,
  );
  const [licenseTarget, setLicenseTarget] =
    useState<TeamHubLocalTtsModel | null>(null);
  const [pendingAction, setPendingAction] = useState<{
    action: string;
    modelId: string;
  } | null>(null);
  const [acceptedAction, setAcceptedAction] =
    useState<AcceptedTtsAction | null>(null);

  const ttsQuery = useQuery({
    ...localTtsQueryOptions(client, tenantId, computerId ?? ""),
    enabled: Boolean(computerId),
    refetchInterval: (query) => {
      if (unreportedTtsAction(acceptedAction, query.state.data)) {
        return ACTIVE_DOWNLOAD_POLL_MS;
      }
      const models = query.state.data?.models;
      if (
        models?.some(
          (model) => model.state === "downloading" || model.state === "loading",
        )
      ) {
        return ACTIVE_DOWNLOAD_POLL_MS;
      }
      return false;
    },
  });

  const view = ttsQuery.data;
  const unreportedAction = unreportedTtsAction(acceptedAction, view);

  useEffect(() => {
    if (!acceptedAction) return;
    const timer = window.setTimeout(() => {
      setAcceptedAction(null);
      if (!acceptedAction.unconfirmed || !computerId) return;
      const latest = queryClient.getQueryData<TeamHubLocalTtsView>(
        localTtsQueryKey(tenantId, computerId),
      );
      if (unreportedTtsAction(acceptedAction, latest)) {
        setActionError(ttsActionErrorCopy("LOCAL_TTS_ACTION_UNCONFIRMED", t));
      }
    }, UNREPORTED_ACTION_LIMIT_MS);
    return () => window.clearTimeout(timer);
  }, [acceptedAction, computerId, queryClient, t, tenantId]);

  const models = useMemo(
    () =>
      [...(view?.models ?? [])].sort(
        (left, right) =>
          Number(right.id === "moss-tts-nano-100m") -
          Number(left.id === "moss-tts-nano-100m"),
      ),
    [view?.models],
  );
  const selectedModel = useMemo(
    () => resolveSelectedTtsModel(view?.models ?? [], settings.tts_model_id),
    [view?.models, settings.tts_model_id],
  );

  const canRefresh = Boolean(
    computerId && !computerOffline && view?.viewer_is_owner,
  );
  const canAct = Boolean(canRefresh && view?.available);

  const refreshMutation = useMutation({
    mutationFn: async () => {
      if (!computerId) throw new Error("No computer selected");
      return refreshLocalComputerTts(client, tenantId, computerId);
    },
    onError: (error) => {
      const code = error instanceof TeamHubError ? error.code : undefined;
      setActionError(ttsActionErrorCopy(code, t));
    },
    onMutate: () => setActionError(null),
    onSettled: () => {
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, computerId),
        });
      }
    },
  });

  const actionMutation = useMutation<
    unknown,
    Error,
    TeamHubLocalTtsActionRequest,
    { requestedFrom: RequestedTtsSnapshot }
  >({
    mutationFn: async (body: TeamHubLocalTtsActionRequest) => {
      if (!computerId) throw new Error("No computer selected");
      return actOnLocalComputerTts(client, tenantId, computerId, body);
    },
    mutationKey: localTtsActionMutationKey(tenantId, computerId ?? ""),
    onError: (error, body, context) => {
      const code = error instanceof TeamHubError ? error.code : undefined;
      if (
        code === "LOCAL_TTS_ACTION_UNCONFIRMED" &&
        body.model_id &&
        context &&
        (body.action === "download" || body.action === "load")
      ) {
        setAcceptedAction({
          action: body.action,
          modelId: body.model_id,
          requestedFrom: context.requestedFrom,
          unconfirmed: true,
        });
        return;
      }
      setActionError(ttsActionErrorCopy(code, t));
    },
    onMutate: (body) => {
      setActionError(null);
      if (body.model_id) {
        setPendingAction({ action: body.action, modelId: body.model_id });
      }
      return { requestedFrom: requestedTtsSnapshot(view, body.model_id) };
    },
    onSuccess: (_accepted, body, context) => {
      if (body.model_id) {
        setAcceptedAction({
          action: body.action,
          modelId: body.model_id,
          requestedFrom: context.requestedFrom,
        });
      }
    },
    onSettled: () => {
      setPendingAction(null);
      if (computerId) {
        void queryClient.invalidateQueries({
          queryKey: localTtsQueryKey(tenantId, computerId),
        });
      }
    },
  });

  const effectivePendingAction =
    pendingAction ??
    (unreportedAction
      ? { action: unreportedAction.action, modelId: unreportedAction.modelId }
      : null);

  function startDownload(model: TeamHubLocalTtsModel) {
    actionMutation.mutate({
      action: "download",
      include_gpu_engine: model.gpu_supported && settings.use_gpu,
      model_id: model.id,
    });
  }

  function handleDownload(model: TeamHubLocalTtsModel) {
    if (requiresTtsLicenseDisclosure(model)) {
      setLicenseTarget(model);
      return;
    }
    startDownload(model);
  }

  function handleCancel(model: TeamHubLocalTtsModel) {
    actionMutation.mutate({
      action: "cancel",
      model_id: model.id,
    });
  }

  function handleConfirmDelete() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    actionMutation.mutate({
      action: "remove",
      model_id: target.id,
    });
  }

  function handleSelectModel(nextModelId: string) {
    onBeforeSelect?.();
    const model = models.find((item) => item.id === nextModelId);
    const nextVoice = model?.default_voice ?? model?.voices?.[0]?.id ?? null;
    onUpdateSettings(
      {
        tts_engine: "local",
        tts_model_id: nextModelId,
        tts_voice: nextVoice,
      },
      { forwardTtsConfigure: true },
    );
  }

  return {
    actionError,
    canAct,
    canRefresh,
    deleteTarget,
    handleCancel,
    handleConfirmDelete,
    handleDownload,
    handleSelectModel,
    licenseTarget,
    models,
    pendingAction: effectivePendingAction,
    refreshMutation,
    selectedModel,
    setActionError,
    setDeleteTarget,
    setLicenseTarget,
    startDownload,
    ttsQuery,
    view,
  };
}

/**
 * The Speaking block of Settings → Voice in Local: the local TTS models and
 * System speech as one list, then the voice with an inline preview.
 */
export function VoiceTtsSection({
  computerId,
  computerName,
  computerOffline,
  onUpdateSettings,
  savingSettings,
  settings,
  tenantId,
}: VoiceTtsSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();

  const engine: "local" | "system" =
    settings.tts_engine === "system" ? "system" : "local";
  const savedSpeed =
    settings.tts_speed ?? DEFAULT_VOICE_SETTINGS.tts_speed ?? 1;
  const savedVolume =
    settings.tts_volume ?? DEFAULT_VOICE_SETTINGS.tts_volume ?? 100;

  const [rawSystemVoices, setRawSystemVoices] = useState<
    SystemVoiceDescriptor[]
  >(() => readRawSystemVoices());
  const [playback, setPlayback] = useState<TtsPlaybackState>({
    status: "idle",
  });
  const [previewError, setPreviewError] = useState<string | null>(null);

  const playerRef = useRef<VoiceTtsPlayer | null>(null);

  useEffect(() => {
    const player = createVoiceTtsPlayer();
    playerRef.current = player;
    return () => player.stop();
  }, []);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      !("speechSynthesis" in window) ||
      !window.speechSynthesis
    ) {
      return;
    }
    const synth = window.speechSynthesis;
    const handleVoicesChanged = () => setRawSystemVoices(readRawSystemVoices());
    synth.addEventListener?.("voiceschanged", handleVoicesChanged);
    return () => {
      synth.removeEventListener?.("voiceschanged", handleVoicesChanged);
    };
  }, []);

  function stopPreview() {
    playerRef.current?.stop();
    setPlayback({ status: "idle" });
    setPreviewError(null);
  }

  const library = useLocalTtsLibrary({
    computerId,
    computerOffline,
    onBeforeSelect: stopPreview,
    onUpdateSettings,
    settings,
    tenantId,
  });

  function handleSwitchToSystem() {
    stopPreview();
    onUpdateSettings({ tts_engine: "system", tts_voice: null });
  }

  const localVoices = useMemo(
    () => library.selectedModel?.voices ?? [],
    [library.selectedModel?.voices],
  );
  const activeLocalVoiceId = useMemo(() => {
    if (
      settings.tts_voice &&
      localVoices.some((voice) => voice.id === settings.tts_voice)
    ) {
      return settings.tts_voice;
    }
    return (
      library.selectedModel?.default_voice ??
      localVoices[0]?.id ??
      MODEL_DEFAULT_VOICE
    );
  }, [localVoices, library.selectedModel?.default_voice, settings.tts_voice]);

  const activeLocalVoice = useMemo(
    () => localVoices.find((voice) => voice.id === activeLocalVoiceId),
    [activeLocalVoiceId, localVoices],
  );

  const groupedSystemVoices = useMemo(
    () =>
      groupSystemVoices(rawSystemVoices, {
        preferredLanguages: preferredSystemVoiceLanguages(),
        selectedVoiceId: settings.tts_voice,
      }),
    [rawSystemVoices, settings.tts_voice],
  );
  const allSystemVoices = useMemo(
    () => [...groupedSystemVoices.preferred, ...groupedSystemVoices.other],
    [groupedSystemVoices],
  );

  const activeSystemVoiceId = useMemo(() => {
    if (
      settings.tts_voice &&
      allSystemVoices.some((voice) => voice.value === settings.tts_voice)
    ) {
      return settings.tts_voice;
    }
    return SYSTEM_DEFAULT_VOICE;
  }, [allSystemVoices, settings.tts_voice]);

  const showCloneReminder =
    engine === "local" && isCloningVoice(activeLocalVoice);

  const localModelReady = Boolean(
    computerId &&
    !computerOffline &&
    library.view?.available &&
    library.selectedModel &&
    (library.selectedModel.state === "idle" ||
      library.selectedModel.state === "loaded"),
  );

  // Silently pre-warm the active idle local TTS model while the user visits
  // Voice Settings or switches models so Read Aloud and Live start hot.
  const prewarmedModelRef = useRef<string | null>(null);
  const selectedModelId = library.selectedModel?.id;
  const selectedModelState = library.selectedModel?.state;
  const selectedModelHasError = Boolean(library.selectedModel?.error);
  useEffect(() => {
    if (
      engine !== "local" ||
      !library.canAct ||
      !computerId ||
      !selectedModelId ||
      selectedModelState !== "idle" ||
      selectedModelHasError
    ) {
      return;
    }
    const key = `${computerId}:${selectedModelId}`;
    if (prewarmedModelRef.current === key) return;
    prewarmedModelRef.current = key;
    const keepLoadedSeconds =
      settings.tts_coexist_policy === "keep_both" ? 900 : 600;
    void actOnLocalComputerTts(client, tenantId, computerId, {
      action: "load",
      keep_loaded_seconds: keepLoadedSeconds,
      model_id: selectedModelId,
      use_gpu: settings.use_gpu,
    }).catch(() => undefined);
  }, [
    client,
    computerId,
    engine,
    library.canAct,
    selectedModelHasError,
    selectedModelId,
    selectedModelState,
    settings.tts_coexist_policy,
    settings.use_gpu,
    tenantId,
  ]);

  const staticPreviewUrl =
    engine === "local"
      ? staticTtsPreviewUrl(library.selectedModel?.id, activeLocalVoiceId)
      : undefined;

  const canPreview =
    engine === "system" ||
    Boolean(staticPreviewUrl) ||
    (engine === "local" && localModelReady);

  const previewDisabledTitle =
    engine === "local" && !canPreview
      ? computerOffline || !computerId
        ? t(m.ttsPreviewNeedsOnlineComputer)
        : t(m.ttsPreviewNeedsDownload)
      : undefined;

  async function handleTogglePreview() {
    const player = playerRef.current;
    if (!player) return;
    if (playback.status !== "idle") {
      player.stop();
      setPlayback({ status: "idle" });
      return;
    }
    setPreviewError(null);
    const voiceParam =
      engine === "local"
        ? activeLocalVoiceId !== MODEL_DEFAULT_VOICE &&
          isValidLocalTtsVoiceId(activeLocalVoiceId)
          ? activeLocalVoiceId
          : undefined
        : activeSystemVoiceId === SYSTEM_DEFAULT_VOICE
          ? undefined
          : activeSystemVoiceId;

    try {
      await player.play({
        client,
        computerId,
        engine,
        modelId: library.selectedModel?.id,
        onProgress: setPlayback,
        sampleRate: library.selectedModel?.sample_rate,
        speed: savedSpeed,
        ...(staticPreviewUrl ? { staticPreviewUrl } : {}),
        tenantId,
        text: t(m.ttsPreviewSample),
        voice: voiceParam,
        volume: savedVolume,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      if (
        error instanceof Error &&
        error.message === "SYSTEM_SPEECH_UNSUPPORTED"
      ) {
        setPreviewError(t(m.ttsPreviewSystemUnsupported));
        return;
      }
      if (error instanceof TeamHubError) {
        setPreviewError(ttsActionErrorCopy(error.code, t));
        return;
      }
      setPreviewError(t(m.ttsPreviewFailed));
    }
  }

  const ttsRuntime = library.view?.runtime;
  const ttsRuntimeFailed = Boolean(
    engine === "local" &&
    library.view?.available &&
    ttsRuntime?.state === "error" &&
    (!ttsRuntime.active_model ||
      ttsRuntime.active_model === library.selectedModel?.id),
  );
  const ttsFallbackNotice =
    engine === "local" &&
    ttsRuntime?.fallback_reason &&
    library.selectedModel &&
    library.selectedModel.id === ttsRuntime.active_model
      ? ttsFallbackReasonCopy(ttsRuntime.fallback_reason, t)
      : undefined;

  return (
    <SettingsSection title={t(m.speakingHeading)}>
      <div data-voice-tts-section>
        {library.actionError ? (
          <div className="mb-2.5">
            <FormFeedback tone="danger">{library.actionError}</FormFeedback>
          </div>
        ) : ttsRuntimeFailed && !library.selectedModel?.error ? (
          // A model carrying its own error already shows it on its row.
          <div className="mb-2.5">
            <FormFeedback tone="danger">
              {ttsRuntime?.fallback_detail || t(m.statusLoadFailed)}
            </FormFeedback>
          </div>
        ) : ttsFallbackNotice ? (
          <p
            className="mb-2.5 px-1 text-xs text-muted-foreground"
            role="status"
          >
            {ttsFallbackNotice}
          </p>
        ) : null}
        <VoiceTtsModelRow
          canAct={library.canAct}
          canRefresh={library.canRefresh}
          computerId={computerId}
          computerName={computerName}
          computerOffline={computerOffline}
          engine={engine}
          isError={library.ttsQuery.isError}
          isLoading={library.ttsQuery.isLoading}
          localSpeech
          models={library.models}
          onCancel={library.handleCancel}
          onDownload={library.handleDownload}
          onRefresh={() => library.refreshMutation.mutate()}
          onRemoveRequest={library.setDeleteTarget}
          onRetryQuery={() => void library.ttsQuery.refetch()}
          onSelectModel={library.handleSelectModel}
          onSwitchToSystem={handleSwitchToSystem}
          pendingAction={library.pendingAction}
          refreshing={library.refreshMutation.isPending}
          savingSettings={savingSettings}
          selectedModel={library.selectedModel}
          tenantId={tenantId}
          view={library.view}
        />
      </div>

      <SettingsCard>
        {/* Row 2: Voice selector + inline Preview button */}
        <div className="space-y-3 px-4 py-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.ttsVoiceLabel)}
              </p>
              {playback.status !== "idle" ? (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {playback.status === "synthesizing"
                    ? t(m.ttsPreviewLoading)
                    : playback.device
                      ? t(m.ttsPreviewPlayingDevice, {
                          device: playback.device.toUpperCase(),
                        })
                      : t(m.ttsPreviewPlaying)}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <div className="min-w-0 flex-1 sm:w-52 sm:flex-none">
                {engine === "local" ? (
                  <Select
                    aria-label={t(m.ttsVoiceLabel)}
                    className="w-full"
                    disabled={savingSettings || localVoices.length === 0}
                    onValueChange={(nextVoice) =>
                      onUpdateSettings(
                        {
                          tts_voice:
                            nextVoice === MODEL_DEFAULT_VOICE
                              ? null
                              : nextVoice,
                        },
                        { forwardTtsConfigure: true },
                      )
                    }
                    placeholder={t(m.ttsVoiceUnavailable)}
                    value={activeLocalVoiceId}
                  >
                    {localVoices.length === 0 ? (
                      <SelectItem value={MODEL_DEFAULT_VOICE}>
                        {t(m.ttsVoiceModelDefault)}
                      </SelectItem>
                    ) : (
                      localVoices.map((voice) => (
                        <SelectItem key={voice.id} value={voice.id}>
                          {formatTtsVoiceLabel(voice)}
                        </SelectItem>
                      ))
                    )}
                  </Select>
                ) : (
                  <Select
                    aria-label={t(m.ttsVoiceLabel)}
                    className="w-full"
                    disabled={savingSettings}
                    onValueChange={(nextVoice) =>
                      onUpdateSettings({
                        tts_voice:
                          nextVoice === SYSTEM_DEFAULT_VOICE ? null : nextVoice,
                      })
                    }
                    value={activeSystemVoiceId}
                  >
                    <SelectItem value={SYSTEM_DEFAULT_VOICE}>
                      {t(m.ttsVoiceSystemDefault)}
                    </SelectItem>
                    {groupedSystemVoices.preferred.map((voice) => (
                      <SelectItem key={voice.value} value={voice.value}>
                        {voice.label}
                      </SelectItem>
                    ))}
                    {groupedSystemVoices.other.length > 0 ? (
                      <SelectItem disabled value={SYSTEM_OTHER_DIVIDER}>
                        {`— ${t(m.ttsVoiceOtherLanguages)} —`}
                      </SelectItem>
                    ) : null}
                    {groupedSystemVoices.other.map((voice) => (
                      <SelectItem key={voice.value} value={voice.value}>
                        {voice.label}
                      </SelectItem>
                    ))}
                  </Select>
                )}
              </div>
              <Button
                disabled={!canPreview && playback.status === "idle"}
                onClick={() => void handleTogglePreview()}
                size="compact"
                title={previewDisabledTitle}
                tone={playback.status === "idle" ? "secondary" : "primary"}
              >
                <Icon
                  icon={playback.status === "idle" ? PlayIcon : StopIcon}
                  size={13}
                />
                <span>
                  {playback.status === "idle"
                    ? t(m.ttsPreviewAction)
                    : t(m.ttsPreviewStop)}
                </span>
              </Button>
            </div>
          </div>

          {previewError ? (
            <FormFeedback tone="danger">{previewError}</FormFeedback>
          ) : null}

          {showCloneReminder ? (
            <div
              className="flex items-start gap-2.5 rounded-xl border border-app-warning/40 bg-app-warning/10 px-3.5 py-2.5 text-xs text-foreground"
              role="note"
            >
              <Icon
                className="mt-0.5 shrink-0 text-app-warning"
                icon={Shield01Icon}
                size={15}
              />
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium">{t(m.ttsCloneComplianceTitle)}</p>
                <p className="leading-relaxed text-muted-foreground">
                  {t(m.ttsCloneComplianceBody)}
                </p>
              </div>
            </div>
          ) : null}
        </div>
      </SettingsCard>

      <TtsModelDialogs
        deleteTarget={library.deleteTarget}
        licenseTarget={library.licenseTarget}
        models={library.models}
        onCloseDelete={() => library.setDeleteTarget(null)}
        onCloseLicense={() => library.setLicenseTarget(null)}
        onConfirmDelete={library.handleConfirmDelete}
        onConfirmLicense={() => {
          if (!library.licenseTarget) return;
          const target = library.licenseTarget;
          library.setLicenseTarget(null);
          library.startDownload(target);
        }}
      />
    </SettingsSection>
  );
}
