import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { type ReactNode, useId, useState } from "react";

import { AutoHeight } from "@/components/ui/auto-height";
import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import { formatSpeechSize } from "./voice-speech-copy";

/** Small enough to call a model Tiny when it reports no quality tier. */
const TINY_MODEL_BYTES = 300 * 1024 * 1024;
/** Language count from which a model reads as Multilingual. */
const MULTILINGUAL_LANGUAGE_COUNT = 10;

interface VoiceModelTraits {
  readonly disk_size_bytes: number;
  readonly id: string;
  readonly language_count: number;
  readonly quality_rating?: string;
}

type CapabilityMessage =
  | typeof m.capabilityFast
  | typeof m.capabilityMultilingual
  | typeof m.capabilityStandard
  | typeof m.capabilityTiny;

function baseCapability(model: VoiceModelTraits): CapabilityMessage {
  if (model.quality_rating === "fast-cjk") return m.capabilityFast;
  if (model.quality_rating === "high-multilingual")
    return m.capabilityMultilingual;
  if (model.language_count >= MULTILINGUAL_LANGUAGE_COUNT)
    return m.capabilityMultilingual;
  if (model.disk_size_bytes > 0 && model.disk_size_bytes < TINY_MODEL_BYTES)
    return m.capabilityTiny;
  return m.capabilityStandard;
}

/**
 * What the Human chooses each local voice model by: one trait from the
 * Computer's structured fields, never the model's name. Models sharing a
 * trait are told apart by size, the larger reading as higher quality.
 */
export function voiceModelCapabilityLabels(
  models: readonly VoiceModelTraits[],
  t: Translate,
): ReadonlyMap<string, string> {
  const groups = new Map<CapabilityMessage, VoiceModelTraits[]>();
  for (const model of models) {
    const base = baseCapability(model);
    groups.set(base, [...(groups.get(base) ?? []), model]);
  }
  const labels = new Map<string, string>();
  for (const [base, group] of groups) {
    const label = t(base);
    const bySize = [...group].sort(
      (a, b) => a.disk_size_bytes - b.disk_size_bytes,
    );
    bySize.forEach((model, index) => {
      labels.set(
        model.id,
        index === 0
          ? label
          : t(
              index === bySize.length - 1
                ? m.capabilityBestQuality
                : m.capabilityHigherQuality,
              { label },
            ),
      );
    });
  }
  return labels;
}

/** The one line under a model's trait: how many languages, and its size. */
export function voiceModelSummary(model: VoiceModelTraits, t: Translate) {
  return t(m.modelSummary, {
    count: model.language_count,
    size: formatSpeechSize(model.disk_size_bytes, t),
  });
}

/**
 * One option in a Settings › Voice model list. The row itself is the radio
 * that picks the model; Download, Cancel or Retry sit at its end, and the
 * chevron reveals the model's name and its removal.
 */
export function ModelChoiceRow({
  action,
  alert,
  attributes,
  checked,
  danger = false,
  detail,
  detailTone = "muted",
  label,
  modelName,
  onSelect,
  progress,
  remove,
  selectable,
}: {
  readonly action?: ReactNode;
  readonly alert?: string;
  readonly attributes: Readonly<Record<`data-${string}`, string>>;
  readonly checked: boolean;
  readonly danger?: boolean;
  readonly detail: ReactNode;
  readonly detailTone?: "busy" | "danger" | "muted";
  readonly label: string;
  /** Shown with `remove` when the row is expanded; no name, no chevron. */
  readonly modelName?: string;
  readonly onSelect: () => void;
  readonly progress?: ReactNode;
  readonly remove?: ReactNode;
  readonly selectable: boolean;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  return (
    <article
      {...attributes}
      className={cn(
        "transition-colors duration-150 motion-reduce:transition-none",
        danger
          ? "bg-[var(--app-status-danger-surface)]/30"
          : "bg-card hover:bg-muted/30",
      )}
    >
      <div className="flex items-center gap-3 px-4 py-3">
        <button
          aria-checked={checked}
          aria-describedby={detailId}
          aria-label={label}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
          disabled={!checked && !selectable}
          onClick={() => {
            if (!checked) onSelect();
          }}
          role="radio"
          type="button"
        >
          <span
            aria-hidden="true"
            className={cn(
              "size-4 shrink-0 rounded-full transition-[border-width,border-color] duration-150 motion-reduce:transition-none",
              checked
                ? "border-[5px] border-primary"
                : "border-[1.5px] border-border",
            )}
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-foreground">
              {label}
            </span>
            <span
              className={cn(
                "mt-0.5 block text-xs leading-snug tabular-nums",
                detailTone === "danger"
                  ? "text-app-danger"
                  : "text-muted-foreground",
                detailTone === "busy" && "town-shimmer-text",
              )}
              id={detailId}
            >
              {detail}
            </span>
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {checked ? (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-app-success">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-app-success"
              />
              {t(m.statusInUse)}
            </span>
          ) : null}
          {action}
          {modelName ? (
            <button
              aria-expanded={expanded}
              aria-label={t(m.modelDetailsToggle, { name: label })}
              className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setExpanded((value) => !value)}
              type="button"
            >
              <Icon
                className={cn(
                  "transition-transform duration-150 motion-reduce:transition-none",
                  expanded ? "rotate-0" : "-rotate-90",
                )}
                icon={ArrowDown01Icon}
                size={14}
              />
            </button>
          ) : null}
        </div>
      </div>

      {progress ? <div className="px-4 pb-3 pl-11">{progress}</div> : null}

      {alert ? (
        <p className="px-4 pb-3 pl-11 text-xs text-app-danger" role="alert">
          {alert}
        </p>
      ) : null}

      {modelName ? (
        <AutoHeight open={expanded}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border/40 bg-muted/20 py-2.5 pl-11 pr-4 text-xs">
            <span className="text-muted-foreground">{t(m.modelNameLabel)}</span>
            <span className="min-w-0 flex-1 truncate text-foreground">
              {modelName}
            </span>
            {remove}
          </div>
        </AutoHeight>
      ) : null}
    </article>
  );
}

/** The bar under a downloading model's row. */
export function ModelDownloadProgress({
  announcement,
  label,
  percent,
  verifying = false,
}: {
  readonly announcement?: string;
  readonly label: string;
  readonly percent: number;
  readonly verifying?: boolean;
}) {
  return (
    <>
      <div
        aria-label={label}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
      >
        <div
          className={cn(
            "h-full rounded-full bg-app-info transition-[width] duration-200 motion-reduce:transition-none",
            verifying && "animate-pulse motion-reduce:animate-none",
          )}
          data-download-step={verifying ? "verify" : "download"}
          style={{ width: `${Math.max(4, percent)}%` }}
        />
      </div>
      {announcement !== undefined ? (
        <span aria-live="polite" className="sr-only">
          {announcement}
        </span>
      ) : null}
    </>
  );
}
