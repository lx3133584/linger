import { Download01Icon, LinkSquare02Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import {
  ModelChoiceRow,
  ModelDownloadProgress,
  voiceModelCapabilityLabels,
  voiceModelSummary,
} from "./voice-model-choice";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  formatLicenseDisplayName,
  formatSpeechDownloadPercent,
  formatSpeechDownloadStats,
  formatSpeechSize,
} from "./voice-speech-copy";
import {
  ttsFallbackReasonCopy,
  ttsModelDisplayName,
  ttsUnavailableMessage,
} from "./voice-tts-copy";

export interface VoiceTtsModelRowProps {
  canAct: boolean;
  canRefresh: boolean;
  computerId?: string;
  computerName?: string;
  computerOffline: boolean;
  engine: "local" | "system";
  isError: boolean;
  isLoading: boolean;
  localSpeech: boolean;
  models: readonly TeamHubLocalTtsModel[];
  onCancel: (model: TeamHubLocalTtsModel) => void;
  onDownload: (model: TeamHubLocalTtsModel) => void;
  onRefresh: () => void;
  onRemoveRequest: (model: TeamHubLocalTtsModel) => void;
  onRetryQuery: () => void;
  onSelectModel: (modelId: string) => void;
  onSwitchToSystem: () => void;
  pendingAction?: { action: string; modelId: string } | null;
  refreshing: boolean;
  savingSettings: boolean;
  selectedModel?: TeamHubLocalTtsModel;
  tenantId: string;
  view?: TeamHubLocalTtsView;
}

/**
 * The Text-to-speech choice: one radio row per local model, named by its
 * capability, followed by the System speech fallback.
 */
