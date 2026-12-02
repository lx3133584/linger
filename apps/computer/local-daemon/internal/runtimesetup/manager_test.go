package runtimesetup

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestManagerInstallProgressAndWebOAuthLifecycle(t *testing.T) {
	dir := t.TempDir()
	codexBin := filepath.Join(dir, "codex")
	if err := os.WriteFile(codexBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	var discovered atomic.Value
	discovered.Store("not_installed")
	releaseLogin := make(chan struct{})
	var refreshed atomic.Int32
	var eventsMu sync.Mutex
	var events []wire.RuntimeSetupStatus

	manager := New(Options{
		OnEvent: func(status wire.RuntimeSetupStatus) {
			eventsMu.Lock()
			events = append(events, status)
			eventsMu.Unlock()
		},
		ResolveEnvironment: func() map[string]string {
			return map[string]string{"HOME": dir, "PATH": dir}
		},
		ResolveConfiguredPaths: func() map[string]string {
			return map[string]string{"codex": codexBin}
		},
		CurrentStatus: func(string) string {
			return discovered.Load().(string)
		},
		RefreshDiagnostics: func(context.Context) {
			refreshed.Add(1)
		},
		InstallRunner: func(_ context.Context, _ string, _ map[string]string, onProgress func(completed, total int64)) error {
			onProgress(256, 1024)
			onProgress(1024, 1024)
			discovered.Store("authentication_required")
			return nil
		},
		LoginStarter: func(_ context.Context, _ string, _ string, method string, _ map[string]string) (*OAuthSession, error) {
			return &OAuthSession{
				AuthURL:  "https://auth.openai.com/codex/device",
				UserCode: "ABCD-EFGH",
				Method:   "device",
				Wait: func() error {
					<-releaseLogin
					discovered.Store("ready")
					return nil
				},
				Stop: func() {},
			}, nil
		},
	})
	defer manager.Close()

	status, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "install"})
	if err != nil {
		t.Fatalf("install err=%v", err)
	}
	if status.Phase != "installing" {
		t.Fatalf("phase=%q want installing", status.Phase)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, err = manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"})
		if err != nil {
			t.Fatal(err)
		}
		if status.Phase == "installed" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if status.Phase != "installed" {
		t.Fatalf("phase=%q want installed", status.Phase)
	}

	eventsMu.Lock()
	sawProgress := false
	for _, ev := range events {
		if ev.Phase == "installing" && ev.Progress != nil && ev.Progress.Completed == 256 && ev.Progress.Total != nil && *ev.Progress.Total == 1024 {
			sawProgress = true
		}
	}
	eventsMu.Unlock()
	if !sawProgress {
		t.Fatalf("expected progress event in %+v", events)
	}

	loginStatus, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "login", Method: "device"})
	if err != nil {
		t.Fatalf("login err=%v", err)
	}
	if loginStatus.Phase != "awaiting_oauth" || loginStatus.UserCode != "ABCD-EFGH" || loginStatus.AuthURL == "" {
		t.Fatalf("loginStatus=%+v", loginStatus)
	}

	close(releaseLogin)
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, err = manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"})
		if err != nil {
			t.Fatal(err)
		}
		if status.Phase == "ready" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if status.Phase != "ready" {
		t.Fatalf("phase=%q want ready", status.Phase)
	}
	if refreshed.Load() < 2 {
		t.Fatalf("refreshed=%d want >= 2", refreshed.Load())
	}
}

