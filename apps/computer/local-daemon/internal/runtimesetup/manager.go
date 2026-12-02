// Package runtimesetup installs or updates supported coding CLIs (Codex,
// Claude Code, Pi, and Antigravity) using the pinned localmodels harness
// pipeline (with official installer fallback for standalone CLI Computers) and
// drives their web OAuth sign-in flows without requiring the user to open a
// terminal.
package runtimesetup

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"os/user"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	installTimeout       = 20 * time.Minute
	oauthWaitTimeout     = 15 * time.Minute
	oauthStartBudget     = 20 * time.Second
	antigravityPollEvery = 2 * time.Second
)

// SetupError is a structured, owner-visible failure from runtime setup.
type SetupError struct {
	Code      string
	Message   string
	Retryable bool
}

func (e *SetupError) Error() string { return e.Message }

// ActRequest carries one runtime setup operation from either the Runner
// Gateway or the headless CLI subcommand.
type ActRequest struct {
	Runtime string
	Action  string
	Method  string
	Code    string
}

// Options configures a Manager for one Local Computer Daemon or headless setup
// invocation.
type Options struct {
	// Tool is the localmodels kit used for pinned binary installs and updates
	// (`localmodels harness plan/apply --jsonl`). When nil or not installed,
	// Manager falls back to official installer commands.
	Tool *localmodels.Tool
	// HarnessRoot is the target root directory for pinned harness binaries.
	// Defaults to localmodels.HarnessRoot(Tool.StateDirectory) when empty.
	HarnessRoot string
	// NodeExecutable is an optional bundled Node.js executable passed to
	// `localmodels harness plan --node`.
	NodeExecutable string
	// OnEvent receives status transitions and download byte progress updates.
	OnEvent func(wire.RuntimeSetupStatus)
	// ResolveEnvironment returns the current runtime environment map.
	ResolveEnvironment func() map[string]string
	// ResolveConfiguredPaths returns any explicitly configured runtime paths.
	ResolveConfiguredPaths func() map[string]string
	// ResolveDiscoveryOptions returns the full DiscoveryOptions used by the
	// Daemon (including configured, managed, and bundled runtime paths).
	ResolveDiscoveryOptions func() provider.DiscoveryOptions
	// CurrentExecutable returns the currently discovered winning executable
	// path for runtimeKind when known.
	CurrentExecutable func(runtimeKind string) string
	// CurrentStatus returns the latest discovered status ("not_installed",
	// "incompatible", "authentication_required", "ready", etc.) for a runtime kind.
	CurrentStatus func(runtimeKind string) string
	// RefreshDiagnostics runs discovery and publishes updated diagnostics.
	RefreshDiagnostics func(ctx context.Context)
	// InstallRunner overrides the installer in tests.
	InstallRunner func(ctx context.Context, runtimeKind string, env map[string]string, onProgress func(completed, total int64)) error
	// UpdateRunner overrides the in-place updater command in tests when updating
	// an incompatible installation without a localmodels kit.
	UpdateRunner func(ctx context.Context, runtimeKind, executable string, env map[string]string) error
	// LoginStarter overrides the OAuth starter in tests.
	LoginStarter func(ctx context.Context, runtimeKind, executable, method string, env map[string]string) (*OAuthSession, error)
}

type runtimeJob struct {
	status          wire.RuntimeSetupStatus
	method          string
	isUpdate        bool
	browserCaptured bool
	cancel          context.CancelFunc
	stop            func()
	submitCode      func(string) error
	gen             uint64
}

// Manager coordinates background install, update, and OAuth login jobs per
// managed runtime.
type Manager struct {
	opts Options

	mu   sync.Mutex
	jobs map[string]*runtimeJob
	gen  uint64
}

// New creates a Manager for supported runtime setup flows.
func New(opts Options) *Manager {
	return &Manager{
		opts: opts,
		jobs: make(map[string]*runtimeJob),
	}
}

