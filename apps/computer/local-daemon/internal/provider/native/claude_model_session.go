package native

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	claudeModelSessionIdle     = 10 * time.Minute
	claudeModelSessionMaxInput = int64(150_000)
	claudeModelSessionMaxProcs = 4

	claudeModelSessionMaxLineBytes = 4 << 20
	claudeModelSessionMaxBuffer    = (1 << 20) + 4096
	claudeModelSessionPartialBytes = 256 << 10
	claudeModelSessionBlankRun     = 2048
	claudeModelSessionStderrLimit  = 64 << 10
	claudeModelSessionExitWait     = 3 * time.Second
	claudeModelSessionTermWait     = 2 * time.Second
	claudeModelSessionGroupWait    = 2 * time.Second
	claudeModelSessionPipeDrain    = 2 * time.Second
)

// ErrClaudeModelSessionBusy reports that the session's resident process is
// answering another call or the session pool is full. The caller runs this
// call on its own.
var ErrClaudeModelSessionBusy = errors.New("Claude model session is busy")

// ErrClaudeModelOutputLimit means the session turn exceeded its call's
// MaxOutputChars or output buffer limit and was stopped; the answer carries
// what it streamed.
var ErrClaudeModelOutputLimit = errors.New("Claude model reply exceeded its output limit")

// ClaudeModelFailureError carries the classified failure metadata reported on
// a failed Claude model session turn.
type ClaudeModelFailureError struct {
	FailureCode string
	Message     string
	Stderr      string
	Diagnostics RuntimeFailureDiagnostics
}

// Error returns the failure message.
func (e *ClaudeModelFailureError) Error() string { return e.Message }

// ClaudeModelRuntime describes the installed Claude runtime for resident model
// sessions.
type ClaudeModelRuntime struct {
	Executable      string
	Version         string
	Model           string
	Environment     map[string]string
	Dir             string
	Root            string
	AuthFingerprint string
	Logger          *slog.Logger
}

// ClaudeModelCall is one turn in a resident Claude model session.
type ClaudeModelCall struct {
	Session        string
	Instructions   string
	Input          string
	OutputSchema   json.RawMessage
	Effort         string
	MaxOutputChars int
	// OnDelta, when non-nil, receives streamed reply chunks as Claude emits them.
	OnDelta func(string)
}

// ClaudeModelAnswer is the final message of a Claude session turn and its
// per-turn token usage.
type ClaudeModelAnswer struct {
	Text        string
	Model       string
	Input       int64
	CachedInput int64
	CacheWrite  int64
	Output      int64
	Reasoning   int64
}

// ClaudeModelSessions manages resident headless `claude -p` processes
// (`--input-format stream-json --output-format stream-json`) for calls that
// share a Session key. The system prompt is passed once via
// `--system-prompt-file` and each turn writes only the new user input on stdin
// so the provider serves the unchanged prompt and conversation prefix from
// cache without per-turn process startup overhead.
type ClaudeModelSessions struct {
	// Idle stops an unused session after this long without a call; zero uses
	// ten minutes.
	Idle time.Duration
	// MaxInputTokens retires a session once a turn's total input reaches it;
	// zero uses 150,000.
	MaxInputTokens int64
	// MaxProcs caps concurrent resident sessions; zero uses 4.
	MaxProcs int

	mu          sync.Mutex
	prunedRoots map[string]bool
	sessions    map[string]*claudeModelSession
	idle        *time.Timer
	idleTurn    int
}

type claudeModelSession struct {
	key        string
	signature  string
	structured bool
	opTemp     *localworkspace.OperationTemp
	proc       *claudeModelProcess
	reader     *bufio.Reader
	model      string
	lastUsed   time.Time
	busy       bool
	stopOnce   sync.Once
}

