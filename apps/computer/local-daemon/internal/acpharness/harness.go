// Package acpharness manages locally trusted external ACP 1.0 CLI harnesses
// (built-in curated specs such as `dsh` plus owner-only local manifests in
// `~/.linger/harnesses/`) and persists owner-configured business credentials
// in `<state_directory>/acp-harnesses.json` via `privatefs`. Executable
// commands and arguments never arrive over the network.
package acpharness

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"gopkg.in/yaml.v3"
)

const (
	storeSchema           = "linger.acp-harnesses/v1"
	storeFileName         = "acp-harnesses.json"
	maxManifestBytes      = 64 * 1024
	maxStoreBytes         = 256 * 1024
	maxEnvValueBytes      = 4096
	defaultProbeTimeout   = 15 * time.Second
	defaultVersionTimeout = 3 * time.Second
)

// Structured refusal codes returned by Manager.Configure.
const (
	CodeNotFound      = "ACP_HARNESS_NOT_FOUND"
	CodeInvalidConfig = "ACP_HARNESS_INVALID_CONFIG"
	CodeAuthFailed    = "ACP_HARNESS_AUTH_FAILED"
	CodeProbeFailed   = "ACP_HARNESS_PROBE_FAILED"
)

var (
	harnessIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
	envKeyPattern    = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)
	reservedIDs      = map[string]bool{
		"codex":       true,
		"claude":      true,
		"pi":          true,
		"antigravity": true,
		"acp":         true,
	}
	forbiddenExactEnvKeys = map[string]bool{
		"PATH":                   true,
		"HOME":                   true,
		"USERPROFILE":            true,
		"SHELL":                  true,
		"COMSPEC":                true,
		"PWD":                    true,
		"TMPDIR":                 true,
		"TMP":                    true,
		"TEMP":                   true,
		"NODE_OPTIONS":           true,
		"NODE_PATH":              true,
		"NODE_EXTRA_CA_CERTS":    true,
		"NODE_REDIRECT_WARNINGS": true,
		"PYTHONPATH":             true,
		"PYTHONHOME":             true,
		"PYTHONSTARTUP":          true,
		"PERL5OPT":               true,
		"RUBYOPT":                true,
		"BASH_ENV":               true,
		"ENV":                    true,
		"ZDOTDIR":                true,
		"IFS":                    true,
		"CDPATH":                 true,
		"SSL_CERT_FILE":          true,
		"SSL_CERT_DIR":           true,
		"CURL_CA_BUNDLE":         true,
		"REQUESTS_CA_BUNDLE":     true,
		"GIT_SSH":                true,
		"GIT_SSH_COMMAND":        true,
		"GIT_EXEC_PATH":          true,
		"SERVICE_TOKEN":          true,
	}
	forbiddenEnvPrefixes = []string{
		"LD_",
		"DYLD_",
		"LINGER_",
		"TEAMHUB_",
		"RUNNER_GATEWAY_",
		"MIRROR_",
		"ELECTRON_",
		"UV_",
		"NPM_CONFIG_",
	}
)

// HarnessError is a structured refusal from an ACP harness configuration call.
type HarnessError struct {
	Code      string
	Message   string
	Retryable bool
}

func (e *HarnessError) Error() string { return e.Message }

// EnvKeySpec describes one allowlisted business environment variable declared
// by a trusted local harness definition.
type EnvKeySpec struct {
	Key         string `json:"key" yaml:"key"`
	Label       string `json:"label" yaml:"label"`
	Secret      bool   `json:"secret" yaml:"secret"`
	Required    bool   `json:"required,omitempty" yaml:"required,omitempty"`
	Placeholder string `json:"placeholder,omitempty" yaml:"placeholder,omitempty"`
}

// Spec is a locally trusted executable ACP 1.0 harness definition.
type Spec struct {
	ID                 string                           `json:"id" yaml:"id"`
	Name               string                           `json:"name" yaml:"name"`
	Description        string                           `json:"description,omitempty" yaml:"description,omitempty"`
	Source             string                           `json:"-" yaml:"-"`
	Command            string                           `json:"command" yaml:"command"`
	Args               []string                         `json:"args,omitempty" yaml:"args,omitempty"`
	InstallHint        string                           `json:"install_hint,omitempty" yaml:"install_hint,omitempty"`
	DocsURL            string                           `json:"docs_url,omitempty" yaml:"docs_url,omitempty"`
	DefaultEnabled     bool                             `json:"default_enabled,omitempty" yaml:"default_enabled,omitempty"`
	AllowedEnv         []EnvKeySpec                     `json:"allowed_env,omitempty" yaml:"allowed_env,omitempty"`
	RequireLabeled     bool                             `json:"-" yaml:"-"`
	HasLocalCredential func(env map[string]string) bool `json:"-" yaml:"-"`
}

// Execution holds the locally resolved binary, fixed argv, isolated environment,
// and raw model ID for one ACP turn.
type Execution struct {
	HarnessID      string
	HarnessName    string
	ExecutablePath string
	EntryPath      string
	LaunchArgs     []string
	Environment    map[string]string
	RawModel       string
}