// Close cancels any running setup or OAuth helper processes.
func (m *Manager) Close() {
	m.mu.Lock()
	jobs := m.jobs
	m.jobs = make(map[string]*runtimeJob)
	m.mu.Unlock()
	for _, job := range jobs {
		if job.cancel != nil {
			job.cancel()
		}
		if job.stop != nil {
			job.stop()
		}
	}
}

// BrowserCaptured reports whether the active OAuth session for runtimeKind
// received its authorization URL through the $BROWSER capture hook (meaning
// the CLI deferred to $BROWSER instead of opening a browser window itself).
func (m *Manager) BrowserCaptured(runtimeKind string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if job := m.jobs[runtimeKind]; job != nil {
		return job.browserCaptured
	}
	return false
}

// Act dispatches a status, install, login, submit_code, or cancel action.
func (m *Manager) Act(ctx context.Context, req ActRequest) (wire.RuntimeSetupStatus, error) {
	if !isSupportedRuntime(req.Runtime) {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_UNSUPPORTED",
			Message:   "One-click setup is not supported for this runtime",
			Retryable: false,
		}
	}
	switch req.Action {
	case "status":
		return m.status(req.Runtime), nil
	case "install":
		return m.install(req.Runtime, false)
	case "update":
		return m.install(req.Runtime, true)
	case "login":
		return m.login(ctx, req.Runtime, strings.TrimSpace(req.Method))
	case "submit_code":
		return m.submitCode(req.Runtime, strings.TrimSpace(req.Code))
	case "cancel":
		return m.cancel(req.Runtime), nil
	default:
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_INVALID",
			Message:   "Unsupported runtime setup action",
			Retryable: false,
		}
	}
}

func (m *Manager) emit(status wire.RuntimeSetupStatus) {
	if m.opts.OnEvent != nil {
		m.opts.OnEvent(cloneStatus(status))
	}
}

func (m *Manager) currentDiscoveredStatus(runtimeKind string) string {
	if m.opts.CurrentStatus == nil {
		return ""
	}
	return m.opts.CurrentStatus(runtimeKind)
}

func (m *Manager) status(runtimeKind string) wire.RuntimeSetupStatus {
	discovered := m.currentDiscoveredStatus(runtimeKind)
	var toCancel context.CancelFunc
	var toStop func()
	m.mu.Lock()
	job := m.jobs[runtimeKind]
	if discovered == "ready" {
		if job != nil && (job.status.Phase == "awaiting_oauth" || job.status.Phase == "completing" || job.status.Phase == "installed" || job.status.Phase == "idle") {
			toCancel = job.cancel
			toStop = job.stop
			delete(m.jobs, runtimeKind)
		}
		if job == nil || (job.status.Phase != "installing" && !(job.status.Phase == "failed" && job.isUpdate)) {
			m.mu.Unlock()
			if toCancel != nil {
				toCancel()
			}
			if toStop != nil {
				toStop()
			}
			return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}
		}
	}
	if job != nil {
		current := cloneStatus(job.status)
		m.mu.Unlock()
		return current
	}
	m.mu.Unlock()
	if discovered == "authentication_required" {
		return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "installed"}
	}
	return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "idle"}
}

func (m *Manager) cancel(runtimeKind string) wire.RuntimeSetupStatus {
	var toCancel context.CancelFunc
	var toStop func()
	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil {
		toCancel = job.cancel
		toStop = job.stop
		delete(m.jobs, runtimeKind)
	}
	m.mu.Unlock()
	if toCancel != nil {
		toCancel()
	}
	if toStop != nil {
		toStop()
	}
	return m.status(runtimeKind)
}

