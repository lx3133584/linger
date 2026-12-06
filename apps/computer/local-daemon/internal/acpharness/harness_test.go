package acpharness

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestForbiddenEnvKeysBlockSystemAndLoaderVariables(t *testing.T) {
	forbidden := []string{
		"PATH",
		"NODE_OPTIONS",
		"NODE_PATH",
		"LD_PRELOAD",
		"LD_LIBRARY_PATH",
		"DYLD_INSERT_LIBRARIES",
		"PYTHONPATH",
		"HOME",
		"SHELL",
		"LINGER_CLI_NODE_PATH",
		"TEAMHUB_CONFIG",
		"RUNNER_GATEWAY_TOKEN",
		"SERVICE_TOKEN",
		"NPM_CONFIG_PREFIX",
		"lowercase_key",
		"1INVALID",
	}
	for _, key := range forbidden {
		if !IsForbiddenEnvKey(key) {
			t.Fatalf("expected %q to be forbidden", key)
		}
	}
	allowed := []string{"DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "CUSTOM_HARNESS_TOKEN"}
	for _, key := range allowed {
		if IsForbiddenEnvKey(key) {
			t.Fatalf("expected %q to be allowed", key)
		}
	}
}

func TestLoadLocalManifestsEnforcesPrivatePermissionsAndReservedIDs(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX file mode check applies on Unix")
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}

	writeManifest := func(name, content string, mode os.FileMode) {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
	}

	writeManifest("valid.yaml", `id: goose-acp
name: Goose ACP
command: goose
args:
  - acp
default_enabled: true
allowed_env:
  - key: GOOSE_API_KEY
    label: Goose API key
    secret: true
`, 0o600)

	// World-readable manifest must be rejected by privatefs.ReadFile.
	writeManifest("public.yaml", `id: world-readable
name: Public Harness
command: goose
`, 0o644)

	// Reserved and built-in IDs must be rejected.
	writeManifest("reserved.yaml", `id: codex
name: Fake Codex
command: codex
`, 0o600)
	writeManifest("builtin-collision.yaml", `id: dsh
name: Fake DSH
command: dsh
`, 0o600)

	// Forbidden env keys and relative traversal commands must be rejected.
	writeManifest("forbidden-env.yaml", `id: bad-env
name: Bad Env
command: goose
allowed_env:
  - key: NODE_OPTIONS
    label: Inject
    secret: false
`, 0o600)
	writeManifest("traversal.yaml", `id: bad-cmd
name: Traversal
command: ../bin/evil
`, 0o600)

	specs := LoadLocalManifests(dir)
	if len(specs) != 1 || specs[0].ID != "goose-acp" || specs[0].Source != "local" {
		t.Fatalf("LoadLocalManifests = %+v, want single goose-acp local spec", specs)
	}

	// Subdirectory plugin bundle matching curated dsh command + args activates builtin dsh with icon.
	dshDir := filepath.Join(dir, "dsh")
	if err := os.MkdirAll(dshDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dshDir, 0o700); err != nil {
		t.Fatal(err)
	}
	dshManifest := filepath.Join(dshDir, "manifest.json")
	if err := os.WriteFile(dshManifest, []byte(`{"id":"dsh","name":"DeepSeek Harness","plugin_version":"0.2.2","command":"dsh","args":["--profile","acp"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dshManifest, 0o600); err != nil {
		t.Fatal(err)
	}
	specsWithDsh := LoadLocalManifests(dir)
	if len(specsWithDsh) != 2 || specsWithDsh[0].ID != "dsh" || specsWithDsh[0].Source != "builtin" || specsWithDsh[0].IconSVG == "" {
		t.Fatalf("expected curated dsh + goose-acp, got %+v", specsWithDsh)
	}
}

func TestSanitizeIconSVGBlocksScriptsAndExternalReferences(t *testing.T) {
	if SanitizeIconSVG(DeepSeekIconSVG) == "" {
		t.Fatal("expected DeepSeekIconSVG to pass sanitization")
	}
	malicious := []string{
		`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><path d="M0 0"/></svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
		`<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg><title>&xxe;</title></svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/track.png"/></svg>`,
		`<svg xmlns="http://www.w3.org/2000/svg"><path style="fill:url(https://evil.example/x)"/></svg>`,
		`<div>not an svg</div>`,
	}
	for _, raw := range malicious {
		if got := SanitizeIconSVG(raw); got != "" {
			t.Fatalf("expected malicious SVG %q to be rejected, got %q", raw, got)
		}
	}
}

func TestManagerConfigurePersistsPrivateStoreProbesAndIsolatesHarnessEnv(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script fake ACP server uses POSIX sh")
	}
	stateDir := t.TempDir()
	harnessesDir := t.TempDir()
	binDir := t.TempDir()
	if err := os.Chmod(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(harnessesDir, 0o700); err != nil {
		t.Fatal(err)
	}

	fakeCLI := filepath.Join(binDir, "alpha-acp")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "alpha-acp 1.2.3"
  exit 0
fi
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"resume":{},"list":{}}}}}\n'
      ;;
    *'"session/new"'*)
      if [ -z "$ALPHA_API_KEY" ] || [ "$ALPHA_API_KEY" = "bad-key" ]; then
        printf '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Authentication required"}}\n'
      else
        printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"sess-1","configOptions":[{"id":"model","currentValue":"alpha-fast","options":[{"value":"alpha-fast","name":"Alpha Fast"},{"value":"alpha-pro","name":"Alpha Pro"}]},{"id":"thought_level","currentValue":"medium","options":[{"value":"low","name":"Low"},{"value":"medium","name":"Medium"},{"value":"high","name":"High"}]}]}}\n'
      fi
      exit 0
      ;;
  esac