// ConfigureInput carries an owner's data-only update for one harness.
type ConfigureInput struct {
	HarnessID    string
	Enabled      *bool
	EnvEntries   []wire.AcpHarnessEnvEntry
	ClearEnvKeys []string
}

type storedState struct {
	Schema    string                        `json:"schema"`
	Harnesses map[string]storedHarnessEntry `json:"harnesses"`
}

type storedHarnessEntry struct {
	Enabled *bool             `json:"enabled,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
}

type probeCacheKey struct {
	harnessID  string
	executable string
	modUnixNs  int64
	envDigest  string
}

type cachedProbe struct {
	version string
	status  string
	models  []provider.RuntimeModel
	errCode string
	errMsg  string
}

// Options configures an ACP harness Manager.
type Options struct {
	StateDirectory     string
	HarnessesDirectory string
	TempBase           string
	Environment        func() map[string]string
	ProbeTimeout       time.Duration
	OnChanged          func(context.Context)
}

// Manager discovers locally trusted ACP 1.0 harnesses, persists owner-supplied
// business keys via `privatefs`, and resolves per-model execution profiles.
type Manager struct {
	stateDir     string
	harnessesDir string
	tempBase     string
	baseEnvFn    func() map[string]string
	probeTimeout time.Duration
	onChanged    func(context.Context)

	writeMu sync.Mutex
	cacheMu sync.Mutex
	cache   map[probeCacheKey]cachedProbe
	active  map[string]resolvedHarness
}

type resolvedHarness struct {
	spec           Spec
	enabled        bool
	installed      bool
	executablePath string
	entryPath      string
	env            map[string]string
	diagnostic     wire.AcpHarnessDiagnostic
}

// NewManager constructs an ACP harness Manager rooted at opts.StateDirectory.
func NewManager(opts Options) *Manager {
	timeout := opts.ProbeTimeout
	if timeout <= 0 {
		timeout = defaultProbeTimeout
	}
	harnessesDir := strings.TrimSpace(opts.HarnessesDirectory)
	if harnessesDir == "" && opts.Environment != nil {
		env := opts.Environment()
		home := strings.TrimSpace(env["HOME"])
		if home == "" {
			home = strings.TrimSpace(env["USERPROFILE"])
		}
		if filepath.IsAbs(home) {
			harnessesDir = filepath.Join(home, ".linger", "harnesses")
		}
	}
	return &Manager{
		stateDir:     strings.TrimSpace(opts.StateDirectory),
		harnessesDir: harnessesDir,
		tempBase:     strings.TrimSpace(opts.TempBase),
		baseEnvFn:    opts.Environment,
		probeTimeout: timeout,
		onChanged:    opts.OnChanged,
		cache:        map[probeCacheKey]cachedProbe{},
		active:       map[string]resolvedHarness{},
	}
}

// IsForbiddenEnvKey reports whether key is malformed or reserved by the OS,
// runtime loader, or Linger control plane.
func IsForbiddenEnvKey(key string) bool {
	if !envKeyPattern.MatchString(key) {
		return true
	}
	if forbiddenExactEnvKeys[key] {
		return true
	}
	for _, prefix := range forbiddenEnvPrefixes {
		if strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}

// BuiltinSpecs returns the curated ACP 1.0 CLI catalog compiled into the Daemon.
func BuiltinSpecs() []Spec {
	return []Spec{
		{
			ID:             "dsh",
			Name:           "DeepSeek Harness",
			Description:    "DeepSeek official ACP 1.0 coding agent CLI",
			Source:         "builtin",
			Command:        "dsh",
			Args:           []string{"--profile", "acp"},
			InstallHint:    "npm install -g @deepseek-ai/dsh",
			DocsURL:        "https://platform.deepseek.com/api_keys",
			DefaultEnabled: true,
			RequireLabeled: true,
			AllowedEnv: []EnvKeySpec{
				{
					Key:         "DEEPSEEK_API_KEY",
					Label:       "DeepSeek API key",
					Secret:      true,
					Required:    true,
					Placeholder: "sk-...",
				},
				{
					Key:         "DEEPSEEK_BASE_URL",
					Label:       "Custom base URL",
					Secret:      false,
					Required:    false,
					Placeholder: "https://api.deepseek.com",
				},
			},
			HasLocalCredential: dshHasLocalCredential,
		},
	}
}

func dshHasLocalCredential(env map[string]string) bool {
	home := strings.TrimSpace(env["HOME"])
	if home == "" {
		home = strings.TrimSpace(env["USERPROFILE"])
	}
	if !filepath.IsAbs(home) {
		return false
	}
	info, err := os.Stat(filepath.Join(home, ".dsh", ".credentials.yaml"))
	return err == nil && info.Mode().IsRegular() && info.Size() > 0
}

func specHasConfiguredCredential(spec Spec, env map[string]string) bool {
	hasRequiredSpec := false
	for _, item := range spec.AllowedEnv {
		if !item.Required {
			continue
		}
		hasRequiredSpec = true
		if strings.TrimSpace(env[item.Key]) != "" {
			return true
		}
	}
	if spec.HasLocalCredential != nil {
		return spec.HasLocalCredential(env)
	}
	return !hasRequiredSpec
}

func specHasCustomURL(spec Spec, env map[string]string) bool {
	for _, item := range spec.AllowedEnv {
		if strings.HasSuffix(item.Key, "_URL") && strings.TrimSpace(env[item.Key]) != "" {
			return true
		}
	}
	return false
}

// LoadLocalManifests reads owner-only (`0600`) harness manifests from dir.
// Invalid, non-private, or colliding files are logged and skipped.
func LoadLocalManifests(dir string) []Spec {
	if strings.TrimSpace(dir) == "" || !filepath.IsAbs(dir) {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	builtins := map[string]bool{}
	for _, b := range BuiltinSpecs() {
		builtins[b.ID] = true
	}
	seen := map[string]bool{}
	var out []Spec
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		ext := strings.ToLower(filepath.Ext(entry.Name()))
		if ext != ".yaml" && ext != ".yml" && ext != ".json" {
			continue
		}
		fullPath := filepath.Join(dir, entry.Name())
		data, readErr := privatefs.ReadFile(fullPath, maxManifestBytes)
		if readErr != nil {
			slog.Warn("acp_harness.manifest_rejected", "path", fullPath, "reason", "not_private_or_unreadable")
			continue
		}
		var spec Spec
		if err := yaml.Unmarshal(data, &spec); err != nil {
			slog.Warn("acp_harness.manifest_rejected", "path", fullPath, "reason", "invalid_syntax")
			continue
		}
		normalized, valid := normalizeLocalSpec(spec, builtins, seen)
		if !valid {
			slog.Warn("acp_harness.manifest_rejected", "path", fullPath, "id", spec.ID, "reason", "invalid_fields")
			continue
		}
		seen[normalized.ID] = true
		out = append(out, normalized)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func normalizeLocalSpec(spec Spec, builtins, seen map[string]bool) (Spec, bool) {
	spec.ID = strings.TrimSpace(spec.ID)
	spec.Name = strings.TrimSpace(spec.Name)
	spec.Description = clipString(strings.TrimSpace(spec.Description), 280)
	spec.Command = strings.TrimSpace(spec.Command)
	spec.InstallHint = clipString(strings.TrimSpace(spec.InstallHint), 240)
	spec.DocsURL = clipString(strings.TrimSpace(spec.DocsURL), 512)
	if !harnessIDPattern.MatchString(spec.ID) || reservedIDs[spec.ID] || builtins[spec.ID] || seen[spec.ID] {
		return Spec{}, false
	}
	if spec.Name == "" || len(spec.Name) > 120 || spec.Command == "" || strings.ContainsRune(spec.Command, '\x00') {
		return Spec{}, false
	}
	// Command must be either a bare executable name (resolved on PATH) or an
	// explicit absolute path; relative paths with directory traversal are refused.
	if !filepath.IsAbs(spec.Command) && (strings.ContainsRune(spec.Command, '/') || strings.ContainsRune(spec.Command, '\\')) {
		return Spec{}, false
	}
	if len(spec.Args) > 16 || len(spec.AllowedEnv) > 16 {
		return Spec{}, false
	}
	for _, arg := range spec.Args {
		if strings.ContainsRune(arg, '\x00') || len(arg) > 512 {
			return Spec{}, false
		}
	}
	if spec.DocsURL != "" {
		if _, err := validateHTTPURL(spec.DocsURL); err != nil {
			return Spec{}, false
		}
	}
	envSeen := map[string]bool{}
	cleanedEnv := make([]EnvKeySpec, 0, len(spec.AllowedEnv))
	for _, item := range spec.AllowedEnv {
		item.Key = strings.TrimSpace(item.Key)
		item.Label = strings.TrimSpace(item.Label)
		item.Placeholder = clipString(strings.TrimSpace(item.Placeholder), 160)
		if IsForbiddenEnvKey(item.Key) || envSeen[item.Key] || item.Label == "" || len(item.Label) > 120 {
			return Spec{}, false
		}
		envSeen[item.Key] = true
		cleanedEnv = append(cleanedEnv, item)
	}
	spec.AllowedEnv = cleanedEnv
	spec.Source = "local"
	return spec, true
}

func validateHTTPURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 2048 || strings.Contains(trimmed, "#") {
		return "", errors.New("URL is invalid")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" {
		return "", errors.New("URL must be an http or https origin/path without credentials or query parameters")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", errors.New("URL scheme must be http or https")
	}
	return strings.TrimRight(trimmed, "/"), nil
}

func validateEnvValue(spec EnvKeySpec, raw string) (string, error) {
	if strings.ContainsRune(raw, '\x00') || len(raw) > maxEnvValueBytes {
		return "", &HarnessError{Code: CodeInvalidConfig, Message: fmt.Sprintf("%s exceeds the allowed length or contains invalid characters.", spec.Key)}
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if strings.HasSuffix(spec.Key, "_URL") {
		cleaned, err := validateHTTPURL(trimmed)
		if err != nil {
			return "", &HarnessError{Code: CodeInvalidConfig, Message: fmt.Sprintf("%s must be a valid http or https URL.", spec.Key)}
		}
		return cleaned, nil
	}
	return trimmed, nil
}

func (m *Manager) storePath() string {
	if m.stateDir == "" {
		return ""
	}
	return filepath.Join(m.stateDir, storeFileName)
}

func (m *Manager) readStore() storedState {
	path := m.storePath()
	if path == "" {
		return storedState{Schema: storeSchema, Harnesses: map[string]storedHarnessEntry{}}
	}
	data, err := privatefs.ReadFile(path, maxStoreBytes)
	if err != nil {
		return storedState{Schema: storeSchema, Harnesses: map[string]storedHarnessEntry{}}
	}
	var state storedState
	if json.Unmarshal(data, &state) != nil || state.Harnesses == nil {
		return storedState{Schema: storeSchema, Harnesses: map[string]storedHarnessEntry{}}
	}
	return state
}

func (m *Manager) writeStore(state storedState) error {
	path := m.storePath()
	if path == "" {
		return &HarnessError{Code: CodeProbeFailed, Message: "Computer state directory is not configured."}
	}
	state.Schema = storeSchema
	if state.Harnesses == nil {
		state.Harnesses = map[string]storedHarnessEntry{}
	}
	encoded, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return privatefs.WriteFile(path, encoded, false)
}

func (m *Manager) allSpecs() []Spec {
	specs := BuiltinSpecs()
	specs = append(specs, LoadLocalManifests(m.harnessesDir)...)
	return specs
}

func (m *Manager) baseEnvironment() map[string]string {
	if m.baseEnvFn != nil {
		if env := m.baseEnvFn(); env != nil {
			return maps.Clone(env)
		}
	}
	out := map[string]string{}
	for _, entry := range os.Environ() {
		if k, v, ok := strings.Cut(entry, "="); ok {
			out[k] = v
		}
	}
	return out
}

// SplitModelID splits a namespaced `<harnessID>/<rawModelID>` model identifier.
func SplitModelID(model string) (harnessID, rawModel string, ok bool) {
	h, r, found := strings.Cut(strings.TrimSpace(model), "/")
	if !found || !harnessIDPattern.MatchString(h) || strings.TrimSpace(r) == "" {
		return "", "", false
	}
	return h, strings.TrimSpace(r), true
}

// ResolveModelExecution resolves the trusted binary, argv, isolated environment,
// and raw model ID for a namespaced `<harnessID>/<rawModelID>` model (or the
// default ready harness when model is empty or `"acp-default"`).
func (m *Manager) ResolveModelExecution(model string, baseEnv map[string]string) (Execution, bool) {
	if m == nil {
		return Execution{}, false
	}
	m.cacheMu.Lock()
	activeSnapshot := maps.Clone(m.active)
	m.cacheMu.Unlock()

	trimmed := strings.TrimSpace(model)
	var chosen resolvedHarness
	var rawModel string
	if trimmed == "" || trimmed == "acp-default" {
		ids := make([]string, 0, len(activeSnapshot))
		for id := range activeSnapshot {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		found := false
		for _, id := range ids {
			item := activeSnapshot[id]
			if item.enabled && item.installed && item.diagnostic.Status == "ready" && len(item.diagnostic.Models) > 0 {
				chosen = item
				_, rawModel, _ = SplitModelID(item.diagnostic.Models[0].ID)
				for _, dm := range item.diagnostic.Models {
					if dm.IsDefault != nil && *dm.IsDefault {
						_, rawModel, _ = SplitModelID(dm.ID)
						break
					}
				}
				found = true
				break
			}
		}
		if !found {
			return Execution{}, false
		}
	} else {
		harnessID, parsedModel, ok := SplitModelID(trimmed)
		if !ok {
			return Execution{}, false
		}
		item, exists := activeSnapshot[harnessID]
		if !exists || !item.enabled || !item.installed || item.executablePath == "" {
			return Execution{}, false
		}
		chosen = item
		rawModel = parsedModel
	}

	env := maps.Clone(baseEnv)
	if env == nil {
		env = map[string]string{}
	}
	for k, v := range chosen.env {
		if !IsForbiddenEnvKey(k) && v != "" {
			env[k] = v
		}
	}
	return Execution{
		HarnessID:      chosen.spec.ID,
		HarnessName:    chosen.spec.Name,
		ExecutablePath: chosen.executablePath,
		EntryPath:      chosen.entryPath,
		LaunchArgs:     slices.Clone(chosen.spec.Args),
		Environment:    env,
		RawModel:       rawModel,
	}, true
}

// Configure updates the persisted `enabled` flag and allowlisted `env` keys for
// one trusted harness on this Computer, probes its live ACP catalog when
// enabled and installed, and returns its redacted diagnostic view.
func (m *Manager) Configure(ctx context.Context, input ConfigureInput) (wire.AcpHarnessDiagnostic, error) {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()

	harnessID := strings.TrimSpace(input.HarnessID)
	if !harnessIDPattern.MatchString(harnessID) {
		return wire.AcpHarnessDiagnostic{}, &HarnessError{Code: CodeInvalidConfig, Message: "Harness ID is invalid."}
	}
	var target *Spec
	for _, spec := range m.allSpecs() {
		if spec.ID == harnessID {
			s := spec
			target = &s
			break
		}
	}
	if target == nil {
		return wire.AcpHarnessDiagnostic{}, &HarnessError{Code: CodeNotFound, Message: fmt.Sprintf("ACP harness %q is not registered on this Computer.", harnessID)}
	}

	allowedByKey := make(map[string]EnvKeySpec, len(target.AllowedEnv))
	for _, item := range target.AllowedEnv {
		allowedByKey[item.Key] = item
	}
	for _, entry := range input.EnvEntries {
		key := strings.TrimSpace(entry.Key)
		if IsForbiddenEnvKey(key) {
			return wire.AcpHarnessDiagnostic{}, &HarnessError{Code: CodeInvalidConfig, Message: fmt.Sprintf("Environment variable %q is forbidden.", key)}
		}
		if _, ok := allowedByKey[key]; !ok {
			return wire.AcpHarnessDiagnostic{}, &HarnessError{Code: CodeInvalidConfig, Message: fmt.Sprintf("Environment variable %q is not allowlisted for %s.", key, target.Name)}
		}
	}
	for _, rawKey := range input.ClearEnvKeys {
		key := strings.TrimSpace(rawKey)
		if IsForbiddenEnvKey(key) {
			return wire.AcpHarnessDiagnostic{}, &HarnessError{Code: CodeInvalidConfig, Message: fmt.Sprintf("Environment variable %q is forbidden.", key)}
		}
		if _, ok := allowedByKey[key]; !ok {
			return wire.AcpHarnessDiagnostic{}, &HarnessError{Code: CodeInvalidConfig, Message: fmt.Sprintf("Environment variable %q is not allowlisted for %s.", key, target.Name)}
		}
	}

	state := m.readStore()
	existing := state.Harnesses[harnessID]
	nextEnv := maps.Clone(existing.Env)
	if nextEnv == nil {
		nextEnv = map[string]string{}
	}
	for _, rawKey := range input.ClearEnvKeys {
		delete(nextEnv, strings.TrimSpace(rawKey))
	}
	submittedCredentials := false
	for _, entry := range input.EnvEntries {
		key := strings.TrimSpace(entry.Key)
		spec := allowedByKey[key]
		cleaned, err := validateEnvValue(spec, entry.Value)
		if err != nil {
			return wire.AcpHarnessDiagnostic{}, err
		}
		if cleaned == "" {
			delete(nextEnv, key)
			continue
		}
		nextEnv[key] = cleaned
		submittedCredentials = true
	}

	enabled := target.DefaultEnabled
	if existing.Enabled != nil {
		enabled = *existing.Enabled
	}
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	candidate := storedHarnessEntry{
		Enabled: &enabled,
		Env:     nextEnv,
	}

	baseEnv := m.baseEnvironment()
	m.invalidateCacheForHarness(harnessID)
	resolved := m.evaluateHarness(ctx, *target, candidate, baseEnv, true)
	if enabled && resolved.installed && submittedCredentials {
		if resolved.diagnostic.Status == "authentication_required" {
			return wire.AcpHarnessDiagnostic{}, &HarnessError{
				Code:    CodeAuthFailed,
				Message: fmt.Sprintf("%s rejected the configured credentials or returned no authorized models.", target.Name),
			}
		}
		if resolved.diagnostic.Status == "error" {
			msg := fmt.Sprintf("%s could not be verified on this Computer.", target.Name)
			if resolved.diagnostic.Error != nil && resolved.diagnostic.Error.Message != "" {
				msg = resolved.diagnostic.Error.Message
			}
			return wire.AcpHarnessDiagnostic{}, &HarnessError{Code: CodeProbeFailed, Message: msg, Retryable: true}
		}
	}

	state.Harnesses[harnessID] = candidate
	if err := m.writeStore(state); err != nil {
		return wire.AcpHarnessDiagnostic{}, &HarnessError{Code: CodeProbeFailed, Message: "Could not save ACP harness configuration on this Computer."}
	}
	_ = native.StopParkedExternalACPResidents(harnessID, "config_changed")

	m.cacheMu.Lock()
	m.active[harnessID] = resolved
	m.cacheMu.Unlock()

	if m.onChanged != nil {
		m.onChanged(ctx)
	}
	return resolved.diagnostic, nil
}

// Discover evaluates all trusted ACP 1.0 harnesses on this Computer and builds
// the aggregate `type: "acp"` RuntimeDiagnostic.
func (m *Manager) Discover(ctx context.Context, baseEnv map[string]string) provider.RuntimeDiagnostic {
	checkedAt := time.Now().UTC()
	if m == nil {
		return provider.RuntimeDiagnostic{
			Type:      "acp",
			Status:    "not_installed",
			Protocol:  "acp",
			CheckedAt: checkedAt,
			Models:    []provider.RuntimeModel{},
			Error:     &provider.DiagnosticError{Code: "RUNTIME_NOT_INSTALLED", Message: "No ACP 1.0 CLI harness is installed"},
		}
	}
	if baseEnv == nil {
		baseEnv = m.baseEnvironment()
	}
	state := m.readStore()
	specs := m.allSpecs()

	harnesses := make([]wire.AcpHarnessDiagnostic, 0, len(specs))
	aggregatedModels := make([]provider.RuntimeModel, 0)
	nextActive := make(map[string]resolvedHarness, len(specs))

	anyReady := false
	anyAuthRequired := false
	anyError := false
	var firstError *provider.DiagnosticError
	var firstExec, firstEntry, firstVersion string
	defaultAssigned := false

	for _, spec := range specs {
		entry := state.Harnesses[spec.ID]
		resolved := m.evaluateHarness(ctx, spec, entry, baseEnv, false)
		nextActive[spec.ID] = resolved
		harnesses = append(harnesses, resolved.diagnostic)
		if !resolved.enabled || !resolved.installed {
			continue
		}
		if firstExec == "" && resolved.executablePath != "" {
			firstExec = resolved.executablePath
			firstEntry = resolved.entryPath
			firstVersion = resolved.diagnostic.Version
		}
		switch resolved.diagnostic.Status {
		case "ready":
			anyReady = true
			if resolved.executablePath != "" {
				firstExec = resolved.executablePath
				firstEntry = resolved.entryPath
				firstVersion = resolved.diagnostic.Version
			}
			for _, wm := range resolved.diagnostic.Models {
				rm := provider.RuntimeModel{
					ID:                     wm.ID,
					Label:                  wm.Label,
					AllowedReasoningEffort: slices.Clone(wm.AllowedReasoningEffort),
					DefaultReasoningEffort: wm.DefaultReasoningEffort,
					Link:                   "api",
				}
				if wm.ContextWindow != nil && *wm.ContextWindow > 0 {
					rm.ContextWindow = int(*wm.ContextWindow)
				}
				if !defaultAssigned && wm.IsDefault != nil && *wm.IsDefault {
					rm.IsDefault = true
					defaultAssigned = true
				}
				aggregatedModels = append(aggregatedModels, rm)
			}
		case "authentication_required":
			anyAuthRequired = true
			if firstError == nil && resolved.diagnostic.Error != nil {
				firstError = &provider.DiagnosticError{Code: resolved.diagnostic.Error.Code, Message: resolved.diagnostic.Error.Message}
			}
		case "error", "incompatible":
			anyError = true
			if firstError == nil && resolved.diagnostic.Error != nil {
				firstError = &provider.DiagnosticError{Code: resolved.diagnostic.Error.Code, Message: resolved.diagnostic.Error.Message}
			}
		}
	}
	if !defaultAssigned && len(aggregatedModels) > 0 {
		aggregatedModels[0].IsDefault = true
	}

	m.cacheMu.Lock()
	m.active = nextActive
	m.cacheMu.Unlock()

	diag := provider.RuntimeDiagnostic{
		Type:           "acp",
		Protocol:       "acp",
		CheckedAt:      checkedAt,
		Version:        firstVersion,
		Models:         aggregatedModels,
		Harnesses:      harnesses,
		ExecutablePath: firstExec,
		EntryPath:      firstEntry,
	}
	switch {
	case anyReady:
		diag.Status = "ready"
	case anyAuthRequired:
		diag.Status = "authentication_required"
		if firstError != nil {
			diag.Error = firstError
		} else {
			diag.Error = &provider.DiagnosticError{
				Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
				Message: "Configure an API key for the installed ACP harness in Settings > Computers",
			}
		}
	case anyError:
		diag.Status = "error"
		if firstError != nil {
			diag.Error = firstError
		} else {
			diag.Error = &provider.DiagnosticError{
				Code:    "RUNTIME_DIAGNOSTIC_FAILED",
				Message: "ACP harness probe failed",
			}
		}
	default:
		diag.Status = "not_installed"
		diag.Error = &provider.DiagnosticError{
			Code:    "RUNTIME_NOT_INSTALLED",
			Message: "No enabled ACP 1.0 CLI harness is installed on this Computer",
		}
	}
	return diag
}

func (m *Manager) invalidateCacheForHarness(harnessID string) {
	m.cacheMu.Lock()
	for k := range m.cache {
		if k.harnessID == harnessID {
			delete(m.cache, k)
		}
	}
	m.cacheMu.Unlock()
}

func (m *Manager) evaluateHarness(
	ctx context.Context,
	spec Spec,
	stored storedHarnessEntry,
	baseEnv map[string]string,
	forceLive bool,
) resolvedHarness {
	enabled := spec.DefaultEnabled
	if stored.Enabled != nil {
		enabled = *stored.Enabled
	}
	allowedSet := make(map[string]bool, len(spec.AllowedEnv))
	allowedWire := make([]wire.AcpHarnessEnvKeySpec, 0, len(spec.AllowedEnv))
	for _, item := range spec.AllowedEnv {
		allowedSet[item.Key] = true
		var reqPtr *bool
		if item.Required {
			req := true
			reqPtr = &req
		}
		allowedWire = append(allowedWire, wire.AcpHarnessEnvKeySpec{
			Key:         item.Key,
			Label:       item.Label,
			Secret:      item.Secret,
			Required:    reqPtr,
			Placeholder: item.Placeholder,
		})
	}

	filteredEnv := map[string]string{}
	configuredKeys := make([]string, 0, len(stored.Env))
	for k, v := range stored.Env {
		if allowedSet[k] && !IsForbiddenEnvKey(k) && strings.TrimSpace(v) != "" {
			filteredEnv[k] = v
			configuredKeys = append(configuredKeys, k)
		}
	}
	sort.Strings(configuredKeys)

	entryPath, execPath, modUnixNs := findHarnessExecutable(spec.Command, baseEnv)
	installed := execPath != ""

	out := resolvedHarness{
		spec:           spec,
		enabled:        enabled,
		installed:      installed,
		executablePath: execPath,
		entryPath:      entryPath,
		env:            filteredEnv,
		diagnostic: wire.AcpHarnessDiagnostic{
			ID:                spec.ID,
			Name:              spec.Name,
			Description:       spec.Description,
			Source:            spec.Source,
			Enabled:           enabled,
			Installed:         installed,
			AllowedEnv:        allowedWire,
			ConfiguredEnvKeys: configuredKeys,
			Models:            []wire.RuntimeModel{},
			InstallHint:       spec.InstallHint,
			DocsURL:           spec.DocsURL,
		},
	}
	if !installed {
		out.diagnostic.Status = "not_installed"
		out.diagnostic.Error = &wire.AcpHarnessDiagnosticError{
			Code:    "RUNTIME_NOT_INSTALLED",
			Message: fmt.Sprintf("%s is not installed on this Computer", spec.Name),
		}
		return out
	}

	mergedEnv := maps.Clone(baseEnv)
	if mergedEnv == nil {
		mergedEnv = map[string]string{}
	}
	for k, v := range filteredEnv {
		mergedEnv[k] = v
	}

	if !enabled {
		out.diagnostic.Status = "not_installed"
		out.diagnostic.Error = &wire.AcpHarnessDiagnosticError{
			Code:    "RUNTIME_NOT_INSTALLED",
			Message: fmt.Sprintf("%s is disabled on this Computer", spec.Name),
		}
		return out
	}

	if !specHasConfiguredCredential(spec, mergedEnv) {
		out.diagnostic.Status = "authentication_required"
		out.diagnostic.Error = &wire.AcpHarnessDiagnosticError{
			Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
			Message: fmt.Sprintf("Configure an API key for %s in Settings > Computers", spec.Name),
		}
		return out
	}

	key := probeCacheKey{
		harnessID:  spec.ID,
		executable: execPath,
		modUnixNs:  modUnixNs,
		envDigest:  digestEnvForHarness(spec, mergedEnv),
	}
	if !forceLive {
		m.cacheMu.Lock()
		cached, ok := m.cache[key]
		m.cacheMu.Unlock()
		if ok {
			applyProbeToDiagnostic(&out.diagnostic, spec, cached)
			return out
		}
	}

	probed := m.runProbe(ctx, spec, execPath, mergedEnv)
	if probed.status == "ready" || probed.status == "authentication_required" {
		m.cacheMu.Lock()
		m.cache[key] = probed
		m.cacheMu.Unlock()
	}
	applyProbeToDiagnostic(&out.diagnostic, spec, probed)
	return out
}

func applyProbeToDiagnostic(diag *wire.AcpHarnessDiagnostic, spec Spec, probed cachedProbe) {
	diag.Version = probed.version
	diag.Status = probed.status
	if probed.errCode != "" && probed.errMsg != "" {
		diag.Error = &wire.AcpHarnessDiagnosticError{
			Code:    probed.errCode,
			Message: clipString(probed.errMsg, 240),
		}
	}
	if probed.status != "ready" {
		diag.Models = []wire.RuntimeModel{}
		return
	}
	models := make([]wire.RuntimeModel, 0, len(probed.models))
	for _, rm := range probed.models {
		var winPtr *uint64
		if rm.ContextWindow > 0 {
			w := uint64(rm.ContextWindow)
			winPtr = &w
		}
		var defPtr *bool
		if rm.IsDefault {
			d := true
			defPtr = &d
		}
		efforts := rm.AllowedReasoningEffort
		if efforts == nil {
			efforts = []string{}
		}
		models = append(models, wire.RuntimeModel{
			ID:                     spec.ID + "/" + rm.ID,
			Label:                  spec.Name + " · " + rm.Label,
			AllowedReasoningEffort: efforts,
			DefaultReasoningEffort: rm.DefaultReasoningEffort,
			ContextWindow:          winPtr,
			Link:                   "api",
			IsDefault:              defPtr,
		})
	}
	diag.Models = models
}

func (m *Manager) runProbe(ctx context.Context, spec Spec, execPath string, env map[string]string) cachedProbe {
	version := probeExecutableVersion(ctx, execPath, env)

	probeCtx, cancel := context.WithTimeout(ctx, m.probeTimeout)
	defer cancel()
	inv := native.NewInvocation(execPath, nil).WithEnvironment(env)
	probe, err := native.ProbeACPCatalog(probeCtx, inv, native.ACPProbeOptions{
		ProviderID:  spec.ID,
		DisplayName: spec.Name,
		Args:        spec.Args,
		TempBase:    m.tempBase,
	})
	if err != nil {
		msg := fmt.Sprintf("%s ACP handshake failed", spec.Name)
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(probeCtx.Err(), context.DeadlineExceeded) {
			msg = fmt.Sprintf("%s ACP probe timed out", spec.Name)
		}
		slog.Warn("acp_harness.probe_failed", "harness_id", spec.ID, "error", redact.Text(err.Error()))
		return cachedProbe{
			version: version,
			status:  "error",
			errCode: "RUNTIME_DIAGNOSTIC_FAILED",
			errMsg:  msg,
		}
	}
	if probe.AuthenticationRequired {
		return cachedProbe{
			version: version,
			status:  "authentication_required",
			errCode: "RUNTIME_AUTHENTICATION_REQUIRED",
			errMsg:  fmt.Sprintf("Sign in or configure an API key for %s", spec.Name),
		}
	}
	if len(probe.Models.Models) == 0 {
		return cachedProbe{
			version: version,
			status:  "authentication_required",
			errCode: "RUNTIME_AUTHENTICATION_REQUIRED",
			errMsg:  fmt.Sprintf("%s returned no authorized models; check your API key", spec.Name),
		}
	}
	if spec.RequireLabeled && !specHasCustomURL(spec, env) {
		hasLabeled := false
		for _, m := range probe.Models.Models {
			if m.Label != "" && m.Label != m.ID {
				hasLabeled = true
				break
			}
		}
		if !hasLabeled {
			return cachedProbe{
				version: version,
				status:  "authentication_required",
				errCode: "RUNTIME_AUTHENTICATION_REQUIRED",
				errMsg:  fmt.Sprintf("%s credentials could not be verified; check your API key", spec.Name),
			}
		}
	}

	models := make([]provider.RuntimeModel, 0, len(probe.Models.Models))
	for _, m := range probe.Models.Models {
		var allowed []string
		var defEffort string
		if m.Effort != nil {
			for _, opt := range m.Effort.Options {
				if opt.Value != "" && !slices.Contains(allowed, opt.Value) {
					allowed = append(allowed, opt.Value)
				}
			}
			defEffort = m.Effort.Default
		}
		label := strings.TrimSpace(m.Label)
		if label == "" {
			label = m.ID
		}
		models = append(models, provider.RuntimeModel{
			ID:                     m.ID,
			Label:                  label,
			AllowedReasoningEffort: allowed,
			DefaultReasoningEffort: defEffort,
			ContextWindow:          m.ContextWindow,
			Link:                   "api",
			IsDefault:              m.Default,
		})
	}
	return cachedProbe{
		version: version,
		status:  "ready",
		models:  models,
	}
}

func probeExecutableVersion(parent context.Context, execPath string, env map[string]string) string {
	ctx, cancel := context.WithTimeout(parent, defaultVersionTimeout)
	defer cancel()
	inv := native.NewInvocation(execPath, nil).WithEnvironment(env)
	cmd := exec.CommandContext(ctx, inv.Program, inv.Args("--version")...)
	cmd.Env = inv.Env
	var out bytes.Buffer
	cmd.Stdout = &out
	process.Prepare(cmd)
	if err := cmd.Run(); err != nil {
		return ""
	}
	line, _, _ := strings.Cut(strings.TrimSpace(out.String()), "\n")
	return clipString(strings.TrimSpace(redact.Text(line)), 120)
}

func findHarnessExecutable(command string, env map[string]string) (entryPath, resolvedPath string, modUnixNs int64) {
	return provider.ResolveHarnessExecutable(command, env)
}

func digestEnvForHarness(spec Spec, env map[string]string) string {
	h := sha256.New()
	for _, item := range spec.AllowedEnv {
		_, _ = h.Write([]byte(item.Key))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write([]byte(env[item.Key]))
		_, _ = h.Write([]byte{0})
	}
	if spec.ID == "dsh" {
		home := strings.TrimSpace(env["HOME"])
		if home == "" {
			home = strings.TrimSpace(env["USERPROFILE"])
		}
		if filepath.IsAbs(home) {
			if info, err := os.Stat(filepath.Join(home, ".dsh", ".credentials.yaml")); err == nil {
				_, _ = fmt.Fprintf(h, "dsh-cred:%d:%d\x00", info.Size(), info.ModTime().UnixNano())
			}
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func clipString(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	return strings.TrimSpace(s[:limit])
}