func (m *Manager) submitCode(runtimeKind, code string) (wire.RuntimeSetupStatus, error) {
	if !isValidAuthCode(code) {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_INVALID",
			Message:   "Invalid authorization code",
			Retryable: false,
		}
	}
	m.mu.Lock()
	job := m.jobs[runtimeKind]
	if job == nil || job.status.Phase != "awaiting_oauth" || job.status.AcceptsCode == nil || !*job.status.AcceptsCode || job.submitCode == nil {
		m.mu.Unlock()
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "There is no active sign-in waiting for an authorization code",
			Retryable: true,
		}
	}
	submit := job.submitCode
	snapshot := cloneStatus(job.status)
	m.mu.Unlock()

	if err := submit(code); err != nil {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Native sign-in could not accept the authorization code. Retry or sign in later.",
			Retryable: true,
		}
	}
	return snapshot, nil
}

func (m *Manager) install(runtimeKind string, forceUpdate bool) (wire.RuntimeSetupStatus, error) {
	discovered := m.currentDiscoveredStatus(runtimeKind)
	if !forceUpdate {
		if discovered == "ready" {
			return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}, nil
		}
		if discovered == "authentication_required" {
			return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "installed"}, nil
		}
	}
	isUpdate := forceUpdate || discovered == "incompatible"

	var prevCancel context.CancelFunc
	var prevStop func()
	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "installing" {
		current := cloneStatus(job.status)
		m.mu.Unlock()
		return current, nil
	}
	if job := m.jobs[runtimeKind]; job != nil {
		prevCancel = job.cancel
		prevStop = job.stop
	}
	m.gen++
	gen := m.gen
	installCtx, cancel := context.WithTimeout(context.Background(), installTimeout)
	job := &runtimeJob{
		status:   wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "installing"},
		isUpdate: isUpdate,
		cancel:   cancel,
		gen:      gen,
	}
	m.jobs[runtimeKind] = job
	initial := cloneStatus(job.status)
	m.mu.Unlock()

	if prevCancel != nil {
		prevCancel()
	}
	if prevStop != nil {
		prevStop()
	}
	m.emit(initial)

	env := m.environment()
	var updateExecutable string
	if isUpdate && runtimeKind == "antigravity" {
		if resolved, resolveErr := m.resolveExecutable(runtimeKind, env); resolveErr == nil {
			updateExecutable = resolved
		}
	}

	go func() {
		defer cancel()
		reportProgress := func(completed, total int64) {
			if completed < 0 {
				completed = 0
			}
			progress := &wire.RuntimeSetupProgress{
				Completed: uint64(completed),
			}
			if total > 0 {
				totalCopy := uint64(total)
				progress.Total = &totalCopy
			}
			next := wire.RuntimeSetupStatus{
				Runtime:  runtimeKind,
				Phase:    "installing",
				Progress: progress,
			}
			m.updateJob(runtimeKind, gen, next)
		}

		err := m.runInstall(installCtx, runtimeKind, isUpdate, updateExecutable, env, reportProgress)
		if err != nil {
			if installCtx.Err() == context.Canceled {
				return
			}
			slog.Warn("runtime_setup.install_failed", "runtime", runtimeKind, "update", isUpdate, "error", redact.Text(err.Error()))
			code := "RUNTIME_INSTALL_FAILED"
			prefix := "Installation failed: "
			retryable := true
			if isUpdate {
				code = "RUNTIME_UPDATE_FAILED"
				prefix = "Update failed: "
			}
			var harnessErr *localmodels.HarnessError
			if errors.As(err, &harnessErr) {
				if harnessErr.Code != "" {
					code = harnessErr.Code
				}
				retryable = harnessErr.Retryable
				prefix = ""
			}
			m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
				Runtime: runtimeKind,
				Phase:   "failed",
				Error: &wire.AgentRunnerError{
					Code:      code,
					Message:   prefix + truncateMessage(redact.Text(err.Error()), 240),
					Retryable: retryable,
				},
			})
			return
		}
		if m.opts.RefreshDiagnostics != nil {
			refreshCtx, refreshCancel := context.WithTimeout(context.Background(), 30*time.Second)
			m.opts.RefreshDiagnostics(refreshCtx)
			refreshCancel()
		}
		if m.opts.CurrentStatus != nil {
			switch m.currentDiscoveredStatus(runtimeKind) {
			case "ready":
				m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
					Runtime: runtimeKind,
					Phase:   "ready",
				})
				return
			case "not_installed":
				m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
					Runtime: runtimeKind,
					Phase:   "failed",
					Error: &wire.AgentRunnerError{
						Code:      "RUNTIME_INSTALL_FAILED",
						Message:   "Installation completed, but the CLI was not detected yet. Try again.",
						Retryable: true,
					},
				})
				return
			case "incompatible":
				m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
					Runtime: runtimeKind,
					Phase:   "failed",
					Error: &wire.AgentRunnerError{
						Code:      "RUNTIME_UPDATE_FAILED",
						Message:   "Update completed, but an older version is still active on this Computer. Try again.",
						Retryable: true,
					},
				})
				return
			}
		}
		m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
			Runtime: runtimeKind,
			Phase:   "installed",
		})
	}()

	return initial, nil
}

