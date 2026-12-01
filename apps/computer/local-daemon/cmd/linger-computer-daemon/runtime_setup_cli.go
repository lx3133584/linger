package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runtimesetup"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const runtimeSetupCLISchema = "linger.daemon.runtime-setup/v1"

type runtimeSetupCLIEvent struct {
	Schema          string                   `json:"schema"`
	Event           string                   `json:"event"`
	Status          *wire.RuntimeSetupStatus `json:"status,omitempty"`
	BrowserCaptured *bool                    `json:"browser_captured,omitempty"`
	Executable      string                   `json:"executable,omitempty"`
	Version         string                   `json:"version,omitempty"`
	Installed       *bool                    `json:"installed,omitempty"`
	Authenticated   *bool                    `json:"authenticated,omitempty"`
	Code            string                   `json:"code,omitempty"`
	Message         string                   `json:"message,omitempty"`
	Retryable       *bool                    `json:"retryable,omitempty"`
}

type runtimeSetupCLIDeps struct {
	discover      func(ctx context.Context, options provider.DiscoveryOptions) (provider.DiscoveryResult, error)
	installRunner func(ctx context.Context, runtimeKind string, env map[string]string, onProgress func(completed, total int64)) error
	loginStarter  func(ctx context.Context, runtimeKind, executable, method string, env map[string]string) (*runtimesetup.OAuthSession, error)
}

// runRuntimeSetupCLI runs stateless headless runtime install or OAuth login
// using the exact same runtimesetup.Manager and localmodels harness pipeline as
// the resident daemon, so Desktop Setup and Linger Installer share one engine
// with Web Settings.
func runRuntimeSetupCLI(
	ctx context.Context,
	args []string,
	environment map[string]string,
	stdin io.Reader,
	stdout io.Writer,
) int {
	sigCtx, stopSignals := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stopSignals()
	return runRuntimeSetupCLIWithDeps(sigCtx, args, environment, stdin, stdout, runtimeSetupCLIDeps{})
}