export function VoiceTtsModelRow({
  canAct,
  canRefresh,
  computerId,
  computerName,
  computerOffline,
  engine,
  isError,
  isLoading,
  localSpeech,
  models,
  onCancel,
  onDownload,
  onRefresh,
  onRemoveRequest,
  onRetryQuery,
  onSelectModel,
  onSwitchToSystem,
  pendingAction,
  refreshing,
  savingSettings,
  selectedModel,
  tenantId,
  view,
}: VoiceTtsModelRowProps) {
  const t = useT();
  const resolvedName =
    computerName || view?.computer.display_name || t(m.tabLocal);

  let localContent: ReactNode;
  if (!localSpeech) {
    localContent = (
      <TtsUnavailableRow title={t(m.ttsUnavailableDeploymentTitle)}>
        {t(m.ttsUnavailableDeploymentBody)}
      </TtsUnavailableRow>
    );
  } else if (!computerId) {
    localContent = (
      <TtsUnavailableRow title={t(m.ttsUnavailableNoComputerTitle)}>
        <RichMessage
          message={m.ttsUnavailableNoComputerBody}
          tags={{
            link: (text: ReactNode) => (
              <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
            ),
          }}
        />
      </TtsUnavailableRow>
    );
  } else if (isLoading && !view) {
    localContent = (
      <div aria-busy="true" className="divide-y divide-border/50" role="status">
        <div className="flex items-center gap-3 px-4 py-3">
          <Skeleton className="size-4 rounded-full" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-3 w-28" />
          </div>
          <Skeleton className="h-7 w-16 rounded-full" />
        </div>
        <div className="flex items-center gap-3 px-4 py-3">
          <Skeleton className="size-4 rounded-full" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-4 w-44" />
            <Skeleton className="h-3 w-24" />
          </div>
          <Skeleton className="h-7 w-20 rounded-full" />
        </div>
      </div>
    );
  } else if (isError && !view) {
    localContent = (
      <TtsUnavailableRow
        extraAction={
          <Button onClick={onRetryQuery} size="compact" tone="secondary">
            {t(commonMessages.tryAgain)}
          </Button>
        }
        title={t(m.ttsUnavailableToolFailed)}
      >
        {t(m.ttsErrorServiceUnavailable)}
      </TtsUnavailableRow>
    );
  } else if (
    computerOffline &&
    (!view || !view.available || models.length === 0)
  ) {
    localContent = (
      <TtsUnavailableRow
        title={t(m.ttsUnavailableOfflineTitle, { name: resolvedName })}
      >
        <RichMessage
          message={m.ttsUnavailableOfflineBody}
          tags={{
            link: (text: ReactNode) => (
              <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
            ),
          }}
          values={{ name: resolvedName }}
        />
      </TtsUnavailableRow>
    );
  } else if (view && !view.available) {
    const code = view.reason?.code;
    const title =
      code === "TTS_UNSUPPORTED"
        ? t(m.ttsUnavailableUnsupportedTitle)
        : t(m.ttsModelLabel);
    localContent = (
      <TtsUnavailableRow
        extraAction={
          canRefresh ? (
            <Button
              loading={refreshing}
              onClick={onRefresh}
              size="compact"
              tone="secondary"
            >
              {t(m.actionRefresh)}
            </Button>
          ) : undefined
        }
        title={title}
      >
        <RichMessage
          message={ttsUnavailableMessage(code)}
          tags={{
            link: (text: ReactNode) => (
              <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
            ),
          }}
        />
      </TtsUnavailableRow>
    );
  } else {
    const runtime = view?.runtime;
    const labels = voiceModelCapabilityLabels(models, t);
    localContent = models.map((model) => {
      const isRuntimeFailed =
        runtime?.state === "error" &&
        (!runtime.active_model || runtime.active_model === model.id);
      return (
        <TtsModelListItem
          canAct={canAct && !computerOffline}
          isOwner={view?.viewer_is_owner !== false}
          isSelected={engine === "local" && selectedModel?.id === model.id}
          key={model.id}
          label={labels.get(model.id) ?? model.name}
          model={model}
          onCancel={() => onCancel(model)}
          onDownload={() => onDownload(model)}
          onRemoveRequest={() => onRemoveRequest(model)}
          onUse={() => onSelectModel(model.id)}
          pendingAction={
            pendingAction?.modelId === model.id
              ? pendingAction.action
              : undefined
          }
          runtimeFailed={isRuntimeFailed}
          savingSettings={savingSettings}
        />
      );
    });
  }

  const runtime = view?.runtime;
  const fallbackNotice =
    engine === "local" &&
    runtime?.fallback_reason &&
    selectedModel &&
    selectedModel.id === runtime.active_model
      ? ttsFallbackReasonCopy(runtime.fallback_reason, t)
      : undefined;

  return (
    <div className="space-y-2" data-tts-model-row>
      {view?.available && !view.viewer_is_owner ? (
        <p className="px-1 text-xs text-muted-foreground">
          {t(m.ttsUnavailableReadOnly)}
        </p>
      ) : null}
      <div
        aria-label={t(m.ttsModelLabel)}
        className="divide-y divide-border/50 overflow-hidden rounded-2xl bg-card shadow-sm"
        role="radiogroup"
      >
        {localContent}
        <SystemSpeechRow
          active={engine === "system"}
          onUse={onSwitchToSystem}
          savingSettings={savingSettings}
        />
      </div>

      {fallbackNotice ? (
        <p className="px-1 text-xs text-muted-foreground" role="status">
          {fallbackNotice}
        </p>
      ) : null}
    </div>
  );
}