func (m *Manager) runInstall(
	ctx context.Context,
	runtimeKind string,
	isUpdate bool,
	updateExecutable string,
	env map[string]string,
	onProgress func(completed, total int64),
) error {
	if m.opts.InstallRunner != nil {
		if isUpdate && runtimeKind == "antigravity" && updateExecutable != "" && m.opts.UpdateRunner != nil {
			return m.opts.UpdateRunner(ctx, runtimeKind, updateExecutable, env)
		}
		return m.opts.InstallRunner(ctx, runtimeKind, env, onProgress)
	}
	if m.opts.Tool != nil && m.opts.Tool.Installed() {
		progressFn := func(progress localmodels.HarnessProgress) {
			if onProgress != nil {
				onProgress(progress.Completed, progress.Total)
			}
		}
		var err error
		if isUpdate {
			_, err = m.opts.Tool.UpdateHarness(ctx, env, m.opts.HarnessRoot, runtimeKind, m.opts.NodeExecutable, progressFn)
		} else {
			_, err = m.opts.Tool.InstallHarness(ctx, env, m.opts.HarnessRoot, runtimeKind, m.opts.NodeExecutable, progressFn)
		}
		if err == nil {
			return nil
		}
		var harnessErr *localmodels.HarnessError
		if errors.As(err, &harnessErr) && harnessErr.UnsupportedRuntime {
			// Older localmodels kits during rolling upgrades may not include newly
			// added runtimes such as Antigravity yet; fall back to the official installer.
			slog.Warn("runtime_setup.harness_unsupported_fallback", "runtime", runtimeKind, "error", harnessErr.Message)
			return m.runFallbackInstall(ctx, runtimeKind, isUpdate, updateExecutable, env)
		}
		return err
	}
	return m.runFallbackInstall(ctx, runtimeKind, isUpdate, updateExecutable, env)
}

func (m *Manager) runFallbackInstall(
	ctx context.Context,
	runtimeKind string,
	wasIncompatible bool,
	updateExecutable string,
	env map[string]string,
) error {
	if wasIncompatible && runtimeKind == "antigravity" && updateExecutable != "" {
		if m.opts.UpdateRunner != nil {
			return m.opts.UpdateRunner(ctx, runtimeKind, updateExecutable, env)
		}
		return runAntigravityUpdater(ctx, updateExecutable, env)
	}
	return runOfficialInstaller(ctx, runtimeKind, env)
}

