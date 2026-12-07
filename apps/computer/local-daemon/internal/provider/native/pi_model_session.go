package native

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
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	piModelSessionIdle     = 10 * time.Minute
	piModelSessionMaxInput = int64(150_000)
	piModelSessionMaxProcs = 4

	piModelSessionMaxBuffer    = (1 << 20) + 4096
	piModelSessionPartialBytes = 256 << 10
	piModelSessionBlankRun     = 2048
	piModelSessionAbortWait    = 300 * time.Millisecond
)

// ErrPiModelSessionBusy reports that the session's resident process is
// answering another call or the session pool is full. The caller runs this
// call on its own.
var ErrPiModelSessionBusy = errors.New("Pi model session is busy")

// ErrPiModelOutputLimit means the session turn exceeded its call's
// MaxOutputChars or output buffer limit and was stopped; the answer carries
// what it streamed.
var ErrPiModelOutputLimit = errors.New("Pi model reply exceeded its output limit")

// PiModelFailureError carries the classified failure metadata reported on a
// failed Pi model session turn.
type PiModelFailureError struct {
	FailureCode string
	Message     string
	Diagnostics RuntimeFailureDiagnostics
}

// Error returns the failure message.
func (e *PiModelFailureError) Error() string { return e.Message }

// PiModelRuntime describes the installed Pi runtime for resident model
// sessions.
type PiModelRuntime struct {
	Executable          string
	Version             string
	Model               string
	Environment         map[string]string
	Dir                 string
	Root                string
	ManagedMCPExtension string
	ConfigDigest        string
	LocalEngine         string
	Logger              *slog.Logger
}

// PiModelCall is one turn in a resident Pi model session.
type PiModelCall struct {
	Session                   string
	ExpectedSessionInstanceID string
	Instructions              string
	Input                     string
	OutputSchema              json.RawMessage
	PiNativeJSONSchema        bool
	Effort                    string
	MaxOutputChars            int
	// OnDelta, when non-nil, receives streamed reply chunks as Pi emits them.
	OnDelta func(string)
}

// PiModelAnswer is the final message of a Pi session turn and its per-turn
// token usage.
type PiModelAnswer struct {
	Text              string
	Model             string
	Input             int64
	CachedInput       int64
	CacheWrite        int64
	Output            int64
	Reasoning         int64
	SessionRetained   bool
	SessionInstanceID string
}

// PiModelSessions manages resident tool-free `pi --mode rpc --no-session --no-tools`
// processes for calls that share a Session key. Instructions and optional
// native JSON schema extensions are loaded once at startup and subsequent turns
// reuse the live RPC process in memory without per-turn Node.js startup or
// handshake overhead.
type PiModelSessions struct {
	// Idle stops an unused session after this long without a call; zero uses
	// ten minutes.
	Idle time.Duration
	// MaxInputTokens retires a session once a turn's total input reaches it;
	// zero uses 150,000 capped at 75% of the model's reported context window.
	MaxInputTokens int64
	// MaxProcs caps concurrent resident sessions; zero uses 4.
	MaxProcs int

	mu          sync.Mutex
	prunedRoots map[string]bool
	sessions    map[string]*piModelSession
	idle        *time.Timer
	idleTurn    int
}

type piModelSession struct {
	key           string
	instanceID    string
	signature     string
	opTemp        *localworkspace.OperationTemp
	proc          *piProcess
	model         string
	localEngine   string
	contextWindow int
	maxTokens     int
	turns         int
	logger        *slog.Logger
	lastUsed      time.Time
	busy          bool
	abortOnce     sync.Once
	stopOnce      sync.Once
}