func TestManagerInstallUsesLocalmodelsHarnessAndStreamsProgress(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not available")
	}
	root := t.TempDir()
	harnessRoot := filepath.Join(root, "harness")
	stateDir := filepath.Join(root, "localmodels", "state")
	moduleDir := filepath.Join(root, "kit")
	pkgDir := filepath.Join(moduleDir, "localmodels")
	if err := os.MkdirAll(pkgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	fakeExe := filepath.Join(harnessRoot, "tools", "antigravity", "1.5.20", "agy")
	script := `import json, pathlib, sys
args = sys.argv[1:]
if args[:2] == ["harness", "plan"]:
    rt = args[args.index("--runtime") + 1]
    out = pathlib.Path(args[args.index("--out") + 1])
    doc = {"schema": "localmodels.harness-plan/v1", "id": "b" * 64, "runtime": rt}
    out.write_text(json.dumps(doc), encoding="utf-8")
    print(json.dumps(doc))
    sys.exit(0)
if args[:2] == ["harness", "apply"]:
    plan = json.loads(pathlib.Path(args[2]).read_text(encoding="utf-8"))
    print(json.dumps({"kind": "progress", "unit": "bytes", "completed": 500, "total": 1000}), flush=True)
    exe = pathlib.Path(r"""` + fakeExe + `""")
    exe.parent.mkdir(parents=True, exist_ok=True)
    exe.write_text("#!/bin/sh\n", encoding="utf-8")
    print(json.dumps({"schema": "localmodels.harness-status/v1", "runtimes": [{"runtime": plan["runtime"], "installed": True, "executable": str(exe)}]}), flush=True)
    sys.exit(0)
sys.exit(2)
`
	if err := os.WriteFile(filepath.Join(pkgDir, "__init__.py"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "__main__.py"), []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	var discovered atomic.Value
	discovered.Store("not_installed")
	var progressSeen atomic.Bool

	manager := New(Options{
		Tool: &localmodels.Tool{
			Python:          python,
			ModuleDirectory: moduleDir,
			StateDirectory:  stateDir,
		},
		HarnessRoot: harnessRoot,
		OnEvent: func(status wire.RuntimeSetupStatus) {
			if status.Progress != nil && status.Progress.Completed == 500 && status.Progress.Total != nil && *status.Progress.Total == 1000 {
				progressSeen.Store(true)
			}
		},
		ResolveEnvironment: func() map[string]string {
			return map[string]string{"HOME": root, "PATH": os.Getenv("PATH")}
		},
		CurrentStatus: func(string) string {
			return discovered.Load().(string)
		},
		RefreshDiagnostics: func(context.Context) {
			if _, statErr := os.Stat(fakeExe); statErr == nil {
				discovered.Store("authentication_required")
			}
		},
	})
	defer manager.Close()

	if _, err := manager.Act(context.Background(), ActRequest{Runtime: "antigravity", Action: "install"}); err != nil {
		t.Fatalf("install err=%v", err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		status, err := manager.Act(context.Background(), ActRequest{Runtime: "antigravity", Action: "status"})
		if err != nil {
			t.Fatal(err)
		}
		if status.Phase == "installed" {
			if !progressSeen.Load() {
				t.Fatal("expected byte progress event from localmodels harness apply")
			}
			return
		}
		if status.Phase == "failed" {
			t.Fatalf("unexpected failure: %+v", status.Error)
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("timed out waiting for harness install to finish")
}

func TestManagerSubmitCodeAndCodexMethodSwitch(t *testing.T) {
	dir := t.TempDir()
	claudeBin := filepath.Join(dir, "claude")
	codexBin := filepath.Join(dir, "codex")
	for _, bin := range []string{claudeBin, codexBin} {
		if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}

	var receivedCode atomic.Value
	releaseClaude := make(chan struct{})
	var methodsMu sync.Mutex
	var methods []string

	manager := New(Options{
		ResolveEnvironment: func() map[string]string {
			return map[string]string{"HOME": dir, "PATH": dir}
		},
		ResolveConfiguredPaths: func() map[string]string {
			return map[string]string{"claude": claudeBin, "codex": codexBin}
		},
		CurrentStatus: func(string) string { return "authentication_required" },
		LoginStarter: func(_ context.Context, runtimeKind, _, method string, _ map[string]string) (*OAuthSession, error) {
			if runtimeKind == "claude" {
				return &OAuthSession{
					AuthURL:     "https://claude.com/cai/oauth/authorize?client_id=abc",
					AcceptsCode: true,
					Method:      "browser",
					SubmitCode: func(code string) error {
						receivedCode.Store(code)
						return nil
					},
					Wait: func() error { <-releaseClaude; return nil },
					Stop: func() {},
				}, nil
			}
			methodsMu.Lock()
			methods = append(methods, method)
			methodsMu.Unlock()
			if method == "device" {
				return &OAuthSession{
					AuthURL:  "https://auth.openai.com/codex/device",
					UserCode: "WXYZ-1234",
					Method:   "device",
					Wait:     func() error { <-releaseClaude; return nil },
					Stop:     func() {},
				}, nil
			}
			return &OAuthSession{
				AuthURL: "https://auth.openai.com/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback",
				Method:  "browser",
				Wait:    func() error { <-releaseClaude; return nil },
				Stop:    func() {},
			}, nil
		},
	})
	defer func() {
		close(releaseClaude)
		manager.Close()
	}()

	claudeStatus, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "login"})
	if err != nil || claudeStatus.AcceptsCode == nil || !*claudeStatus.AcceptsCode {
		t.Fatalf("claude login status=%+v err=%v", claudeStatus, err)
	}
	if _, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "submit_code", Code: "bad code with spaces"}); err == nil {
		t.Fatal("expected invalid authorization code to be rejected")
	}
	if _, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "submit_code", Code: "abc_123#state"}); err != nil {
		t.Fatalf("submit_code err=%v", err)
	}
	if got, _ := receivedCode.Load().(string); got != "abc_123#state" {
		t.Fatalf("receivedCode = %q, want abc_123#state", got)
	}

	codexBrowser, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "login", Method: "browser"})
	if err != nil || codexBrowser.UserCode != "" {
		t.Fatalf("codex browser status=%+v err=%v", codexBrowser, err)
	}
	codexDevice, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "login", Method: "device"})
	if err != nil || codexDevice.UserCode != "WXYZ-1234" {
		t.Fatalf("codex device status=%+v err=%v", codexDevice, err)
	}
	methodsMu.Lock()
	defer methodsMu.Unlock()
	if len(methods) != 2 || methods[0] != "browser" || methods[1] != "device" {
		t.Fatalf("methods = %v, want [browser device]", methods)
	}
}