func (m *Manager) login(ctx context.Context, runtimeKind, method string) (wire.RuntimeSetupStatus, error) {
	if method != "" && method != "browser" && method != "device" {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_INVALID",
			Message:   "Unsupported sign-in method",
			Retryable: false,
		}
	}
	if method == "device" && runtimeKind != "codex" {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_INVALID",
			Message:   "Device code sign-in is only supported for Codex",
			Retryable: false,
		}
	}
	if m.currentDiscoveredStatus(runtimeKind) == "ready" {
		return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}, nil
	}
	if status := m.currentDiscoveredStatus(runtimeKind); (status == "error" || status == "unknown") && m.opts.RefreshDiagnostics != nil {
		refreshCtx, refreshCancel := context.WithTimeout(ctx, 20*time.Second)
		m.opts.RefreshDiagnostics(refreshCtx)
		refreshCancel()
		if m.currentDiscoveredStatus(runtimeKind) == "ready" {
			return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}, nil
		}
	}

	var prevCancel context.CancelFunc
	var prevStop func()
	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "awaiting_oauth" && job.status.AuthURL != "" && (method == "" || job.method == method) {
		current := cloneStatus(job.status)
		m.mu.Unlock()
		return current, nil
	}
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "installing" {
		m.mu.Unlock()
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_BUSY",
			Message:   "Wait for installation to finish before signing in",
			Retryable: true,
		}
	}
	if job := m.jobs[runtimeKind]; job != nil {
		prevCancel = job.cancel
		prevStop = job.stop
		delete(m.jobs, runtimeKind)
	}
	m.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}
	if prevStop != nil {
		prevStop()
	}

	env := m.environment()
	executable, err := m.resolveExecutable(runtimeKind, env)
	if err != nil {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_NOT_INSTALLED",
			Message:   "Install the runtime before signing in",
			Retryable: false,
		}
	}

	loginCtx, cancel := context.WithTimeout(context.Background(), oauthWaitTimeout)
	startCtx, startCancel := context.WithTimeout(ctx, oauthStartBudget)
	defer startCancel()

	starter := m.opts.LoginStarter
	if starter == nil {
		starter = startOAuthFlow
	}
	session, err := starter(loginCtx, runtimeKind, executable, method, env)
	if err != nil {
		cancel()
		if session != nil && session.Stop != nil {
			session.Stop()
		}
		if startCtx.Err() != nil {
			return wire.RuntimeSetupStatus{}, &SetupError{
				Code:      "RUNTIME_LOGIN_TIMEOUT",
				Message:   "Timed out waiting for the OAuth authorization link",
				Retryable: true,
			}
		}
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Could not start web OAuth sign-in: " + truncateMessage(redact.Text(err.Error()), 240),
			Retryable: true,
		}
	}
	effectiveMethod := session.Method
	if effectiveMethod == "" {
		effectiveMethod = method
	}
	if !validAuthURL(runtimeKind, effectiveMethod, session.AuthURL) {
		cancel()
		if session.Stop != nil {
			session.Stop()
		}
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Received an unexpected OAuth authorization URL",
			Retryable: true,
		}
	}

	m.mu.Lock()
	m.gen++
	gen := m.gen
	var acceptsCode *bool
	if session.AcceptsCode {
		v := true
		acceptsCode = &v
	}
	status := wire.RuntimeSetupStatus{
		Runtime:     runtimeKind,
		Phase:       "awaiting_oauth",
		AuthURL:     session.AuthURL,
		UserCode:    session.UserCode,
		AcceptsCode: acceptsCode,
	}
	m.jobs[runtimeKind] = &runtimeJob{
		status:          status,
		method:          effectiveMethod,
		browserCaptured: session.BrowserCaptured,
		cancel:          cancel,
		stop:            session.Stop,
		submitCode:      session.SubmitCode,
		gen:             gen,
	}
	m.mu.Unlock()
	m.emit(status)

	go func() {
		defer cancel()
		defer func() {
			if session.Stop != nil {
				session.Stop()
			}
		}()
		var waitErr error
		if runtimeKind == "antigravity" && m.opts.RefreshDiagnostics != nil && m.opts.CurrentStatus != nil {
			waitErr = m.waitForOAuthWithPolling(loginCtx, runtimeKind, session.Wait, session.Stop)
		} else if session.Wait != nil {
			waitErr = session.Wait()
		}
		if waitErr != nil {
			if loginCtx.Err() == context.Canceled {
				return
			}
			slog.Warn("runtime_setup.login_failed", "runtime", runtimeKind, "error", redact.Text(waitErr.Error()))
			m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
				Runtime: runtimeKind,
				Phase:   "failed",
				Error: &wire.AgentRunnerError{
					Code:      "RUNTIME_LOGIN_FAILED",
					Message:   "Web OAuth sign-in did not complete: " + truncateMessage(redact.Text(waitErr.Error()), 240),
					Retryable: true,
				},
			})
			return
		}
		m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
			Runtime: runtimeKind,
			Phase:   "completing",
		})
		if m.opts.RefreshDiagnostics != nil {
			refreshCtx, refreshCancel := context.WithTimeout(context.Background(), 30*time.Second)
			m.opts.RefreshDiagnostics(refreshCtx)
			refreshCancel()
		}
		if m.opts.CurrentStatus != nil {
			if discovered := m.currentDiscoveredStatus(runtimeKind); discovered == "error" || discovered == "incompatible" {
				m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
					Runtime: runtimeKind,
					Phase:   "failed",
					Error: &wire.AgentRunnerError{
						Code:      "RUNTIME_DIAGNOSTIC_FAILED",
						Message:   "Sign-in completed, but the runtime check did not succeed yet. Try again.",
						Retryable: true,
					},
				})
				return
			}
		}
		m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
			Runtime: runtimeKind,
			Phase:   "ready",
		})
	}()

	return cloneStatus(status), nil
}