func piModelSessionSignature(runtime PiModelRuntime, call PiModelCall) string {
	digest := sha256.New()
	modePart := "text"
	if len(bytes.TrimSpace(call.OutputSchema)) > 0 {
		if call.PiNativeJSONSchema {
			modePart = "structured-native"
		} else {
			modePart = "structured"
		}
	}
	envPart := strings.Join(piShapeEnv(childEnvironment(runtime.Environment)), "\x00")
	parts := []string{
		runtime.Executable,
		runtime.Version,
		runtime.Model,
		runtime.Dir,
		runtime.ManagedMCPExtension,
		runtime.ConfigDigest,
		normalizePiLocalEngine(runtime.LocalEngine),
		envPart,
		modePart,
		call.Instructions,
		string(call.OutputSchema),
		strings.TrimSpace(call.Effort),
	}
	for _, part := range parts {
		_, _ = fmt.Fprintf(digest, "%d:%s", len(part), part)
	}
	return hex.EncodeToString(digest.Sum(nil))
}

func (s *PiModelSessions) maxInputFor(contextWindow int) int64 {
	if s.MaxInputTokens > 0 {
		return s.MaxInputTokens
	}
	limit := piModelSessionMaxInput
	if contextWindow > 0 {
		if windowCap := int64(contextWindow) * 3 / 4; windowCap > 0 && windowCap < limit {
			limit = windowCap
		}
	}
	return limit
}

func (s *PiModelSessions) maxProcs() int {
	if s.MaxProcs > 0 {
		return s.MaxProcs
	}
	return piModelSessionMaxProcs
}

func (s *PiModelSessions) idleDuration() time.Duration {
	if s.Idle > 0 {
		return s.Idle
	}
	return piModelSessionIdle
}

// Run answers one call on its session's resident Pi process, starting one when
// needed. Any failure, limit breach, empty reply, or input-size threshold
// retires the process so the next call starts fresh.
func (s *PiModelSessions) Run(
	ctx context.Context,
	runtime PiModelRuntime,
	call PiModelCall,
) (PiModelAnswer, error) {
	sig := piModelSessionSignature(runtime, call)

	s.mu.Lock()
	if s.sessions == nil {
		s.sessions = map[string]*piModelSession{}
	}
	existing := s.sessions[call.Session]
	if existing != nil && existing.busy {
		s.mu.Unlock()
		return PiModelAnswer{}, ErrPiModelSessionBusy
	}
	var toStop []*piModelSession
	if existing != nil && (existing.signature != sig || existing.proc == nil || !existing.proc.alive()) {
		delete(s.sessions, call.Session)
		toStop = append(toStop, existing)
		existing = nil
	}
	if call.ExpectedSessionInstanceID != "" && (existing == nil || existing.instanceID != call.ExpectedSessionInstanceID) {
		s.mu.Unlock()
		for _, victim := range toStop {
			victim.stop()
		}
		return PiModelAnswer{}, ErrModelSessionMismatch
	}
	if existing == nil && len(s.sessions) >= s.maxProcs() {
		victim := s.oldestIdleLocked()
		if victim == nil {
			s.mu.Unlock()
			return PiModelAnswer{}, ErrPiModelSessionBusy
		}
		delete(s.sessions, victim.key)
		toStop = append(toStop, victim)
	}
	s.stopIdleLocked()
	var sess *piModelSession
	if existing != nil {
		existing.busy = true
		sess = existing
	} else {
		needPrune := false
		if runtime.Root != "" {
			if s.prunedRoots == nil {
				s.prunedRoots = map[string]bool{}
			}
			if !s.prunedRoots[runtime.Root] {
				s.prunedRoots[runtime.Root] = true
				needPrune = true
			}
		}
		placeholder := &piModelSession{key: call.Session, signature: sig, busy: true}
		s.sessions[call.Session] = placeholder
		s.mu.Unlock()

		for _, victim := range toStop {
			victim.stop()
		}
		toStop = nil
		if needPrune {
			_, _ = localworkspace.PruneTaskTempDirs(runtime.Root, runtime.Logger)
		}
		started, startErr := startPiModelSession(ctx, runtime, call, sig)
		if startErr != nil {
			s.mu.Lock()
			if s.sessions[call.Session] == placeholder {
				delete(s.sessions, call.Session)
			}
			s.armIdleLocked()
			s.mu.Unlock()
			return PiModelAnswer{}, startErr
		}
		s.mu.Lock()
		if s.sessions[call.Session] == placeholder {
			started.instanceID = newModelSessionInstanceID()
			started.busy = true
			s.sessions[call.Session] = started
			sess = started
		} else {
			// Close() retired all sessions while this process was starting.
			s.mu.Unlock()
			started.stop()
			return PiModelAnswer{}, context.Canceled
		}
	}
	s.mu.Unlock()
	for _, victim := range toStop {
		victim.stop()
	}

	answer, totalInput, err := sess.runTurn(ctx, call)

	var retire *piModelSession
	s.mu.Lock()
	sess.busy = false
	sess.lastUsed = time.Now()
	shouldRetire := err != nil ||
		strings.TrimSpace(answer.Text) == "" ||
		totalInput >= s.maxInputFor(sess.contextWindow) ||
		sess.proc == nil || !sess.proc.alive()
	if shouldRetire && s.sessions[call.Session] == sess {
		delete(s.sessions, call.Session)
		retire = sess
	}
	answer.SessionRetained = !shouldRetire && s.sessions[call.Session] == sess
	if answer.SessionRetained {
		answer.SessionInstanceID = sess.instanceID
	}
	s.armIdleLocked()
	s.mu.Unlock()

	if retire != nil {
		if err != nil {
			retire.abortAndStop()
		} else {
			retire.stop()
		}
	}
	return answer, err
}

