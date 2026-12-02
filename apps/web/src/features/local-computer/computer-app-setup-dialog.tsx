import {
  InformationCircleIcon,
  Link01Icon,
  Loading03Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { AppBrandIcon } from "./computer-app-brand-icon";
import { Hint } from "./computer-hint";
import {
  appNames,
  appOrder,
  appStatus,
  appSupported,
} from "./computer-readiness";
import {
  actOnLocalComputerRuntimeSetup,
  getLocalComputerRuntimeSetup,
  isManagedSetupRuntime,
  type ManagedSetupRuntime,
  type RuntimeSetupActionOptions,
  type RuntimeSetupStatus,
} from "./computer-runtime-setup-api";
import { CopyValueButton } from "./computer-setup-instructions";
import { computersMessages } from "./computers.messages";
import { useDesktopComputer } from "./desktop-computer";
import { localComputersQueryKey } from "./local-computer-queries";
import {
  installCommand,
  signInCommand,
  updateCommand,
} from "./local-runtime-commands";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

const readyCloseDelayMs = 1_200;
const managedSetupPollMs = 2_000;

function formatDownloadBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

/**
 * Installs, updates, and signs in to one AI app on a Computer. Managed
 * runtimes run zero-terminal pinned-package installation/update and browser
 * OAuth directly on the online Computer through the same daemon engine as
 * Desktop Setup, with terminal commands available as a fallback when an older
 * Computer does not support it.
 */
export function AppSetupDialog({
  app: initialApp,
  choosable = false,
  computer,
  localModelsHref,
  onClose,
  tenantId,
}: {
  app: TeamHubLocalRuntimeType;
  /** Lets the user pick which app to set up when none is installed yet. */
  choosable?: boolean;
  computer: LocalComputer;
  localModelsHref?: string;
  onClose: () => void;
  tenantId?: string;
}) {
  const t = useT();
  const desktop = useDesktopComputer();
  const [app, setApp] = useState(initialApp);
  const [waiting, setWaiting] = useState(false);
  const [managedStatus, setManagedStatus] = useState<RuntimeSetupStatus | null>(
    null,
  );
  const [managedUnsupported, setManagedUnsupported] = useState(false);
  const runtime = computer.runtimes.find((item) => item.type === app);
  const status = appStatus(computer, app);
  const readyUpdateAvailable =
    status === "ready" && Boolean(runtime?.available_version);
  const [updatingReady, setUpdatingReady] = useState(readyUpdateAvailable);
  const outdated = status === "incompatible" || updatingReady;
  // An incompatible app or optional ready update runs Step 1 before advancing.
  const installed =
    (status !== "not_installed" && !outdated) ||
    managedStatus?.phase === "installed" ||
    managedStatus?.phase === "awaiting_oauth" ||
    managedStatus?.phase === "completing" ||
    managedStatus?.phase === "ready";
  const ready = updatingReady
    ? managedStatus?.phase === "ready"
    : status === "ready" || managedStatus?.phase === "ready";
  const online = computer.status === "online";
  const name = appNames[app];
  // Only an app that becomes ready while the dialog is open closes it.
  const [readyWhenShown, setReadyWhenShown] = useState(
    status === "ready" && !readyUpdateAvailable,
  );
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!ready || readyWhenShown) return;
    const timer = window.setTimeout(
      () => onCloseRef.current(),
      readyCloseDelayMs,
    );
    return () => window.clearTimeout(timer);
  }, [ready, readyWhenShown]);

  const handleUnsupported = useCallback(() => {
    setManagedUnsupported(true);
  }, []);

  const useManagedSetup =
    isManagedSetupRuntime(app) &&
    Boolean(tenantId) &&
    online &&
    !managedUnsupported;
  const login = signInCommand(app, computer, desktop);
  const setup = outdated
    ? updateCommand(app, computer.platform)
    : installCommand(app, computer.platform);
  const current = ready ? null : installed ? "signIn" : "install";

  return (
    <ModalDialog
      footer={
        <>
          <span
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1.5 text-xs",
              ready ? "text-app-success" : "text-muted-foreground",
            )}
            role="status"
          >
            {!online ? (
              t(computersMessages.computerOffline, {
                computer: computer.display_name,
              })
            ) : ready ? (
              <>
                <Icon icon={Tick02Icon} size={14} />
                {t(computersMessages.appReady, { app: name })}
              </>
            ) : useManagedSetup && managedStatus?.phase === "installing" ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(
                    outdated
                      ? computersMessages.autoUpdating
                      : computersMessages.autoInstalling,
                    {
                      app: name,
                      computer: computer.display_name,
                    },
                  )}
                </span>
              </>
            ) : useManagedSetup && managedStatus?.phase === "awaiting_oauth" ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(computersMessages.waitingForOAuth)}
                </span>
              </>
            ) : useManagedSetup && managedStatus?.phase === "completing" ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(computersMessages.completingSetup, { app: name })}
                </span>
              </>
            ) : waiting ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(computersMessages.checkingApp, { app: name })}
                </span>
              </>
            ) : null}
          </span>
          <Button data-voice-close onClick={onClose}>
            {t(commonMessages.close)}
          </Button>
        </>
      }
      onClose={onClose}
      size="lg"
      title={
        <span className="flex flex-wrap items-center gap-2">
          <AppBrandIcon active={ready} app={app} size={16} />
          {t(
            outdated
              ? computersMessages.updateApp
              : installed
                ? computersMessages.signInToApp
                : computersMessages.setUpApp,
            { app: name },
          )}
          <Hint
            focusable
            className="text-muted-foreground/70"
            placement="bottom"
            text={t(computersMessages.setupAccountHint, {
              computer: computer.display_name,
            })}
          >
            <span className="inline-flex">
              <Icon icon={InformationCircleIcon} size={14} />
            </span>
          </Hint>
        </span>
      }
    >
      <div className="px-5 py-4">
        {choosable ? (
          <div className="mb-4 inline-flex flex-wrap rounded-full bg-muted p-0.5">
            {appOrder
              .filter((option) => appSupported(computer, option))
              .map((option) => (
                <button
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors duration-150",
                    option === app
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  key={option}
                  onClick={() => {
                    const nextRuntime = computer.runtimes.find(
                      (item) => item.type === option,
                    );
                    const nextReadyUpdate =
                      appStatus(computer, option) === "ready" &&
                      Boolean(nextRuntime?.available_version);
                    setApp(option);
                    setUpdatingReady(nextReadyUpdate);
                    setReadyWhenShown(
                      appStatus(computer, option) === "ready" &&
                        !nextReadyUpdate,
                    );
                    setWaiting(false);
                    setManagedStatus(null);
                    setManagedUnsupported(false);
                  }}
                  type="button"
                >
                  <AppBrandIcon
                    active={appStatus(computer, option) === "ready"}
                    app={option}
                    size={14}
                  />
                  {appNames[option]}
                </button>
              ))}
          </div>
        ) : null}
        <ol className="grid grid-cols-3 gap-3">
          <VisualStep
            label={t(
              outdated
                ? computersMessages.update
                : computersMessages.stepInstall,
            )}
            number={1}
            state={installed ? "done" : "current"}
          >
            {useManagedSetup ? (
              <MiniWindow>
                {installed ? (
                  <StepTick />
                ) : (
                  <Icon
                    className="animate-spin text-muted-foreground motion-reduce:animate-none"
                    icon={Loading03Icon}
                    size={16}
                  />
                )}
                <span className="text-[11px] font-medium text-foreground">
                  {name}
                </span>
              </MiniWindow>
            ) : (
              <MiniTerminal command={setup} />
            )}
          </VisualStep>
          <VisualStep
            hint={
              app === "pi"
                ? useManagedSetup
                  ? t(computersMessages.piModelsHint)
                  : t(computersMessages.piLoginHint)
                : t(computersMessages.signInPageHint)
            }
            label={
              app === "pi" && useManagedSetup
                ? t(computersMessages.piModelsStep)
                : t(computersMessages.signIn)
            }
            number={2}
            state={ready ? "done" : installed ? "current" : "todo"}
          >
            {useManagedSetup ? (
              <MiniWindow>
                <AppBrandIcon active={ready} app={app} size={14} />
                <span className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-0.5 text-[12px] font-medium text-primary-foreground">
                  {app === "pi"
                    ? t(computersMessages.piModelsStep)
                    : t(computersMessages.signIn)}
                </span>
              </MiniWindow>
            ) : (
              <div className="grid w-full justify-items-center gap-2">
                <MiniTerminal command={login} />
                <MiniWindow>
                  <AppBrandIcon active={ready} app={app} size={14} />
                  <span className="rounded-md bg-primary px-2.5 py-0.5 text-[12px] font-medium text-primary-foreground">
                    {t(computersMessages.signIn)}
                  </span>
                </MiniWindow>
              </div>
            )}
          </VisualStep>
          <VisualStep
            label={t(computersMessages.ready)}
            number={3}
            state={ready ? "done" : "todo"}
          >
            <span className="inline-flex h-8 items-center gap-1.5 rounded-full bg-card pr-2.5 pl-2 text-xs shadow-outline">
              <AppBrandIcon active={ready} app={app} size={14} />
              {name}
              {ready ? <StepTick /> : null}
            </span>
          </VisualStep>
        </ol>
        {useManagedSetup && tenantId ? (
          <ManagedSetupSection
            app={app}
            availableVersion={runtime?.available_version}
            computer={computer}
            initiallyInstalled={status !== "not_installed" && !outdated}
            initiallyReady={status === "ready" && !updatingReady}
            key={`${computer.computer_id}-${app}`}
            localModelsHref={localModelsHref}
            onClose={onClose}
            onStatusChange={setManagedStatus}
            onUnsupported={handleUnsupported}
            outdated={outdated}
            tenantId={tenantId}
          />
        ) : current ? (
          <div className="mt-4">
            {managedUnsupported ? (
              <p className="mb-2 text-xs text-muted-foreground">
                {t(computersMessages.setupUnsupportedComputer, {
                  computer: computer.display_name,
                })}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              {current === "install"
                ? t(computersMessages.pasteIntoTerminal, {
                    computer: computer.display_name,
                  })
                : t(computersMessages.runThenSignIn)}
            </p>
            <CommandLine
              command={current === "install" ? setup : login}
              onCopy={() => setWaiting(true)}
            />
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}

function ManagedSetupSection({
  app,
  availableVersion,
  computer,
  initiallyInstalled,
  initiallyReady,
  localModelsHref,
  onClose,
  onStatusChange,
  onUnsupported,
  outdated,
  tenantId,
}: {
  app: ManagedSetupRuntime;
  availableVersion?: string;
  computer: LocalComputer;
  initiallyInstalled: boolean;
  initiallyReady: boolean;
  localModelsHref?: string;
  onClose: () => void;
  onStatusChange: (status: RuntimeSetupStatus | null) => void;
  onUnsupported: () => void;
  outdated: boolean;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const name = appNames[app];
  const isPi = app === "pi";
  const [setup, setSetup] = useState<RuntimeSetupStatus | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [authCode, setAuthCode] = useState("");
  const [submittingCode, setSubmittingCode] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const codeRef = useRef<HTMLElement>(null);
  const authCodeInputId = useId();
  const startedRef = useRef(false);
  const autoLoginTriggeredRef = useRef(false);
  const lastActionRef = useRef<"install" | "update" | "login">(
    outdated ? "update" : initiallyInstalled ? "login" : "install",
  );

  const applyStatus = useCallback(
    (next: RuntimeSetupStatus) => {
      setSetup(next);
      setRequestError(null);
      onStatusChange(next);
      if (next.phase === "ready" || next.phase === "installed") {
        void queryClient.invalidateQueries({
          queryKey: localComputersQueryKey(tenantId),
        });
      }
    },
    [onStatusChange, queryClient, tenantId],
  );

  const handleFailure = useCallback(
    (reason: unknown) => {
      if (
        reason instanceof TeamHubError &&
        reason.code === "RUNTIME_SETUP_UNSUPPORTED"
      ) {
        onUnsupported();
        return;
      }
      setRequestError(
        reason instanceof Error
          ? reason.message
          : t(computersMessages.statusCouldNotCheck),
      );
    },
    [onUnsupported, t],
  );

  const runAction = useCallback(
    async (
      action: "install" | "update" | "login",
      options?: RuntimeSetupActionOptions,
    ) => {
      lastActionRef.current = action;
      if (action === "install" || action === "update") {
        autoLoginTriggeredRef.current = false;
      } else {
        autoLoginTriggeredRef.current = true;
      }
      setStarting(true);
      setRequestError(null);
      setCodeError(null);
      try {
        const next = await actOnLocalComputerRuntimeSetup(
          client,
          tenantId,
          computer.computer_id,
          app,
          action,
          options,
        );
        applyStatus(next);
      } catch (reason) {
        handleFailure(reason);
      } finally {
        setStarting(false);
      }
    },
    [app, applyStatus, client, computer.computer_id, handleFailure, tenantId],
  );

  useEffect(() => {
    if (startedRef.current || initiallyReady) return;
    startedRef.current = true;
    // Pi is configured via Settings › Models (local models or BYOK) once installed.
    if (initiallyInstalled && isPi) return;
    const action = outdated
      ? "update"
      : initiallyInstalled
        ? "login"
        : "install";
    void runAction(action);
  }, [initiallyInstalled, initiallyReady, isPi, outdated, runAction]);

  const phase = setup?.phase;

  // Trigger OAuth login immediately whenever install/update transitions to
  // "installed" (either directly from POST install or from status polling).
  useEffect(() => {
    if (
      phase === "installed" &&
      !isPi &&
      !autoLoginTriggeredRef.current &&
      !starting
    ) {
      void runAction("login");
    }
  }, [isPi, phase, runAction, starting]);

  const shouldPoll =
    phase === "installing" ||
    phase === "awaiting_oauth" ||
    phase === "completing";

  useEffect(() => {
    if (!shouldPoll) return;
    let active = true;
    const timer = window.setInterval(() => {
      void getLocalComputerRuntimeSetup(
        client,
        tenantId,
        computer.computer_id,
        app,
      )
        .then((next) => {
          if (!active) return;
          applyStatus(next);
        })
        .catch(() => undefined);
    }, managedSetupPollMs);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [app, applyStatus, client, computer.computer_id, shouldPoll, tenantId]);

  const handleSubmitAuthCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = authCode.trim();
    if (!trimmed || submittingCode) return;
    setSubmittingCode(true);
    setCodeError(null);
    try {
      const next = await actOnLocalComputerRuntimeSetup(
        client,
        tenantId,
        computer.computer_id,
        app,
        "submit_code",
        { code: trimmed },
      );
      setAuthCode("");
      applyStatus(next);
    } catch (reason) {
      setCodeError(
        reason instanceof Error
          ? reason.message
          : t(computersMessages.statusCouldNotCheck),
      );
    } finally {
      setSubmittingCode(false);
    }
  };

  if (initiallyReady || phase === "ready") {
    return null;
  }

  // Pi local models and BYOK endpoints are managed in Settings › Models rather
  // than duplicated here.
  if (isPi && (initiallyInstalled || phase === "installed")) {
    return (
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted p-4">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">
          {t(computersMessages.piManageModelsPrompt)}
        </p>
        {localModelsHref ? (
          <Link
            className="inline-flex h-8 items-center rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
            onClick={onClose}
            to={localModelsHref}
          >
            {t(computersMessages.piOpenModelsSettings)}
          </Link>
        ) : null}
      </div>
    );
  }

  const errorMessage = setup?.error?.message ?? requestError;
  if (errorMessage) {
    return (
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted px-3.5 py-2.5">
        <p className="min-w-0 flex-1 text-xs text-app-danger">{errorMessage}</p>
        <Button
          disabled={starting}
          onClick={() => {
            const action = isPi ? "install" : lastActionRef.current;
            void runAction(action);
          }}
          tone="primary"
        >
          {t(computersMessages.setupRetry)}
        </Button>
      </div>
    );
  }

  if (phase === "awaiting_oauth" && setup?.auth_url) {
    const authUrl = setup.auth_url;
    const isDeviceCode = Boolean(setup.user_code);
    return (
      <div className="mt-4 space-y-3 rounded-xl bg-muted p-4">
        <p className="text-xs text-muted-foreground">
          {t(computersMessages.oneClickOAuthHint, { app: name })}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            onClick={() => {
              window.open(authUrl, "_blank", "noopener,noreferrer");
            }}
            tone="primary"
          >
            <Icon icon={Link01Icon} size={14} />
            {t(computersMessages.openSignInPage, { app: name })}
          </Button>
          {setup.user_code ? (
            <div className="inline-flex items-center gap-2 rounded-lg bg-card px-3 py-1.5 shadow-sm">
              <span className="text-xs text-muted-foreground">
                {t(computersMessages.deviceCodeLabel)}:
              </span>
              <code
                className="font-mono text-xs font-semibold tracking-wider text-foreground"
                ref={codeRef}
              >
                {setup.user_code}
              </code>
              <CopyValueButton
                selectionTargetRef={codeRef}
                value={setup.user_code}
              />
            </div>
          ) : null}
          {app === "codex" ? (
            <button
              className="text-xs text-muted-foreground underline decoration-border-hover underline-offset-2 transition-colors hover:text-foreground disabled:opacity-50"
              disabled={starting}
              onClick={() =>
                void runAction("login", {
                  method: isDeviceCode ? "browser" : "device",
                })
              }
              type="button"
            >
              {t(
                isDeviceCode
                  ? computersMessages.useBrowserSignIn
                  : computersMessages.useDeviceCode,
              )}
            </button>
          ) : null}
        </div>
        {setup.accepts_code ? (
          <form
            className="space-y-2 border-t border-border/60 pt-3"
            onSubmit={(event) => void handleSubmitAuthCode(event)}
          >
            <label
              className="block text-xs text-muted-foreground"
              htmlFor={authCodeInputId}
            >
              {t(computersMessages.pasteAuthCodeHint)}
            </label>
            <div className="flex items-center gap-2">
              <input
                aria-label={t(computersMessages.pasteAuthCodeLabel)}
                autoComplete="off"
                className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-card px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                id={authCodeInputId}
                onChange={(event) => setAuthCode(event.target.value)}
                placeholder={t(computersMessages.pasteAuthCodePlaceholder)}
                spellCheck={false}
                type="text"
                value={authCode}
              />
              <Button
                data-voice-risk="confirm"
                disabled={!authCode.trim() || submittingCode}
                tone="primary"
                type="submit"
              >
                {submittingCode
                  ? t(computersMessages.submittingAuthCode)
                  : t(computersMessages.submitAuthCode)}
              </Button>
            </div>
            {codeError ? (
              <p className="text-xs text-app-danger" role="alert">
                {codeError}
              </p>
            ) : null}
          </form>
        ) : null}
      </div>
    );
  }

  const progress = phase === "installing" ? setup?.progress : undefined;
  const totalBytes =
    progress?.total !== undefined && progress.total > 0
      ? progress.total
      : undefined;
  const percent =
    progress !== undefined && totalBytes !== undefined
      ? Math.min(100, Math.round((progress.completed / totalBytes) * 100))
      : undefined;

  return (
    <div className="mt-4 space-y-2 rounded-xl bg-muted px-4 py-3 text-xs text-muted-foreground">
      <div className="flex items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <Icon
            className="shrink-0 animate-spin motion-reduce:animate-none"
            icon={Loading03Icon}
            size={14}
          />
          <span>
            {phase === "installed" || initiallyInstalled
              ? t(computersMessages.preparingOAuth, { app: name })
              : outdated && availableVersion
                ? t(computersMessages.autoUpdateVersionHint, {
                    version: availableVersion,
                  })
                : t(
                    outdated
                      ? computersMessages.autoUpdateHint
                      : computersMessages.autoInstallHint,
                  )}
          </span>
        </div>
        {progress ? (
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-foreground">
            {percent !== undefined
              ? `${percent}%`
              : formatDownloadBytes(progress.completed)}
          </span>
        ) : null}
      </div>
      {progress ? (
        <div
          aria-label={t(
            outdated
              ? computersMessages.autoUpdating
              : computersMessages.autoInstalling,
            { app: name, computer: computer.display_name },
          )}
          aria-valuemax={100}
          aria-valuemin={0}
          aria-valuenow={percent}
          className="h-1.5 w-full overflow-hidden rounded-full bg-background/80"
          role="progressbar"
        >
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-200"
            style={{ width: `${Math.max(4, percent ?? 25)}%` }}
          />
        </div>
      ) : null}
    </div>
  );
}

function VisualStep({
  children,
  hint,
  label,
  number,
  state,
}: {
  children: ReactNode;
  hint?: string;
  label: string;
  number: number;
  state: "current" | "done" | "todo";
}) {
  return (
    <li className="min-w-0">
      <div
        className={cn(
          "grid h-32 place-items-center overflow-hidden rounded-xl bg-muted px-3",
          state === "current" && "shadow-[inset_0_0_0_1.5px_var(--app-ink)]",
        )}
      >
        <div
          className={cn(
            "grid w-full justify-items-center",
            state === "done" && "opacity-45",
          )}
        >
          {children}
        </div>
      </div>
      <p
        className={cn(
          "mt-2.5 flex items-center gap-2 text-sm",
          state === "current" ? "text-foreground" : "text-muted-foreground",
        )}
      >
        <span
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded-full text-2xs font-semibold",
            state === "done"
              ? "bg-app-success text-white"
              : state === "current"
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground",
          )}
        >
          {state === "done" ? <Icon icon={Tick02Icon} size={12} /> : number}
        </span>
        {label}
        {hint ? (
          <Hint focusable text={hint}>
            <span className="inline-flex text-muted-foreground/60">
              <Icon icon={InformationCircleIcon} size={14} />
            </span>
          </Hint>
        ) : null}
      </p>
    </li>
  );
}

function MiniTerminal({ command }: { command: string }) {
  return (
    <div className="w-full overflow-hidden rounded-lg bg-card shadow-sm">
      <WindowDots />
      <code className="block truncate px-2.5 pt-0.5 pb-2 text-[12px] text-foreground">
        <span className="text-muted-foreground">$ </span>
        {command}
      </code>
    </div>
  );
}

function MiniWindow({ children }: { children: ReactNode }) {
  return (
    <div className="w-3/4 overflow-hidden rounded-lg bg-card shadow-sm">
      <WindowDots />
      <div className="flex flex-col items-center gap-1.5 px-2 pt-0.5 pb-2.5">
        {children}
      </div>
    </div>
  );
}

function WindowDots() {
  return (
    <span aria-hidden className="flex h-4 items-center gap-1 px-2">
      <span className="size-1.5 rounded-full bg-border-hover" />
      <span className="size-1.5 rounded-full bg-border-hover" />
      <span className="size-1.5 rounded-full bg-border-hover" />
    </span>
  );
}

function StepTick() {
  return (
    <span className="flex size-3.5 items-center justify-center rounded-full bg-app-success text-white">
      <Icon icon={Tick02Icon} size={10} />
    </span>
  );
}

/** A command with its copy button; `onCopy` lets a step start waiting. */
export function CommandLine({
  command,
  onCopy,
}: {
  command: string;
  onCopy?: () => void;
}) {
  const commandRef = useRef<HTMLElement>(null);
  return (
    <div
      className="mt-2 flex min-w-0 items-center gap-2 rounded-lg bg-muted px-3 py-1.5"
      onClickCapture={onCopy}
    >
      <code
        className="workspace-scrollbar min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-foreground"
        ref={commandRef}
      >
        {command}
      </code>
      <CopyValueButton selectionTargetRef={commandRef} value={command} />
    </div>
  );
}