function TtsModelListItem({
  canAct,
  isOwner,
  isSelected,
  label,
  model,
  onCancel,
  onDownload,
  onRemoveRequest,
  onUse,
  pendingAction,
  runtimeFailed = false,
  savingSettings,
}: {
  canAct: boolean;
  isOwner: boolean;
  isSelected: boolean;
  label: string;
  model: TeamHubLocalTtsModel;
  onCancel: () => void;
  onDownload: () => void;
  onRemoveRequest: () => void;
  onUse: () => void;
  pendingAction?: string;
  runtimeFailed?: boolean;
  savingSettings: boolean;
}) {
  const t = useT();
  const isDownloading =
    model.state === "downloading" || pendingAction === "download";
  const isFailed = model.state === "failed" && pendingAction !== "download";
  const isAbsent = model.state === "absent" && pendingAction !== "download";
  const isLoadFailed =
    !isDownloading &&
    !isAbsent &&
    !isFailed &&
    (runtimeFailed || Boolean(model.error?.message));
  const isLoading =
    (model.state === "loading" || pendingAction === "load") && !isLoadFailed;
  const isDownloaded =
    (model.state === "idle" || model.state === "loaded") && !isLoadFailed;
  const isInUse = !isLoadFailed && isSelected && (isDownloaded || isLoading);
  const hasError = isFailed || isLoadFailed;
  const errorMessage =
    model.error?.message ?? (runtimeFailed ? t(m.runtimeError) : undefined);

  const busyDetail =
    pendingAction === "cancel"
      ? t(m.endingCancel)
      : pendingAction === "remove"
        ? t(m.endingRemove)
        : isDownloading
          ? model.download
            ? formatSpeechDownloadStats(model.download, t)
            : t(m.statusDownloading)
          : isLoading
            ? t(m.statusLoading)
            : undefined;
  const failedDetail = isLoadFailed
    ? t(m.statusLoadFailed)
    : isFailed
      ? t(m.statusFailed)
      : undefined;

  return (
    <ModelChoiceRow
      action={
        isAbsent ? (
          <Button
            aria-label={`${t(m.ttsModelActionDownload)} ${label}`}
            disabled={!canAct || pendingAction !== undefined}
            onClick={onDownload}
            size="compact"
            tone="subtle"
          >
            <Icon icon={Download01Icon} size={13} />
            <span>{t(m.ttsModelActionDownload)}</span>
          </Button>
        ) : isDownloading ? (
          <Button
            aria-label={`${t(m.ttsModelActionCancel)} ${label}`}
            disabled={!canAct || pendingAction === "cancel"}
            loading={pendingAction === "cancel"}
            onClick={onCancel}
            size="compact"
            tone="secondary"
          >
            {t(m.ttsModelActionCancel)}
          </Button>
        ) : isFailed ? (
          <Button
            aria-label={`${t(m.ttsModelActionRetry)} ${label}`}
            disabled={!canAct || pendingAction !== undefined}
            onClick={onDownload}
            size="compact"
            tone="secondary"
          >
            {t(m.ttsModelActionRetry)}
          </Button>
        ) : undefined
      }
      alert={hasError ? errorMessage : undefined}
      attributes={{ "data-tts-model": model.id }}
      checked={isInUse}
      danger={hasError}
      detail={busyDetail ?? failedDetail ?? voiceModelSummary(model, t)}
      detailTone={busyDetail ? "busy" : failedDetail ? "danger" : "muted"}
      label={label}
      modelName={
        isDownloaded || isLoading || isLoadFailed
          ? ttsModelDisplayName(model)
          : undefined
      }
      onSelect={onUse}
      progress={
        isDownloading ? (
          <ModelDownloadProgress
            label={t(m.downloadProgressLabel, { name: label })}
            percent={formatSpeechDownloadPercent(model.download)}
          />
        ) : undefined
      }
      remove={
        isOwner && canAct && (isDownloaded || isLoadFailed) ? (
          <Button
            aria-label={`${t(m.actionRemoveFromComputer)} ${label}`}
            data-voice-risk="never"
            disabled={pendingAction !== undefined}
            loading={pendingAction === "remove"}
            onClick={onRemoveRequest}
            size="compact"
            tone="danger"
          >
            {t(m.actionRemoveFromComputer)}
          </Button>
        ) : undefined
      }
      selectable={
        isDownloaded && !savingSettings && pendingAction === undefined
      }
    />
  );
}