// Close stops every resident Pi model session and cleans up its temporary
// directories.
func (s *PiModelSessions) Close() {
	s.mu.Lock()
	s.stopIdleLocked()
	all := make([]*piModelSession, 0, len(s.sessions))
	for key, sess := range s.sessions {
		all = append(all, sess)
		delete(s.sessions, key)
	}
	s.mu.Unlock()
	for _, sess := range all {
		sess.stop()
	}
}

func (s *PiModelSessions) oldestIdleLocked() *piModelSession {
	var oldest *piModelSession
	for _, sess := range s.sessions {
		if sess.busy {
			continue
		}
		if oldest == nil || sess.lastUsed.Before(oldest.lastUsed) {
			oldest = sess
		}
	}
	return oldest
}

func (s *PiModelSessions) stopIdleLocked() {
	s.idleTurn++
	if s.idle != nil {
		s.idle.Stop()
		s.idle = nil
	}
}

func (s *PiModelSessions) armIdleLocked() {
	if len(s.sessions) == 0 {
		return
	}
	idle := s.idleDuration()
	now := time.Now()
	var nextDelay time.Duration
	hasIdle := false
	for _, sess := range s.sessions {
		if sess.busy {
			continue
		}
		remaining := idle - now.Sub(sess.lastUsed)
		if remaining < 0 {
			remaining = 0
		}
		if !hasIdle || remaining < nextDelay {
			nextDelay = remaining
			hasIdle = true
		}
	}
	if !hasIdle {
		return
	}
	s.idleTurn++
	turn := s.idleTurn
	s.idle = time.AfterFunc(nextDelay, func() {
		var expired []*piModelSession
		s.mu.Lock()
		if s.idleTurn == turn {
			s.idle = nil
			cutoff := time.Now().Add(-s.idleDuration())
			for key, sess := range s.sessions {
				if !sess.busy && !sess.lastUsed.After(cutoff) {
					delete(s.sessions, key)
					expired = append(expired, sess)
				}
			}
			s.armIdleLocked()
		}
		s.mu.Unlock()
		for _, sess := range expired {
			sess.stop()
		}
	})
}