func (m *Manager) waitForOAuthWithPolling(
	ctx context.Context,
	runtimeKind string,
	waitFn func() error,
	stopFn func(),
) error {
	waitCh := make(chan error, 1)
	go func() {
		if waitFn == nil {
			waitCh <- nil
			return
		}
		waitCh <- waitFn()
	}()
	ticker := time.NewTicker(antigravityPollEvery)
	defer ticker.Stop()
	for {
		select {
		case err := <-waitCh:
			return err
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			refreshCtx, refreshCancel := context.WithTimeout(ctx, 10*time.Second)
			m.opts.RefreshDiagnostics(refreshCtx)
			refreshCancel()
			if m.currentDiscoveredStatus(runtimeKind) == "ready" {
				if stopFn != nil {
					stopFn()
				}
				return nil
			}
		}
	}
}

func (m *Manager) updateJob(runtimeKind string, gen uint64, status wire.RuntimeSetupStatus) {
	updated := false
	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil && job.gen == gen {
		job.status = cloneStatus(status)
		updated = true
	}
	m.mu.Unlock()
	if updated {
		m.emit(status)
	}
}

func (m *Manager) environment() map[string]string {
	env := map[string]string{}
	if m.opts.ResolveEnvironment != nil {
		for key, value := range m.opts.ResolveEnvironment() {
			env[key] = value
		}
	} else {
		for _, entry := range os.Environ() {
			if key, value, ok := strings.Cut(entry, "="); ok {
				env[key] = value
			}
		}
	}
	if env["HOME"] == "" {
		if home, err := os.UserHomeDir(); err == nil {
			env["HOME"] = home
		}
	}
	return env
}

func envLookupCaseInsensitive(env map[string]string, target string) string {
	if value := env[target]; value != "" {
		return value
	}
	for key, value := range env {
		if strings.EqualFold(key, target) && value != "" {
			return value
		}
	}
	return ""
}

func resolveHomeDir(env map[string]string) string {
	if home := strings.TrimSpace(envLookupCaseInsensitive(env, "HOME")); home != "" {
		return home
	}
	if home := strings.TrimSpace(envLookupCaseInsensitive(env, "USERPROFILE")); home != "" {
		return home
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return strings.TrimSpace(home)
	}
	if current, err := user.Current(); err == nil && strings.TrimSpace(current.HomeDir) != "" {
		return strings.TrimSpace(current.HomeDir)
	}
	return ""
}