done
`
	if err := os.WriteFile(fakeCLI, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	writeLocal := func(file, body string) {
		p := filepath.Join(harnessesDir, file)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(p, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeLocal("alpha.yaml", `id: alpha
name: Alpha Harness
command: alpha-acp
args: ["--acp"]
default_enabled: true
allowed_env:
  - key: ALPHA_API_KEY
    label: Alpha API key
    secret: true
    required: true
  - key: ALPHA_BASE_URL
    label: Alpha Base URL
    secret: false
`)
	writeLocal("beta.yaml", `id: beta
name: Beta Harness
command: alpha-acp
args: ["--acp"]
default_enabled: true
allowed_env:
  - key: BETA_SECRET
    label: Beta Secret
    secret: true
`)

	baseEnv := map[string]string{
		"PATH": binDir + string(os.PathListSeparator) + "/usr/bin:/bin",
		"HOME": stateDir,
	}
	changed := 0
	mgr := NewManager(Options{
		StateDirectory:     stateDir,
		HarnessesDirectory: harnessesDir,
		TempBase:           stateDir,
		Environment:        func() map[string]string { return baseEnv },
		OnChanged:          func(context.Context) { changed++ },
	})

	// Unverified local plugins are blocked from spawning child processes until AllowUnverified is enabled.
	gatedAgg := mgr.Discover(t.Context(), baseEnv)
	if gatedAgg.AllowUnverified == nil || *gatedAgg.AllowUnverified {
		t.Fatalf("expected AllowUnverified=false by default, got %+v", gatedAgg.AllowUnverified)
	}
	if _, ok := mgr.ResolveModelExecution("alpha/alpha-fast", baseEnv); ok {
		t.Fatal("expected unverified local plugin execution to be blocked before AllowUnverified")
	}
	_, err := mgr.Configure(t.Context(), ConfigureInput{
		HarnessID:  "alpha",
		EnvEntries: []wire.AcpHarnessEnvEntry{{Key: "ALPHA_API_KEY", Value: "sk-live-alpha"}},
	})
	var harnessErr *HarnessError
	if !errors.As(err, &harnessErr) || harnessErr.Code != CodeProbeFailed {
		t.Fatalf("expected CodeProbeFailed while AllowUnverified is false, got %v", err)
	}

	allowTrue := true
	policyDiag, err := mgr.Configure(t.Context(), ConfigureInput{
		HarnessID:       LocalPolicyHarnessID,
		AllowUnverified: &allowTrue,
	})
	if err != nil || policyDiag.AllowUnverified == nil || !*policyDiag.AllowUnverified {
		t.Fatalf("enable AllowUnverified failed: diag=%+v err=%v", policyDiag, err)
	}

	// Unallowed key must be refused before touching disk.
	_, err = mgr.Configure(t.Context(), ConfigureInput{
		HarnessID:  "alpha",
		EnvEntries: []wire.AcpHarnessEnvEntry{{Key: "UNDECLARED_KEY", Value: "secret"}},
	})
	if !errors.As(err, &harnessErr) || harnessErr.Code != CodeInvalidConfig {
		t.Fatalf("expected CodeInvalidConfig for undeclared key, got %v", err)
	}

	// Non-HTTP URL on *_URL key must be refused.
	_, err = mgr.Configure(t.Context(), ConfigureInput{
		HarnessID:  "alpha",
		EnvEntries: []wire.AcpHarnessEnvEntry{{Key: "ALPHA_BASE_URL", Value: "file:///etc/passwd"}},
	})
	if !errors.As(err, &harnessErr) || harnessErr.Code != CodeInvalidConfig {
		t.Fatalf("expected CodeInvalidConfig for non-HTTP URL, got %v", err)
	}

	// Bad credentials rejected by live probe must return CodeAuthFailed without saving.
	_, err = mgr.Configure(t.Context(), ConfigureInput{
		HarnessID:  "alpha",
		EnvEntries: []wire.AcpHarnessEnvEntry{{Key: "ALPHA_API_KEY", Value: "bad-key"}},
	})
	if !errors.As(err, &harnessErr) || harnessErr.Code != CodeAuthFailed {
		t.Fatalf("expected CodeAuthFailed for rejected key, got %v", err)
	}

	// Valid credentials succeed, persist 0600 store, and return redacted keys + namespaced models.
	enabled := true
	diag, err := mgr.Configure(t.Context(), ConfigureInput{
		HarnessID: "alpha",
		Enabled:   &enabled,
		EnvEntries: []wire.AcpHarnessEnvEntry{
			{Key: "ALPHA_API_KEY", Value: "sk-live-alpha"},
			{Key: "ALPHA_BASE_URL", Value: "https://api.example.com/"},
		},
	})
	if err != nil {
		t.Fatalf("Configure valid key failed: %v", err)
	}
	if diag.Status != "ready" || diag.Version != "alpha-acp 1.2.3" || len(diag.Models) != 2 {
		t.Fatalf("unexpected diagnostic: %+v", diag)
	}
	if diag.Models[0].ID != "alpha/alpha-fast" || !slices.Equal(diag.Models[0].AllowedReasoningEffort, []string{"low", "medium", "high"}) {
		t.Fatalf("unexpected model catalog: %+v", diag.Models)
	}
	if !slices.Equal(diag.ConfiguredEnvKeys, []string{"ALPHA_API_KEY", "ALPHA_BASE_URL"}) {
		t.Fatalf("unexpected configured_env_keys: %v", diag.ConfiguredEnvKeys)
	}
	if changed != 2 {
		t.Fatalf("OnChanged count = %d, want 2", changed)
	}

	info, err := os.Stat(filepath.Join(stateDir, storeFileName))
	if err != nil {
		t.Fatalf("stat store file: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("store file mode = %o, want 0600", info.Mode().Perm())
	}

	// Configure beta with its own secret and verify strict per-harness env isolation.
	if _, err := mgr.Configure(t.Context(), ConfigureInput{
		HarnessID:  "beta",
		Enabled:    &enabled,
		EnvEntries: []wire.AcpHarnessEnvEntry{{Key: "BETA_SECRET", Value: "beta-only-secret"}},
	}); err != nil && (!errors.As(err, &harnessErr) || harnessErr.Code != CodeAuthFailed) {
		t.Fatalf("unexpected error configuring beta: %v", err)
	}

	agg := mgr.Discover(t.Context(), baseEnv)
	if agg.Type != "acp" || agg.Status != "ready" || len(agg.Models) != 2 {
		t.Fatalf("Discover aggregate = %+v", agg)
	}

	execSpec, ok := mgr.ResolveModelExecution("alpha/alpha-pro", baseEnv)
	if !ok {
		t.Fatal("ResolveModelExecution(alpha/alpha-pro) returned false")
	}
	if execSpec.HarnessID != "alpha" || execSpec.RawModel != "alpha-pro" || !slices.Equal(execSpec.LaunchArgs, []string{"--acp"}) {
		t.Fatalf("unexpected Execution: %+v", execSpec)
	}
	if execSpec.Environment["ALPHA_API_KEY"] != "sk-live-alpha" || execSpec.Environment["ALPHA_BASE_URL"] != "https://api.example.com" {
		t.Fatalf("alpha env missing expected values: %+v", execSpec.Environment)
	}
	if _, leaked := execSpec.Environment["BETA_SECRET"]; leaked {
		t.Fatal("BETA_SECRET leaked into alpha execution environment")
	}

	// Uninstalling alpha removes its manifest and persisted state.
	uninstallDiag, err := mgr.Configure(t.Context(), ConfigureInput{
		HarnessID: "alpha",
		Uninstall: true,
	})
	if err != nil || uninstallDiag.Uninstalled == nil || !*uninstallDiag.Uninstalled {
		t.Fatalf("Uninstall alpha failed: diag=%+v err=%v", uninstallDiag, err)
	}
	if _, statErr := os.Stat(filepath.Join(harnessesDir, "alpha.yaml")); !os.IsNotExist(statErr) {
		t.Fatalf("expected alpha.yaml to be deleted on uninstall, statErr=%v", statErr)
	}
	if _, ok := mgr.ResolveModelExecution("alpha/alpha-pro", baseEnv); ok {
		t.Fatal("ResolveModelExecution succeeded after uninstall")
	}
}

func TestManagedPluginRuntimeDirectoryResolution(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub used for fake ACP CLI")
	}
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	harnessesDir := filepath.Join(root, "harnesses")
	emptyPathDir := filepath.Join(root, "empty-bin")
	toolsBinDir := filepath.Join(root, "tools-bin")
	for _, d := range []string{stateDir, harnessesDir, emptyPathDir, toolsBinDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	fakeNode := filepath.Join(toolsBinDir, "node")
	if err := os.WriteFile(fakeNode, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	dshDir := filepath.Join(harnessesDir, "dsh")
	dshBinDir := filepath.Join(dshDir, "runtime", "node_modules", ".bin")
	if err := os.MkdirAll(dshBinDir, 0o700); err != nil {
		t.Fatal(err)
	}
	manifestJSON := `{
  "id": "dsh",
  "name": "DeepSeek Harness",
  "plugin_version": "0.2.2",
  "command": "dsh",
  "args": ["--profile", "acp"],
  "npm_package": "@deepseek-ai/dsh@0.2.2-rc.5"
}`
	if err := os.WriteFile(filepath.Join(dshDir, "manifest.json"), []byte(manifestJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dshDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(dshDir, "manifest.json"), 0o600); err != nil {
		t.Fatal(err)
	}

	dshScript := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "0.2.2-rc.5"
  exit 0
fi
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n'
      ;;
    *'"session/new"'*)
      if [ "$DEEPSEEK_API_KEY" = "sk-dsh-ok" ]; then
        printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"sess-dsh","configOptions":[{"id":"model","currentValue":"deepseek-chat","options":[{"value":"deepseek-chat","name":"DeepSeek Chat"}]}]}}\n'
      else
        printf '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Authentication required"}}\n'
      fi
      exit 0
      ;;
  esac
done
`
	if err := os.WriteFile(filepath.Join(dshBinDir, "dsh"), []byte(dshScript), 0o755); err != nil {
		t.Fatal(err)
	}

	baseEnv := map[string]string{
		"HOME":                   root,
		"PATH":                   emptyPathDir + string(os.PathListSeparator) + "/usr/bin:/bin",
		"LINGER_TOOLS_NODE_PATH": fakeNode,
	}
	mgr := NewManager(Options{
		StateDirectory:     stateDir,
		HarnessesDirectory: harnessesDir,
		TempBase:           root,
		Environment:        func() map[string]string { return baseEnv },
	})

	initial := mgr.Discover(t.Context(), baseEnv)
	if initial.Status != "authentication_required" || len(initial.Harnesses) != 1 || !initial.Harnesses[0].Installed {
		t.Fatalf("expected managed runtime to be installed & authentication_required, got %+v", initial)
	}

	enabled := true
	diag, err := mgr.Configure(t.Context(), ConfigureInput{
		HarnessID:  "dsh",
		Enabled:    &enabled,
		EnvEntries: []wire.AcpHarnessEnvEntry{{Key: "DEEPSEEK_API_KEY", Value: "sk-dsh-ok"}},
	})
	if err != nil {
		t.Fatalf("Configure dsh failed: %v", err)
	}
	if diag.Status != "ready" || len(diag.Models) != 1 || diag.Models[0].ID != "dsh/deepseek-chat" {
		t.Fatalf("unexpected dsh diagnostic: %+v", diag)
	}

	execSpec, ok := mgr.ResolveModelExecution("dsh/deepseek-chat", baseEnv)
	if !ok {
		t.Fatal("ResolveModelExecution(dsh/deepseek-chat) returned false")
	}
	if !slices.Contains(filepath.SplitList(execSpec.Environment["PATH"]), toolsBinDir) {
		t.Fatalf("expected tools node dir %q in PATH, got %q", toolsBinDir, execSpec.Environment["PATH"])
	}
}