func runRuntimeSetupCLIWithDeps(
	ctx context.Context,
	args []string,
	environment map[string]string,
	stdin io.Reader,
	stdout io.Writer,
	deps runtimeSetupCLIDeps,
) int {
	var writeMu sync.Mutex
	writeEvent := func(event runtimeSetupCLIEvent) {
		event.Schema = runtimeSetupCLISchema
		encoded, err := json.Marshal(event)
		if err != nil {
			return
		}
		writeMu.Lock()
		_, _ = stdout.Write(append(encoded, '\n'))
		writeMu.Unlock()
	}
	writeError := func(code, message string, retryable bool) {
		writeEvent(runtimeSetupCLIEvent{
			Event:     "error",
			Code:      code,
			Message:   message,
			Retryable: &retryable,
		})
	}

	if len(args) == 0 {
		writeError("RUNTIME_SETUP_INVALID", "runtime-setup requires a subcommand: install or login.", false)
		return 2
	}
	verb := args[0]
	if verb != "install" && verb != "login" {
		writeError("RUNTIME_SETUP_INVALID", fmt.Sprintf("Unsupported runtime-setup subcommand: %s", verb), false)
		return 2
	}

	flags := flag.NewFlagSet("runtime-setup "+verb, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	var (
		runtimeKind string
		harnessRoot string
		stateDir    string
		pythonPath  string
		moduleDir   string
		baseDir     string
		nodePath    string
		executable  string
		method      string
		asJSONL     bool
	)
	flags.StringVar(&runtimeKind, "runtime", "", "runtime kind (codex, claude, pi, antigravity)")
	flags.StringVar(&harnessRoot, "harness-root", "", "managed harness root directory")
	flags.StringVar(&stateDir, "state-dir", "", "localmodels state directory")
	flags.StringVar(&pythonPath, "python", "", "localmodels python executable")
	flags.StringVar(&moduleDir, "module-dir", "", "localmodels module directory")
	flags.StringVar(&baseDir, "base-dir", "", "localmodels models base directory")
	flags.StringVar(&nodePath, "node", "", "bundled Node.js executable")
	flags.StringVar(&executable, "executable", "", "explicit runtime executable path")
	flags.StringVar(&method, "method", "", "login method for codex (browser or device)")
	flags.BoolVar(&asJSONL, "jsonl", true, "emit newline-delimited JSON events")
	if err := flags.Parse(args[1:]); err != nil {
		writeError("RUNTIME_SETUP_INVALID", fmt.Sprintf("Invalid runtime-setup arguments: %v", err), false)
		return 2
	}
	if flags.NArg() != 0 {
		writeError("RUNTIME_SETUP_INVALID", "runtime-setup does not accept positional arguments.", false)
		return 2
	}
	if !asJSONL {
		writeError("RUNTIME_SETUP_INVALID", "runtime-setup only supports --jsonl output.", false)
		return 2
	}
	runtimeKind = strings.TrimSpace(runtimeKind)
	if runtimeKind == "" {
		writeError("RUNTIME_SETUP_INVALID", "--runtime is required.", false)
		return 2
	}
	for name, val := range map[string]string{
		"--harness-root": harnessRoot,
		"--state-dir":    stateDir,
		"--python":       pythonPath,
		"--module-dir":   moduleDir,
		"--base-dir":     baseDir,
		"--node":         nodePath,
		"--executable":   executable,
	} {
		trimmed := strings.TrimSpace(val)
		if trimmed != "" && !filepath.IsAbs(trimmed) {
			writeError("RUNTIME_SETUP_INVALID", fmt.Sprintf("%s must be an absolute path.", name), false)
			return 2
		}
	}
	harnessRoot = strings.TrimSpace(harnessRoot)
	stateDir = strings.TrimSpace(stateDir)
	if harnessRoot == "" && stateDir != "" {
		harnessRoot = localmodels.HarnessRoot(stateDir)
	}

	var tool *localmodels.Tool
	if strings.TrimSpace(pythonPath) != "" && strings.TrimSpace(moduleDir) != "" {
		tool = &localmodels.Tool{
			Python:          strings.TrimSpace(pythonPath),
			ModuleDirectory: strings.TrimSpace(moduleDir),
			StateDirectory:  stateDir,
			BaseDirectory:   strings.TrimSpace(baseDir),
		}
	}

	discoverFn := deps.discover
	if discoverFn == nil {
		discoverFn = provider.Discover
	}
	configuredPaths := map[string]string{}
	if strings.TrimSpace(executable) != "" {
		configuredPaths[runtimeKind] = strings.TrimSpace(executable)
	}
	resolveDiscoveryOptions := func() provider.DiscoveryOptions {
		var managedPaths map[string]string
		if harnessRoot != "" {
			managedPaths = localmodels.ResolveHarnessPaths(harnessRoot)
		}
		opts, err := computerconfig.RuntimeDiscoveryOptions(computerconfig.RuntimeDiscoveryRequest{
			ConfiguredPaths:      configuredPaths,
			ManagedPaths:         managedPaths,
			BundledPaths:         resolveProbeBundledPaths(),
			Environment:          environment,
			Runtimes:             []string{runtimeKind},
			SkipModelCatalog:     true,
			RequireAbsolutePaths: true,
		})
		if err != nil {
			return provider.DiscoveryOptions{
				ConfiguredPaths:  configuredPaths,
				ManagedPaths:     managedPaths,
				Environment:      computerconfig.RuntimeEnvironment(environment, ""),
				Runtimes:         []string{runtimeKind},
				SkipModelCatalog: true,
			}
		}
		return opts
	}

	var diagMu sync.RWMutex
	var latestDiag provider.RuntimeDiagnostic
	hasDiag := false

	refreshDiagnostics := func(refreshCtx context.Context) {
		result, err := discoverFn(refreshCtx, resolveDiscoveryOptions())
		if err != nil {
			return
		}
		for _, diag := range result.Diagnostics {
			if diag.Type == runtimeKind {
				diagMu.Lock()
				latestDiag = diag
				hasDiag = true
				diagMu.Unlock()
				return
			}
		}
	}
	currentStatus := func(rt string) string {
		if rt != runtimeKind {
			return ""
		}
		diagMu.RLock()
		defer diagMu.RUnlock()
		if !hasDiag {
			return ""
		}
		return latestDiag.Status
	}
	currentExecutable := func(rt string) string {
		if rt != runtimeKind {
			return ""
		}
		diagMu.RLock()
		defer diagMu.RUnlock()
		if !hasDiag {
			return ""
		}
		if latestDiag.EntryPath != "" {
			return latestDiag.EntryPath
		}
		return latestDiag.ExecutablePath
	}
	snapshotDiag := func() provider.RuntimeDiagnostic {
		diagMu.RLock()
		defer diagMu.RUnlock()
		return latestDiag
	}

	probeCtx, probeCancel := context.WithTimeout(ctx, 45*time.Second)
	refreshDiagnostics(probeCtx)
	probeCancel()

	doneCh := make(chan wire.RuntimeSetupStatus, 1)
	var manager *runtimesetup.Manager
	manager = runtimesetup.New(runtimesetup.Options{
		Tool:                    tool,
		HarnessRoot:             harnessRoot,
		NodeExecutable:          strings.TrimSpace(nodePath),
		ResolveEnvironment:      func() map[string]string { return computerconfig.RuntimeEnvironment(environment, "") },
		ResolveDiscoveryOptions: resolveDiscoveryOptions,
		CurrentExecutable:       currentExecutable,
		CurrentStatus:           currentStatus,
		RefreshDiagnostics:      refreshDiagnostics,
		InstallRunner:           deps.installRunner,
		LoginStarter:            deps.loginStarter,
		OnEvent: func(status wire.RuntimeSetupStatus) {
			copied := status
			ev := runtimeSetupCLIEvent{
				Event:  "status",
				Status: &copied,
			}
			if status.Phase == "awaiting_oauth" && manager != nil && manager.BrowserCaptured(runtimeKind) {
				captured := true
				ev.BrowserCaptured = &captured
			}
			writeEvent(ev)
			switch status.Phase {
			case "ready", "failed":
				select {
				case doneCh <- status:
				default:
				}
			case "installed":
				if verb == "install" {
					select {
					case doneCh <- status:
					default:
					}
				}
			}
		},
	})
	defer manager.Close()

	emitResult := func(finalStatus wire.RuntimeSetupStatus) int {
		if finalStatus.Phase == "failed" {
			code := "RUNTIME_SETUP_FAILED"
			msg := "Runtime setup failed."
			retryable := true
			if finalStatus.Error != nil {
				if finalStatus.Error.Code != "" {
					code = finalStatus.Error.Code
				}
				if finalStatus.Error.Message != "" {
					msg = finalStatus.Error.Message
				}
				retryable = finalStatus.Error.Retryable
			}
			writeError(code, msg, retryable)
			return 1
		}
		diag := snapshotDiag()
		exe := diag.EntryPath
		if exe == "" {
			exe = diag.ExecutablePath
		}
		installed := diag.Status != "not_installed" && (exe != "" || finalStatus.Phase == "installed" || finalStatus.Phase == "ready")
		authenticated := diag.Status == "ready" || finalStatus.Phase == "ready"
		statusCopy := finalStatus
		writeEvent(runtimeSetupCLIEvent{
			Event:         "result",
			Status:        &statusCopy,
			Executable:    exe,
			Version:       sanitizeProbeVersion(diag.Version),
			Installed:     &installed,
			Authenticated: &authenticated,
		})
		return 0
	}

	if verb == "install" {
		initial, err := manager.Act(ctx, runtimesetup.ActRequest{
			Runtime: runtimeKind,
			Action:  "install",
		})
		if err != nil {
			return emitCLISetupError(err, writeError)
		}
		if initial.Phase == "ready" || initial.Phase == "installed" || initial.Phase == "failed" {
			statusCopy := initial
			writeEvent(runtimeSetupCLIEvent{Event: "status", Status: &statusCopy})
			return emitResult(initial)
		}
		select {
		case finalStatus := <-doneCh:
			return emitResult(finalStatus)
		case <-ctx.Done():
			manager.Close()
			writeError("RUNTIME_SETUP_CANCELED", "Runtime installation was canceled.", true)
			return 130
		}
	}

	// verb == "login"
	initial, err := manager.Act(ctx, runtimesetup.ActRequest{
		Runtime: runtimeKind,
		Action:  "login",
		Method:  strings.TrimSpace(method),
	})
	if err != nil {
		return emitCLISetupError(err, writeError)
	}
	if initial.Phase == "ready" || initial.Phase == "failed" {
		statusCopy := initial
		writeEvent(runtimeSetupCLIEvent{Event: "status", Status: &statusCopy})
		return emitResult(initial)
	}

	if stdin != nil {
		go readRuntimeSetupLoginStdin(ctx, stdin, manager, runtimeKind, writeError)
	}

	select {
	case finalStatus := <-doneCh:
		return emitResult(finalStatus)
	case <-ctx.Done():
		manager.Close()
		writeError("RUNTIME_SETUP_CANCELED", "Sign-in was canceled.", true)
		return 130
	}
}

func readRuntimeSetupLoginStdin(
	ctx context.Context,
	stdin io.Reader,
	manager *runtimesetup.Manager,
	runtimeKind string,
	writeError func(code, message string, retryable bool),
) {
	scanner := bufio.NewScanner(stdin)
	scanner.Buffer(make([]byte, 0, 8192), 64*1024)
	for scanner.Scan() {
		if ctx.Err() != nil {
			return
		}
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var payload struct {
			Action string `json:"action"`
			Code   string `json:"code"`
		}
		if strings.HasPrefix(line, "{") && json.Unmarshal([]byte(line), &payload) == nil {
			switch payload.Action {
			case "cancel":
				_, _ = manager.Act(ctx, runtimesetup.ActRequest{Runtime: runtimeKind, Action: "cancel"})
				return
			case "submit_code":
				if _, err := manager.Act(ctx, runtimesetup.ActRequest{
					Runtime: runtimeKind,
					Action:  "submit_code",
					Code:    payload.Code,
				}); err != nil {
					emitCLISetupError(err, writeError)
				}
			}
			continue
		}
		if _, err := manager.Act(ctx, runtimesetup.ActRequest{
			Runtime: runtimeKind,
			Action:  "submit_code",
			Code:    line,
		}); err != nil {
			emitCLISetupError(err, writeError)
		}
	}
}

func emitCLISetupError(err error, writeError func(code, message string, retryable bool)) int {
	var setupErr *runtimesetup.SetupError
	if errors.As(err, &setupErr) {
		writeError(setupErr.Code, setupErr.Message, setupErr.Retryable)
		return 1
	}
	writeError("RUNTIME_SETUP_FAILED", err.Error(), true)
	return 1
}