func startPiModelSession(
	ctx context.Context,
	runtime PiModelRuntime,
	call PiModelCall,
	signature string,
) (*piModelSession, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if strings.TrimSpace(runtime.Executable) == "" {
		return nil, errors.New("Pi executable path is empty")
	}
	thinking, err := piThinkingLevel(call.Effort)
	if err != nil {
		return nil, err
	}
	opTemp, err := localworkspace.PreparePrivateTemp(runtime.Root, "linger-pi-session-")
	if err != nil {
		return nil, err
	}
	instructionsFile := ""
	if call.Instructions != "" {
		instructionsFile = filepath.Join(opTemp.Path, "instructions.md")
		if err := privatefs.WriteFile(instructionsFile, []byte(call.Instructions), true); err != nil {
			_ = opTemp.Close()
			return nil, fmt.Errorf("write Pi session instructions: %w", err)
		}
	}
	extensionFile := ""
	if call.PiNativeJSONSchema && len(bytes.TrimSpace(call.OutputSchema)) > 0 {
		extensionFile, err = WritePiStructuredOutputExtension(opTemp.Path, call.OutputSchema)
		if err != nil {
			_ = opTemp.Close()
			return nil, fmt.Errorf("write Pi structured output extension: %w", err)
		}
	}
	args := append([]string{"--mode", "rpc", "--no-session", "--no-tools"}, PiRPCResourceArgs(instructionsFile)...)
	if extensionFile != "" {
		args = append(args, "--extension", extensionFile)
	}
	if runtime.Model != "" && runtime.Model != piDefaultModel {
		args = append(args, "--model", runtime.Model)
	}
	if thinking != "" {
		args = append(args, "--thinking", thinking)
	}
	env := runtime.Environment
	if extensionFile != "" && runtime.ManagedMCPExtension != "" {
		env = maps.Clone(runtime.Environment)
		if env == nil {
			env = make(map[string]string, 2)
		}
		piExtensionNodePath(env, runtime.ManagedMCPExtension)
	}
	retainTemp, err := opTemp.Retain()
	if err != nil {
		_ = opTemp.Close()
		return nil, err
	}
	var releaseOnce sync.Once
	releaseResources := func() error {
		var releaseErr error
		releaseOnce.Do(func() {
			releaseErr = retainTemp()
		})
		return releaseErr
	}
	logger := runtime.Logger
	if logger == nil {
		logger = slog.Default()
	}
	profile := Profile{
		Program:             runtime.Executable,
		Env:                 env,
		ManagedMCPExtension: runtime.ManagedMCPExtension,
		Logger:              logger,
	}
	procCtx, procCancel := context.WithCancel(context.Background())
	cmd := ownedCommand(procCtx, profileInvocation(runtime.Executable, nil, env), args...)
	cmd.Dir = runtime.Dir
	cmd.WaitDelay = piChildPipeDrain
	proc, err := piLaunch(profile, cmd)
	if err != nil {
		procCancel()
		_ = releaseResources()
		_ = opTemp.Close()
		return nil, err
	}
	proc.sessionDir = opTemp.Path
	proc.cancel = procCancel
	proc.releaseTemp = releaseResources
	proc.providerEndpoints = piLoadProviderEndpoints(piAgentDirFromEnv(childEnvironment(env)))
	proc.strataPinActive = strings.TrimSpace(env[piStrataPinEnvKey]) != ""
	proc.res.bind(opTemp.Path, profile)
	proc.run()

	sess := &piModelSession{
		key:         call.Session,
		signature:   signature,
		opTemp:      opTemp,
		proc:        proc,
		model:       strings.TrimSpace(runtime.Model),
		localEngine: normalizePiLocalEngine(runtime.LocalEngine),
		logger:      logger,
		lastUsed:    time.Now(),
	}

	stopWatch := context.AfterFunc(ctx, func() {
		go sess.stop()
	})
	probeCtx, cancelProbe := context.WithTimeout(ctx, piStartupBudget)
	state, err := proc.call(probeCtx, "get_state", nil, nil)
	var catalog piCatalogState
	if err != nil || json.Unmarshal(state.Data, &catalog) != nil {
		cancelProbe()
		stopWatch()
		sess.stop()
		if ctx.Err() != nil {
			return nil, context.Cause(ctx)
		}
		return nil, errors.New("Pi background model state could not be read")
	}
	if clamped, ok := piStateThinkingLevel(catalog, thinking); ok {
		if _, err := proc.call(probeCtx, "set_thinking_level", map[string]any{"level": clamped}, nil); err != nil {
			cancelProbe()
			stopWatch()
			sess.stop()
			if ctx.Err() != nil {
				return nil, context.Cause(ctx)
			}
			return nil, errors.New("Pi background thinking level could not be applied")
		}
	}
	cancelProbe()
	stopWatch()
	if reported := piQualifiedModel(catalog.Model.Provider, catalog.Model.ID); reported != "" {
		sess.model = reported
	}
	sess.contextWindow = piModelPositiveInt(catalog.Model.ContextWindow)
	sess.maxTokens = piModelPositiveInt(catalog.Model.MaxTokens)
	return sess, nil
}