func (m *Manager) resolveExecutable(runtimeKind string, env map[string]string) (string, error) {
	if m.opts.CurrentExecutable != nil {
		if candidate := strings.TrimSpace(m.opts.CurrentExecutable(runtimeKind)); candidate != "" {
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
				return candidate, nil
			}
		}
	}
	var discoveryOpts provider.DiscoveryOptions
	if m.opts.ResolveDiscoveryOptions != nil {
		discoveryOpts = m.opts.ResolveDiscoveryOptions()
	} else if m.opts.ResolveConfiguredPaths != nil {
		discoveryOpts.ConfiguredPaths = m.opts.ResolveConfiguredPaths()
	}
	discoveryOpts.Environment = env
	return provider.ResolveExecutable(context.Background(), runtimeKind, discoveryOpts)
}

func runAntigravityUpdater(ctx context.Context, executable string, env map[string]string) error {
	cmd := exec.CommandContext(ctx, executable, "update")
	return runSetupCommand(ctx, cmd, env)
}

func runOfficialInstaller(ctx context.Context, runtimeKind string, env map[string]string) error {
	var cmd *exec.Cmd
	switch runtimeKind {
	case "codex", "pi":
		pkg := "@openai/codex@latest"
		if runtimeKind == "pi" {
			pkg = "@earendil-works/pi-coding-agent@latest"
		}
		if runtime.GOOS == "windows" {
			cmd = exec.CommandContext(ctx, "cmd.exe", "/C", "npm install -g "+pkg)
		} else {
			cmd = exec.CommandContext(ctx, "bash", "-c", "npm install -g "+pkg)
		}
	default:
		scriptURL := officialInstallURL(runtimeKind, runtime.GOOS == "windows")
		if scriptURL == "" {
			return fmt.Errorf("unsupported runtime %q", runtimeKind)
		}
		switch runtime.GOOS {
		case "windows":
			psCommand := fmt.Sprintf("$ErrorActionPreference = 'Stop'; $Global:LASTEXITCODE = 0; irm %s | iex; if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }", scriptURL)
			cmd = exec.CommandContext(ctx, "powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psCommand)
		default:
			cmd = exec.CommandContext(ctx, "bash", "-c", fmt.Sprintf("curl -fsSL %s | bash", scriptURL))
		}
	}
	return runSetupCommand(ctx, cmd, env)
}

func runSetupCommand(ctx context.Context, cmd *exec.Cmd, env map[string]string) error {
	cmd.Env = envList(env)
	if home := resolveHomeDir(env); home != "" {
		cmd.Dir = home
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := process.Run(ctx, cmd, 2*time.Second); err != nil {
		tail := strings.TrimSpace(stderr.String())
		if tail != "" {
			lines := strings.Split(tail, "\n")
			return errors.New(strings.TrimSpace(lines[len(lines)-1]))
		}
		return err
	}
	return nil
}

func officialInstallURL(runtimeKind string, windows bool) string {
	switch runtimeKind {
	case "claude":
		if windows {
			return "https://claude.ai/install.ps1"
		}
		return "https://claude.ai/install.sh"
	case "antigravity":
		if windows {
			return "https://antigravity.google/cli/install.ps1"
		}
		return "https://antigravity.google/cli/install.sh"
	default:
		return ""
	}
}

func cloneStatus(status wire.RuntimeSetupStatus) wire.RuntimeSetupStatus {
	if status.Error != nil {
		copied := *status.Error
		status.Error = &copied
	}
	if status.AcceptsCode != nil {
		copied := *status.AcceptsCode
		status.AcceptsCode = &copied
	}
	if status.Progress != nil {
		copied := *status.Progress
		if status.Progress.Total != nil {
			total := *status.Progress.Total
			copied.Total = &total
		}
		status.Progress = &copied
	}
	return status
}

func envList(env map[string]string) []string {
	entries := make([]string, 0, len(env))
	for key, value := range env {
		entries = append(entries, key+"="+value)
	}
	slices.Sort(entries)
	return entries
}

func truncateMessage(text string, limit int) string {
	runes := []rune(strings.TrimSpace(text))
	if len(runes) <= limit {
		return string(runes)
	}
	return string(runes[:limit])
}