func TestManagerUpdateIncompatibleAntigravityRunsUpdaterWhenKitUnavailable(t *testing.T) {
	dir := t.TempDir()
	agyBin := filepath.Join(dir, "agy")
	if err := os.WriteFile(agyBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	var discovered atomic.Value
	discovered.Store("incompatible")
	var updatedExecutable atomic.Value
	var installCalled atomic.Bool

	manager := New(Options{
		ResolveEnvironment: func() map[string]string {
			return map[string]string{"HOME": dir, "PATH": dir}
		},
		CurrentExecutable: func(runtimeKind string) string {
			if runtimeKind == "antigravity" {
				return agyBin
			}
			return ""
		},
		CurrentStatus: func(string) string {
			return discovered.Load().(string)
		},
		RefreshDiagnostics: func(context.Context) {},
		InstallRunner: func(context.Context, string, map[string]string, func(int64, int64)) error {
			installCalled.Store(true)
			return nil
		},
		UpdateRunner: func(_ context.Context, _ string, executable string, _ map[string]string) error {
			updatedExecutable.Store(executable)
			discovered.Store("ready")
			return nil
		},
	})
	defer manager.Close()

	status, err := manager.Act(context.Background(), ActRequest{Runtime: "antigravity", Action: "install"})
	if err != nil {
		t.Fatalf("install err=%v", err)
	}
	if status.Phase != "installing" {
		t.Fatalf("phase=%q want installing", status.Phase)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, err = manager.Act(context.Background(), ActRequest{Runtime: "antigravity", Action: "status"})
		if err != nil {
			t.Fatal(err)
		}
		if status.Phase == "ready" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if status.Phase != "ready" {
		t.Fatalf("phase=%q want ready", status.Phase)
	}
	if installCalled.Load() {
		t.Fatal("expected Antigravity updater to run instead of fresh install script")
	}
	if got, _ := updatedExecutable.Load().(string); got != agyBin {
		t.Fatalf("updated executable = %q, want %q", got, agyBin)
	}
}

func TestManagerFailsWhenUpdateLeavesRuntimeIncompatible(t *testing.T) {
	var discovered atomic.Value
	discovered.Store("incompatible")

	manager := New(Options{
		CurrentStatus: func(string) string {
			return discovered.Load().(string)
		},
		RefreshDiagnostics: func(context.Context) {},
		InstallRunner: func(context.Context, string, map[string]string, func(int64, int64)) error {
			return nil
		},
	})
	defer manager.Close()

	if _, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "install"}); err != nil {
		t.Fatalf("install err=%v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "status"})
		if err != nil {
			t.Fatal(err)
		}
		if status.Phase == "failed" {
			if status.Error == nil || status.Error.Code != "RUNTIME_UPDATE_FAILED" {
				t.Fatalf("error = %+v, want RUNTIME_UPDATE_FAILED", status.Error)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("expected update that left runtime incompatible to report failed")
}

func TestValidAuthURLRestrictsHostsPathsAndRedirectURI(t *testing.T) {
	cases := []struct {
		runtime string
		method  string
		url     string
		want    bool
	}{
		{"claude", "browser", "https://claude.com/cai/oauth/authorize?client_id=abc", true},
		{"claude", "browser", "https://claude.ai/oauth/authorize", true},
		{"claude", "browser", "https://platform.claude.com/oauth/authorize", true},
		{"claude", "browser", "https://claude.ai/settings", false},
		{"claude", "browser", "http://claude.ai/oauth/authorize", false},
		{"claude", "browser", "https://user:pass@claude.ai/oauth/authorize", false},
		{"claude", "browser", "https://claude.ai:8443/oauth/authorize", false},
		{"claude", "browser", "https://evil.example/claude.ai", false},
		{"codex", "browser", "https://auth.openai.com/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback", true},
		{"codex", "browser", "https://auth.openai.com/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback", true},
		{"codex", "browser", "https://auth.openai.com/oauth/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fevil.example%2Fcb", false},
		{"codex", "browser", "https://auth.openai.com/oauth/authorize?client_id=abc", false},
		{"codex", "browser", "https://auth.openai.com/codex/device", false},
		{"codex", "device", "https://auth.openai.com/codex/device", true},
		{"codex", "", "https://auth.openai.com/codex/device", true},
		{"codex", "device", "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback", false},
		{"codex", "browser", "javascript:alert(1)", false},
		{"codex", "browser", "https://evil.example/openai.com", false},
		{"pi", "browser", "https://auth.openai.com/oauth/authorize", true},
		{"pi", "browser", "https://github.com/login/device", true},
		{"pi", "browser", "https://evil.example/pi", false},
		{"antigravity", "browser", "https://accounts.google.com/o/oauth2/v2/auth", true},
		{"antigravity", "browser", "https://evil.example/google.com", false},
		{"unknown", "browser", "https://auth.openai.com/oauth/authorize", false},
	}
	for _, tc := range cases {
		if got := validAuthURL(tc.runtime, tc.method, tc.url); got != tc.want {
			t.Errorf("validAuthURL(%q, %q, %q) = %v, want %v", tc.runtime, tc.method, tc.url, got, tc.want)
		}
	}
}

func TestManagerRejectsDeviceMethodForNonCodex(t *testing.T) {
	manager := New(Options{})
	defer manager.Close()
	_, err := manager.Act(context.Background(), ActRequest{Runtime: "claude", Action: "login", Method: "device"})
	var setupErr *SetupError
	if !errors.As(err, &setupErr) || setupErr.Code != "RUNTIME_SETUP_INVALID" {
		t.Fatalf("expected RUNTIME_SETUP_INVALID, got %v", err)
	}
}

func TestWindowsBrowserCaptureHookProtectsQuerySeparators(t *testing.T) {
	name, content := browserCaptureHookContent(`C:\Temp\url.txt`, true)
	if name != "capture-browser.cmd" {
		t.Fatalf("name=%q want capture-browser.cmd", name)
	}
	if !strings.Contains(content, "EnableDelayedExpansion") || !strings.Contains(content, `set "URL=%~1"`) || !strings.Contains(content, "echo(!URL!") {
		t.Fatalf("Windows capture hook must use delayed expansion to preserve '&' in OAuth URLs, got:\n%s", content)
	}
}

func TestManagerUpdateActionRunsWhenAlreadyReadyAndPreservesFailure(t *testing.T) {
	t.Run("update runs installer even while ready and resolves ready", func(t *testing.T) {
		ran := false
		refreshed := false
		manager := New(Options{
			CurrentStatus: func(string) string { return "ready" },
			InstallRunner: func(_ context.Context, runtimeKind string, _ map[string]string, onProgress func(int64, int64)) error {
				ran = runtimeKind == "codex"
				onProgress(512, 1024)
				return nil
			},
			RefreshDiagnostics: func(context.Context) { refreshed = true },
		})
		defer manager.Close()

		initial, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "update"})
		if err != nil || initial.Phase != "installing" {
			t.Fatalf("update initial = (%+v, %v), want installing", initial, err)
		}
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			st, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"})
			if err != nil {
				t.Fatal(err)
			}
			if st.Phase == "ready" {
				if !ran || !refreshed {
					t.Fatalf("expected ran=%v refreshed=%v", ran, refreshed)
				}
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("timed out waiting for ready update to finish")
	})

	t.Run("failed update on ready runtime stays visible via status instead of masking as ready", func(t *testing.T) {
		manager := New(Options{
			CurrentStatus: func(string) string { return "ready" },
			InstallRunner: func(context.Context, string, map[string]string, func(int64, int64)) error {
				return errors.New("network unreachable")
			},
		})
		defer manager.Close()

		if _, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "update"}); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			st, err := manager.Act(context.Background(), ActRequest{Runtime: "codex", Action: "status"})
			if err != nil {
				t.Fatal(err)
			}
			if st.Phase == "failed" {
				if st.Error == nil || st.Error.Code != "RUNTIME_UPDATE_FAILED" {
					t.Fatalf("unexpected error = %+v", st.Error)
				}
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("timed out waiting for failed update status")
	})
}