func (s *piModelSession) abortAndStop() {
	if s == nil {
		return
	}
	s.abortOnce.Do(func() {
		if s.proc != nil && s.proc.alive() {
			abortCtx, cancel := context.WithTimeout(context.Background(), piModelSessionAbortWait)
			_, _ = s.proc.call(abortCtx, "abort", nil, nil)
			cancel()
		}
	})
	s.stop()
}

func (s *piModelSession) stop() {
	if s == nil {
		return
	}
	s.stopOnce.Do(func() {
		if s.proc != nil {
			confirmed := s.proc.stop()
			if confirmed {
				piResidents.forget(s.proc)
			} else {
				piResidents.hold(s.proc)
			}
		}
		if s.opTemp != nil {
			_ = s.opTemp.Close()
		}
	})
}

type piSessionTurnOutcome struct {
	promptErr error
	settled   bool
}

func (s *piModelSession) runTurn(ctx context.Context, call PiModelCall) (PiModelAnswer, int64, error) {
	if s.proc == nil || !s.proc.alive() {
		return PiModelAnswer{Model: s.model}, 0, &PiModelFailureError{Message: "Pi session process is no longer running"}
	}
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	stopWatch := context.AfterFunc(ctx, func() {
		go s.abortAndStop()
	})
	defer stopWatch()

	turn := newPiTurn(runCtx, cancel, s.proc, s.turns > 0, releaseFence{}, s.logger)
	turn.strataPinActive = s.proc.strataPinActive
	turn.localEngine = s.localEngine
	turn.oneShot = true
	turn.contextWindow = s.contextWindow
	turn.maxTokens = s.maxTokens
	if err := s.proc.bind(turn); err != nil {
		return PiModelAnswer{Model: s.model}, 0, err
	}

	doneCh := make(chan piSessionTurnOutcome, 1)
	go func() {
		var outcome piSessionTurnOutcome
		if err := turn.sendPrompt(call.Input); err != nil {
			outcome.promptErr = err
		} else {
			settledCh := turn.settledCh()
			select {
			case <-settledCh:
				outcome.settled = true
			case <-s.proc.closed:
				select {
				case <-settledCh:
					outcome.settled = true
				default:
				}
			case <-runCtx.Done():
			}
			if outcome.settled {
				turn.timing("pi.agent_settled")
			}
		}
		turn.mu.Lock()
		turn.stopping = true
		turn.mu.Unlock()
		s.proc.unbind(turn)
		turn.emitMu.Lock()
		turn.eventsClosed = true
		close(turn.events)
		turn.emitMu.Unlock()
		doneCh <- outcome
	}()

	var (
		streamed          strings.Builder
		streamRunes       int
		blankRun          int
		overflowed        bool
		overflowTriggered bool
	)
	for event := range turn.events {
		if event.Kind != EventText || event.Body == "" {
			continue
		}
		if overflowTriggered {
			continue
		}
		delta := event.Body
		remaining := piModelSessionMaxBuffer - streamed.Len()
		if len(delta) > remaining {
			if remaining > 0 {
				streamed.WriteString(delta[:remaining])
			}
			overflowed = true
		} else {
			streamed.WriteString(delta)
		}
		streamRunes += utf8.RuneCountInString(delta)
		for _, r := range delta {
			if unicode.IsSpace(r) {
				blankRun++
			} else {
				blankRun = 0
			}
		}
		if blankRun >= piModelSessionBlankRun || (call.MaxOutputChars > 0 && streamRunes > call.MaxOutputChars) {
			overflowed = true
		}
		if overflowed {
			overflowTriggered = true
			cancel()
			go s.abortAndStop()
		} else if call.OnDelta != nil {
			call.OnDelta(delta)
		}
	}

	outcome := <-doneCh

	turn.mu.Lock()
	output := turn.output
	failure := turn.failure
	failureCode := turn.failureCode
	diagnostics := turn.diagnostics.clone()
	aborted := turn.aborted
	sawAssistant := turn.sawAssistant
	usageMap := maps.Clone(turn.usage)
	turn.mu.Unlock()

	var (
		input, cacheRead, cacheWrite, outputTokens, reasoning int64
		reportedModel                                         string
	)
	for modelKey, count := range usageMap {
		if reportedModel == "" && modelKey != "" {
			reportedModel = modelKey
		}
		out := max(count.Output, 0)
		input += max(count.Input, 0) + max(count.CacheRead, 0) + max(count.CacheWrite, 0)
		cacheRead += max(count.CacheRead, 0)
		cacheWrite += max(count.CacheWrite, 0)
		outputTokens += out
		reasoning += min(max(count.Reasoning, 0), out)
	}
	if reportedModel != "" {
		s.model = reportedModel
	} else {
		reportedModel = s.model
	}

	answer := PiModelAnswer{
		Model:       reportedModel,
		Input:       input,
		CachedInput: cacheRead,
		CacheWrite:  cacheWrite,
		Output:      outputTokens,
		Reasoning:   reasoning,
	}

	if ctx.Err() != nil {
		answer.Text = truncateBytes(streamed.String(), piModelSessionPartialBytes)
		return answer, input, context.Cause(ctx)
	}
	if overflowed {
		answer.Text = truncateBytes(streamed.String(), piModelSessionPartialBytes)
		return answer, input, ErrPiModelOutputLimit
	}
	if outcome.promptErr != nil {
		answer.Text = truncateBytes(streamed.String(), piModelSessionPartialBytes)
		return answer, input, &PiModelFailureError{Message: outcome.promptErr.Error()}
	}
	if !outcome.settled {
		msg := failure
		if msg == "" {
			msg = "Pi exited before agent_settled"
		}
		answer.Text = truncateBytes(streamed.String(), piModelSessionPartialBytes)
		return answer, input, &PiModelFailureError{
			FailureCode: failureCode,
			Message:     msg,
			Diagnostics: diagnostics,
		}
	}
	if aborted || failure != "" {
		msg := failure
		if msg == "" {
			msg = "Pi aborted the turn"
		}
		return answer, input, &PiModelFailureError{
			FailureCode: failureCode,
			Message:     msg,
			Diagnostics: diagnostics,
		}
	}
	if !sawAssistant {
		return answer, input, &PiModelFailureError{Message: "Pi settled without an assistant result"}
	}
	if len(output) > piModelSessionMaxBuffer || (call.MaxOutputChars > 0 && utf8.RuneCountInString(output) > call.MaxOutputChars) {
		answer.Text = truncateBytes(output, piModelSessionPartialBytes)
		return answer, input, ErrPiModelOutputLimit
	}
	s.turns++
	answer.Text = output
	return answer, input, nil
}