func claudeModelSessionSignature(runtime ClaudeModelRuntime, call ClaudeModelCall) string {
	digest := sha256.New()
	modePart := "text"
	if len(bytes.TrimSpace(call.OutputSchema)) > 0 {
		modePart = "structured"
	}
	parts := []string{
		runtime.Executable,
		runtime.Version,
		runtime.Model,
		runtime.Dir,
		runtime.AuthFingerprint,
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

func (s *ClaudeModelSessions) maxInput() int64 {
	if s.MaxInputTokens > 0 {
		return s.MaxInputTokens
	}
	return claudeModelSessionMaxInput
}

func (s *ClaudeModelSessions) maxProcs() int {
	if s.MaxProcs > 0 {
		return s.MaxProcs
	}
	return claudeModelSessionMaxProcs
}

func (s *ClaudeModelSessions) idleDuration() time.Duration {
	if s.Idle > 0 {
		return s.Idle
	}
	return claudeModelSessionIdle
}

// Run answers one call on its session's resident Claude process, starting one
// when needed. Any failure, limit breach, or input-size threshold retires the
// process so the next call starts fresh.
func (s *ClaudeModelSessions) Run(
	ctx context.Context,
	runtime ClaudeModelRuntime,
	call ClaudeModelCall,
) (ClaudeModelAnswer, error) {
	sig := claudeModelSessionSignature(runtime, call)

	s.mu.Lock()
	if s.sessions == nil {
		s.sessions = map[string]*claudeModelSession{}
	}
	existing := s.sessions[call.Session]
	if existing != nil && existing.busy {
		s.mu.Unlock()
		return ClaudeModelAnswer{}, ErrClaudeModelSessionBusy
	}
	var toStop []*claudeModelSession
	if existing != nil && (existing.signature != sig || existing.proc.gone()) {
		delete(s.sessions, call.Session)
		toStop = append(toStop, existing)
		existing = nil
	}
	if existing == nil && len(s.sessions) >= s.maxProcs() {
		victim := s.oldestIdleLocked()
		if victim == nil {
			s.mu.Unlock()
			return ClaudeModelAnswer{}, ErrClaudeModelSessionBusy
		}
		delete(s.sessions, victim.key)
		toStop = append(toStop, victim)
	}
	s.stopIdleLocked()
	var sess *claudeModelSession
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
		placeholder := &claudeModelSession{key: call.Session, signature: sig, busy: true}
		s.sessions[call.Session] = placeholder
		s.mu.Unlock()

		for _, victim := range toStop {
			victim.stop()
		}
		toStop = nil
		if needPrune {
			_, _ = localworkspace.PruneTaskTempDirs(runtime.Root, runtime.Logger)
		}
		started, startErr := startClaudeModelSession(ctx, runtime, call, sig)
		if startErr != nil {
			s.mu.Lock()
			if s.sessions[call.Session] == placeholder {
				delete(s.sessions, call.Session)
			}
			s.armIdleLocked()
			s.mu.Unlock()
			return ClaudeModelAnswer{}, startErr
		}
		s.mu.Lock()
		if s.sessions[call.Session] == placeholder {
			started.busy = true
			s.sessions[call.Session] = started
			sess = started
		} else {
			// Close() retired all sessions while this process was starting.
			s.mu.Unlock()
			started.stop()
			return ClaudeModelAnswer{}, context.Canceled
		}
	}
	s.mu.Unlock()
	for _, victim := range toStop {
		victim.stop()
	}

	answer, totalInput, err := sess.runTurn(ctx, call)

	var retire *claudeModelSession
	s.mu.Lock()
	sess.busy = false
	sess.lastUsed = time.Now()
	if (err != nil || totalInput >= s.maxInput() || sess.proc.gone()) && s.sessions[call.Session] == sess {
		delete(s.sessions, call.Session)
		retire = sess
	}
	s.armIdleLocked()
	s.mu.Unlock()

	if retire != nil {
		retire.stop()
	}
	return answer, err
}

// Close stops every resident Claude model session and cleans up its temporary
// directories.
func (s *ClaudeModelSessions) Close() {
	s.mu.Lock()
	s.stopIdleLocked()
	all := make([]*claudeModelSession, 0, len(s.sessions))
	for key, sess := range s.sessions {
		all = append(all, sess)
		delete(s.sessions, key)
	}
	s.mu.Unlock()
	for _, sess := range all {
		sess.stop()
	}
}

func (s *ClaudeModelSessions) oldestIdleLocked() *claudeModelSession {
	var oldest *claudeModelSession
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

func (s *ClaudeModelSessions) stopIdleLocked() {
	s.idleTurn++
	if s.idle != nil {
		s.idle.Stop()
		s.idle = nil
	}
}

func (s *ClaudeModelSessions) armIdleLocked() {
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
		var expired []*claudeModelSession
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

func claudeModelSessionArgs(model, effort, systemPromptFile string, outputSchema json.RawMessage) []string {
	args := []string{
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--verbose",
		"--include-partial-messages",
	}
	if systemPromptFile != "" {
		args = append(args, "--system-prompt-file", systemPromptFile)
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	if len(bytes.TrimSpace(outputSchema)) > 0 {
		args = append(args, "--json-schema", string(outputSchema))
	}
	args = append(args,
		"--tools", "",
		"--permission-mode", "dontAsk",
		"--safe-mode",
		"--strict-mcp-config",
		"--no-session-persistence",
		"--disable-slash-commands",
	)
	switch strings.TrimSpace(effort) {
	case "":
	case "none":
		args = append(args, "--thinking", "disabled")
	default:
		args = append(args, "--effort", strings.TrimSpace(effort))
	}
	return args
}

func startClaudeModelSession(
	ctx context.Context,
	runtime ClaudeModelRuntime,
	call ClaudeModelCall,
	signature string,
) (*claudeModelSession, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if strings.TrimSpace(runtime.Executable) == "" {
		return nil, errors.New("Claude executable path is empty")
	}
	opTemp, err := localworkspace.PreparePrivateTemp(runtime.Root, "linger-claude-session-")
	if err != nil {
		return nil, err
	}
	systemPromptFile := ""
	if call.Instructions != "" {
		systemPromptFile = filepath.Join(opTemp.Path, "system-prompt.md")
		if err := privatefs.WriteFile(systemPromptFile, []byte(call.Instructions), true); err != nil {
			_ = opTemp.Close()
			return nil, fmt.Errorf("write Claude session system prompt: %w", err)
		}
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
	structured := len(bytes.TrimSpace(call.OutputSchema)) > 0
	args := claudeModelSessionArgs(runtime.Model, call.Effort, systemPromptFile, call.OutputSchema)
	proc, err := startClaudeModelProcess(profileInvocation(runtime.Executable, nil, runtime.Environment), runtime.Dir, logger, args)
	if err != nil {
		_ = releaseResources()
		_ = opTemp.Close()
		return nil, err
	}
	proc.releaseTemp = releaseResources
	return &claudeModelSession{
		key:        call.Session,
		signature:  signature,
		structured: structured,
		opTemp:     opTemp,
		proc:       proc,
		reader:     bufio.NewReaderSize(proc.stdout, 64<<10),
		model:      strings.TrimSpace(runtime.Model),
		lastUsed:   time.Now(),
	}, nil
}

func (s *claudeModelSession) stop() {
	if s == nil {
		return
	}
	s.stopOnce.Do(func() {
		if s.proc != nil {
			s.proc.stop()
		}
		if s.opTemp != nil {
			_ = s.opTemp.Close()
		}
	})
}

type claudeModelStderrBuffer struct {
	mu    sync.Mutex
	buf   bytes.Buffer
	limit int
}

func (b *claudeModelStderrBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if remaining := b.limit - b.buf.Len(); remaining > 0 {
		if len(p) > remaining {
			b.buf.Write(p[:remaining])
		} else {
			b.buf.Write(p)
		}
	}
	return len(p), nil
}

func (b *claudeModelStderrBuffer) text() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type claudeModelProcess struct {
	cmd    *exec.Cmd
	stdin  *os.File
	stdout *os.File
	stderr *claudeModelStderrBuffer
	exited chan struct{}
	cancel context.CancelFunc

	waitMu  sync.Mutex
	waitErr error

	stopOnce    sync.Once
	releaseOnce sync.Once
	releaseTemp func() error
}

func startClaudeModelProcess(inv Invocation, dir string, logger *slog.Logger, args []string) (*claudeModelProcess, error) {
	stdinRead, stdinWrite, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	stdoutRead, stdoutWrite, err := os.Pipe()
	if err != nil {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		return nil, err
	}
	procCtx, cancel := context.WithCancel(context.Background())
	stderr := &claudeModelStderrBuffer{limit: claudeModelSessionStderrLimit}
	cmd := ownedCommand(procCtx, inv, args...)
	cmd.Dir = dir
	cmd.WaitDelay = claudeModelSessionPipeDrain
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdinRead, stdoutWrite, stderr
	startErr := process.Start(cmd)
	_ = stdinRead.Close()
	_ = stdoutWrite.Close()
	if startErr != nil {
		cancel()
		_ = stdinWrite.Close()
		_ = stdoutRead.Close()
		return nil, fmt.Errorf("Claude could not be started: %w", ExplainExecError(startErr))
	}
	if logger != nil {
		logRuntimeLaunch(logger, "claude", "model-session", cmd)
	}
	p := &claudeModelProcess{
		cmd:    cmd,
		stdin:  stdinWrite,
		stdout: stdoutRead,
		stderr: stderr,
		exited: make(chan struct{}),
		cancel: cancel,
	}
	go func() {
		waitErr := cmd.Wait()
		p.waitMu.Lock()
		p.waitErr = waitErr
		p.waitMu.Unlock()
		close(p.exited)
	}()
	return p, nil
}

func (p *claudeModelProcess) gone() bool {
	select {
	case <-p.exited:
		return true
	default:
		return false
	}
}

func (p *claudeModelProcess) exitError() error {
	p.waitMu.Lock()
	defer p.waitMu.Unlock()
	return p.waitErr
}

func claudeWaitDone(done <-chan struct{}, limit time.Duration) bool {
	timer := time.NewTimer(limit)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func (p *claudeModelProcess) stop() {
	p.stopOnce.Do(func() {
		go func() { _ = p.stdin.Close() }()
		if !claudeWaitDone(p.exited, claudeModelSessionExitWait) {
			_ = process.Signal(p.cmd, syscall.SIGTERM)
			if !claudeWaitDone(p.exited, claudeModelSessionTermWait) {
				_ = process.Signal(p.cmd, syscall.SIGKILL)
				go func() { _ = p.stdout.Close() }()
				<-p.exited
			}
		}
		if !process.WaitEmpty(p.cmd, 100*time.Millisecond) {
			_ = process.Signal(p.cmd, syscall.SIGKILL)
		}
		confirmed := process.WaitEmpty(p.cmd, claudeModelSessionGroupWait)
		_ = p.stdout.Close()
		if confirmed {
			p.release()
		}
	})
}

func (p *claudeModelProcess) release() {
	p.releaseOnce.Do(func() {
		if p.cancel != nil {
			p.cancel()
		}
		process.Release(p.cmd)
		if p.releaseTemp != nil {
			_ = p.releaseTemp()
		}
	})
}

type claudeSessionResult struct {
	IsError          bool            `json:"is_error"`
	TerminalReason   string          `json:"terminal_reason"`
	APIErrorStatus   float64         `json:"api_error_status"`
	Result           string          `json:"result"`
	StructuredOutput json.RawMessage `json:"structured_output"`
	Usage            *struct {
		InputTokens              int64 `json:"input_tokens"`
		CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
		CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
		OutputTokens             int64 `json:"output_tokens"`
		ReasoningTokens          int64 `json:"reasoning_tokens"`
		ThinkingTokens           int64 `json:"thinking_tokens"`
		OutputTokensDetails      *struct {
			ThinkingTokens int64 `json:"thinking_tokens"`
		} `json:"output_tokens_details"`
	} `json:"usage"`
	ModelUsage map[string]json.RawMessage `json:"modelUsage"`
}

func (r claudeSessionResult) singleModel() string {
	if len(r.ModelUsage) != 1 {
		return ""
	}
	for model := range r.ModelUsage {
		return model
	}
	return ""
}

type claudeSessionBlockState struct {
	blockType   string
	toolName    string
	jsonStarted bool
	nonJSONText bool
}

type claudeSessionTurnStream struct {
	streamed    string
	overflowed  bool
	finalResult *claudeSessionResult
}

func readClaudeSessionStreamLine(r *bufio.Reader, maxBytes int) ([]byte, bool, error) {
	var buf []byte
	for {
		chunk, err := r.ReadSlice('\n')
		if len(buf)+len(chunk) > maxBytes {
			return nil, true, nil
		}
		buf = append(buf, chunk...)
		if err == nil {
			return bytes.TrimRight(buf, "\r\n"), false, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		return bytes.TrimRight(buf, "\r\n"), false, err
	}
}

func readClaudeSessionTurnStream(
	reader *bufio.Reader,
	structured bool,
	maxOutputChars int,
	onDelta func(string),
	onOverflow func(),
) claudeSessionTurnStream {
	var (
		out                    claudeSessionTurnStream
		streamed               strings.Builder
		streamRunes            int
		blankRun               int
		blocks                 = map[int]*claudeSessionBlockState{}
		sawStructuredToolDelta bool
	)
	for {
		line, oversized, readErr := readClaudeSessionStreamLine(reader, claudeModelSessionMaxLineBytes)
		if oversized {
			out.overflowed = true
			onOverflow()
			break
		}
		if trimmed := bytes.TrimSpace(line); len(trimmed) > 0 {
			var envelope struct {
				Type            string          `json:"type"`
				ParentToolUseID string          `json:"parent_tool_use_id"`
				Event           json.RawMessage `json:"event"`
			}
			if json.Unmarshal(trimmed, &envelope) == nil {
				switch envelope.Type {
				case "result":
					var res claudeSessionResult
					if json.Unmarshal(trimmed, &res) == nil {
						out.finalResult = &res
					}
				case "stream_event":
					if envelope.ParentToolUseID == "" && len(envelope.Event) > 0 {
						delta := extractClaudeSessionDelta(envelope.Event, structured, blocks, &sawStructuredToolDelta)
						if delta != "" {
							remaining := claudeModelSessionMaxBuffer - streamed.Len()
							if len(delta) > remaining {
								if remaining > 0 {
									streamed.WriteString(delta[:remaining])
								}
								out.overflowed = true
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
							if blankRun >= claudeModelSessionBlankRun || (maxOutputChars > 0 && streamRunes > maxOutputChars) {
								out.overflowed = true
							}
							if out.overflowed {
								onOverflow()
							} else if onDelta != nil {
								onDelta(delta)
							}
						}
					}
				}
			}
		}
		if out.overflowed || out.finalResult != nil || readErr != nil {
			break
		}
	}
	out.streamed = streamed.String()
	return out
}

func extractClaudeSessionDelta(
	raw json.RawMessage,
	structured bool,
	blocks map[int]*claudeSessionBlockState,
	sawStructuredToolDelta *bool,
) string {
	var event struct {
		Type         string `json:"type"`
		Index        int    `json:"index"`
		ContentBlock *struct {
			Type string `json:"type"`
			Name string `json:"name"`
		} `json:"content_block"`
		Delta *struct {
			Type        string `json:"type"`
			Text        string `json:"text"`
			PartialJSON string `json:"partial_json"`
		} `json:"delta"`
	}
	if json.Unmarshal(raw, &event) != nil {
		return ""
	}
	switch event.Type {
	case "content_block_start":
		if event.ContentBlock != nil {
			blocks[event.Index] = &claudeSessionBlockState{
				blockType: event.ContentBlock.Type,
				toolName:  event.ContentBlock.Name,
			}
		}
		return ""
	case "content_block_stop":
		delete(blocks, event.Index)
		return ""
	case "content_block_delta":
		if event.Delta == nil {
			return ""
		}
		block := blocks[event.Index]
		if structured {
			switch event.Delta.Type {
			case "input_json_delta":
				if event.Delta.PartialJSON == "" {
					return ""
				}
				if block != nil && block.blockType == "tool_use" && block.toolName != "" && block.toolName != "StructuredOutput" {
					return ""
				}
				*sawStructuredToolDelta = true
				return event.Delta.PartialJSON
			case "text_delta":
				if event.Delta.Text == "" || *sawStructuredToolDelta {
					return ""
				}
				if block == nil {
					block = &claudeSessionBlockState{blockType: "text"}
					blocks[event.Index] = block
				}
				if block.nonJSONText {
					return ""
				}
				if block.jsonStarted {
					return event.Delta.Text
				}
				trimmed := strings.TrimLeft(event.Delta.Text, " \t\r\n")
				if trimmed == "" {
					return ""
				}
				if trimmed[0] == '{' {
					block.jsonStarted = true
					return trimmed
				}
				block.nonJSONText = true
				return ""
			default:
				return ""
			}
		}
		if event.Delta.Type == "text_delta" {
			return event.Delta.Text
		}
		return ""
	default:
		return ""
	}
}

func (s *claudeModelSession) runTurn(ctx context.Context, call ClaudeModelCall) (ClaudeModelAnswer, int64, error) {
	stopWatch := context.AfterFunc(ctx, func() {
		go s.proc.stop()
	})
	defer stopWatch()

	wireMessage, err := json.Marshal(map[string]any{
		"type": "user",
		"message": map[string]any{
			"role":    "user",
			"content": call.Input,
		},
	})
	if err != nil {
		return ClaudeModelAnswer{}, 0, err
	}
	if _, err := s.proc.stdin.Write(append(wireMessage, '\n')); err != nil {
		return ClaudeModelAnswer{}, 0, s.failureError(ctx, "", err)
	}

	turnStream := readClaudeSessionTurnStream(s.reader, s.structured, call.MaxOutputChars, call.OnDelta, func() {
		go s.proc.stop()
	})
	answer := ClaudeModelAnswer{Model: s.model}
	var totalInput int64
	if turnStream.finalResult != nil {
		if m := turnStream.finalResult.singleModel(); m != "" {
			s.model = m
			answer.Model = m
		}
		if u := turnStream.finalResult.Usage; u != nil {
			input := max(u.InputTokens, 0)
			cacheRead := max(u.CacheReadInputTokens, 0)
			cacheWrite := max(u.CacheCreationInputTokens, 0)
			output := max(u.OutputTokens, 0)
			var detailThinking int64
			if u.OutputTokensDetails != nil {
				detailThinking = max(u.OutputTokensDetails.ThinkingTokens, 0)
			}
			totalInput = input + cacheRead + cacheWrite
			answer.Input = totalInput
			answer.CachedInput = cacheRead
			answer.CacheWrite = cacheWrite
			answer.Output = output
			answer.Reasoning = min(max(u.ReasoningTokens, u.ThinkingTokens, detailThinking, 0), output)
		}
	}

	if ctx.Err() != nil {
		answer.Text = truncateBytes(turnStream.streamed, claudeModelSessionPartialBytes)
		return answer, totalInput, context.Cause(ctx)
	}
	if turnStream.overflowed {
		answer.Text = truncateBytes(turnStream.streamed, claudeModelSessionPartialBytes)
		return answer, totalInput, ErrClaudeModelOutputLimit
	}
	if turnStream.finalResult == nil {
		claudeWaitDone(s.proc.exited, claudeModelSessionExitWait)
		answer.Text = truncateBytes(turnStream.streamed, claudeModelSessionPartialBytes)
		return answer, totalInput, s.failureError(ctx, "", s.proc.exitError())
	}
	if turnStream.finalResult.IsError {
		var diag RuntimeFailureDiagnostics
		if turnStream.finalResult.APIErrorStatus != 0 {
			status := int(turnStream.finalResult.APIErrorStatus)
			diag.StatusCode = &status
		}
		failureCode := ""
		if strings.TrimSpace(turnStream.finalResult.TerminalReason) == "prompt_too_long" {
			failureCode = "context_too_long"
		}
		msg := strings.TrimSpace(turnStream.finalResult.Result)
		if msg == "" {
			msg = "Claude session turn failed"
		}
		return answer, totalInput, &ClaudeModelFailureError{
			FailureCode: failureCode,
			Message:     msg,
			Stderr:      s.proc.stderr.text(),
			Diagnostics: diag,
		}
	}

	text := turnStream.finalResult.Result
	if s.structured {
		raw := bytes.TrimSpace(turnStream.finalResult.StructuredOutput)
		if len(raw) > 0 && !bytes.Equal(raw, []byte("null")) {
			text = string(raw)
		}
	}
	if len(text) > claudeModelSessionMaxBuffer || (call.MaxOutputChars > 0 && utf8.RuneCountInString(text) > call.MaxOutputChars) {
		answer.Text = truncateBytes(text, claudeModelSessionPartialBytes)
		return answer, totalInput, ErrClaudeModelOutputLimit
	}
	if strings.TrimSpace(text) == "" {
		return answer, totalInput, &ClaudeModelFailureError{
			Message: "Runtime exited without a reply",
			Stderr:  s.proc.stderr.text(),
		}
	}
	answer.Text = text
	return answer, totalInput, nil
}

func (s *claudeModelSession) failureError(ctx context.Context, resultErr string, ioErr error) error {
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	stderrText := s.proc.stderr.text()
	msg := strings.TrimSpace(resultErr)
	if msg == "" {
		msg = strings.TrimSpace(stderrText)
	}
	if msg == "" {
		if ioErr != nil {
			msg = "Claude session failed: " + ioErr.Error()
		} else {
			msg = "Claude exited before the turn finished"
		}
	}
	return &ClaudeModelFailureError{
		Message: msg,
		Stderr:  stderrText,
	}
}