function SystemSpeechRow({
  active,
  onUse,
  savingSettings,
}: {
  active: boolean;
  onUse: () => void;
  savingSettings: boolean;
}) {
  const t = useT();
  return (
    <ModelChoiceRow
      attributes={{ "data-tts-model": "system-speech" }}
      checked={active}
      detail={t(m.ttsEngineSystemBuiltIn)}
      label={t(m.ttsEngineSystem)}
      onSelect={onUse}
      selectable={!savingSettings}
    />
  );
}

function TtsUnavailableRow({
  children,
  extraAction,
  title,
}: {
  children: ReactNode;
  extraAction?: ReactNode;
  title: string;
}) {
  return (
    <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {children}
        </p>
      </div>
      {extraAction ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {extraAction}
        </div>
      ) : null}
    </div>
  );
}

function ComputersLink({
  children,
  tenantId,
}: {
  children: ReactNode;
  tenantId: string;
}) {
  return (
    <Link
      className="font-medium text-foreground underline underline-offset-2 hover:text-app-info focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      to={`/t/${encodeURIComponent(tenantId)}/settings/computers`}
    >
      {children}
    </Link>
  );
}

export function TtsModelDialogs({
  deleteTarget,
  licenseTarget,
  models,
  onCloseDelete,
  onCloseLicense,
  onConfirmDelete,
  onConfirmLicense,
}: {
  deleteTarget: TeamHubLocalTtsModel | null;
  licenseTarget: TeamHubLocalTtsModel | null;
  models: readonly TeamHubLocalTtsModel[];
  onCloseDelete: () => void;
  onCloseLicense: () => void;
  onConfirmDelete: () => void;
  onConfirmLicense: () => void;
}) {
  const t = useT();
  return (
    <>
      {licenseTarget ? (
        <ModalDialog
          closeOnBackdrop
          footer={
            <div className="flex justify-end gap-2">
              <Button onClick={onCloseLicense} size="compact" tone="secondary">
                {t(commonMessages.cancel)}
              </Button>
              <Button onClick={onConfirmLicense} size="compact" tone="primary">
                {t(m.licenseDialogConfirm)}
              </Button>
            </div>
          }
          onClose={onCloseLicense}
          size="sm"
          title={t(m.licenseDialogTitle)}
        >
          <div className="space-y-3 px-5 py-4 text-sm text-muted-foreground">
            <p>
              {t(m.licenseDialogBody, {
                license: formatLicenseDisplayName(licenseTarget.license),
                // The license names a specific model, so the dialog does too.
                name: ttsModelDisplayName(licenseTarget),
              })}
            </p>
            {licenseTarget.commercial_notice ? (
              <p className="rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs leading-relaxed text-foreground">
                {licenseTarget.commercial_notice}
              </p>
            ) : null}
            {licenseTarget.license_url ? (
              <a
                className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground underline underline-offset-2 hover:text-app-info focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                href={licenseTarget.license_url}
                rel="noopener noreferrer"
                target="_blank"
              >
                <span>
                  {t(m.licenseDialogViewLink, {
                    license: formatLicenseDisplayName(licenseTarget.license),
                  })}
                </span>
                <Icon icon={LinkSquare02Icon} size={12} />
              </a>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}

      {deleteTarget ? (
        <ModalDialog
          closeOnBackdrop
          footer={
            <div className="flex justify-end gap-2">
              <Button onClick={onCloseDelete} size="compact" tone="secondary">
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                onClick={onConfirmDelete}
                size="compact"
                tone="danger"
              >
                {t(m.deleteDialogConfirm)}
              </Button>
            </div>
          }
          onClose={onCloseDelete}
          size="sm"
          title={t(m.ttsModelDeleteTitle)}
        >
          <p className="px-5 py-4 text-sm text-muted-foreground">
            {t(m.ttsModelDeleteBody, {
              name:
                voiceModelCapabilityLabels(models, t).get(deleteTarget.id) ??
                deleteTarget.name,
              size: formatSpeechSize(deleteTarget.disk_size_bytes, t),
            })}
          </p>
        </ModalDialog>
      ) : null}
    </>
  );
}
