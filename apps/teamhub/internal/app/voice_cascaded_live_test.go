package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

func TestVoiceSessionCreateCascadedLiveEngine(t *testing.T) {
	gin.SetMode(gin.TestMode)
	localTtsDispatch := &voicemedia.SpeechDispatchConfig{
		Provider: "local",
		ModelID:  "sensevoice-small",
		Tts: &voicemedia.TtsDispatchConfig{
			Engine:  voice.TtsEngineLocal,
			ModelID: "kokoro-v1.0-int8",
			Voice:   "zf_xiaoyi",
		},
	}
	cloudAsrLocalTtsDispatch := &voicemedia.SpeechDispatchConfig{
		Provider: "cloud",
		Language: "auto",
		Tts: &voicemedia.TtsDispatchConfig{
			Engine:  voice.TtsEngineLocal,
			ModelID: "kokoro-v1.0-int8",
		},
	}
	systemTtsDispatch := &voicemedia.SpeechDispatchConfig{
		Provider: "local",
		ModelID:  "sensevoice-small",
		Tts: &voicemedia.TtsDispatchConfig{
			Engine: voice.TtsEngineSystem,
		},
	}

	for _, tc := range []struct {
		name           string
		body           string
		resolution     voice.SpeechResolution
		wantStatus     int
		wantErrorCode  string
		wantLiveEngine string
	}{
		{
			name: "rejects unknown live_engine with INVALID_VOICE_LIVE_ENGINE",
			body: `{"purpose":"chat_live","live_engine":"bogus"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             localTtsDispatch,
			},
			wantStatus:    http.StatusBadRequest,
			wantErrorCode: "INVALID_VOICE_LIVE_ENGINE",
		},
		{
			name: "creates cascaded live session with local ASR and local TTS without xAI key",
			body: `{"purpose":"chat_live","live_engine":"cascaded"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             localTtsDispatch,
			},
			wantStatus:     http.StatusCreated,
			wantLiveEngine: voicemedia.LiveEngineCascaded,
		},
		{
			name: "creates cascaded live session with cloud Soniox ASR and local TTS",
			body: `{"purpose":"chat_live","live_engine":"cascaded"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "cloud",
				Dispatch:             cloudAsrLocalTtsDispatch,
			},
			wantStatus:     http.StatusCreated,
			wantLiveEngine: voicemedia.LiveEngineCascaded,
		},
		{
			name: "rejects cascaded live session when no speech provider is active",
			body: `{"purpose":"chat_live","live_engine":"cascaded"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "none",
				Dispatch:             localTtsDispatch,
			},
			wantStatus: http.StatusServiceUnavailable,
		},
		{
			name: "rejects cascaded live session when TTS engine is system",
			body: `{"purpose":"chat_live","live_engine":"cascaded"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             systemTtsDispatch,
			},
			wantStatus: http.StatusServiceUnavailable,
		},
		{
			name: "rejects cascaded live session when TTS dispatch is absent",
			body: `{"purpose":"chat_live","live_engine":"cascaded"}`,
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             &voicemedia.SpeechDispatchConfig{Provider: "local"},
			},
			wantStatus: http.StatusServiceUnavailable,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			plane := &recordingVoicePlane{}
			a := &App{
				voiceMedia: plane,
				// Deliberately omit xAI key to prove cascaded live does not require it.
				voiceKeys: voicekey.New(nil, nil, voicekey.Config{
					Enabled:     true,
					Environment: map[voicekey.Provider]string{voicekey.Soniox: "soniox-key"},
				}, nil),
				resolveRoomSpeech: func(_ context.Context, _, _ string, _ bool) (voice.SpeechResolution, error) {
					return tc.resolution, nil
				},
			}
			engine := gin.New()
			engine.POST("/v0/rooms/:roomId/voice-sessions", func(c *gin.Context) {
				c.Set("request_id", "req-cascaded")
				c.Set(principalKey, principal{})
				a.createVoiceSession(c)
			})

			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodPost, "/v0/rooms/room-1/voice-sessions", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			engine.ServeHTTP(rec, req)

			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d; body = %s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if tc.wantErrorCode != "" {
				var errResp struct {
					Error struct {
						Code string `json:"code"`
					} `json:"error"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil {
					t.Fatalf("decode error body: %v", err)
				}
				if errResp.Error.Code != tc.wantErrorCode {
					t.Fatalf("error.code = %q, want %q", errResp.Error.Code, tc.wantErrorCode)
				}
			}
			if tc.wantLiveEngine == "" {
				if len(plane.created) != 0 {
					t.Fatalf("unexpected voice session created: %+v", plane.created)
				}
				return
			}
			if len(plane.created) != 1 {
				t.Fatalf("created sessions = %d, want 1", len(plane.created))
			}
			var decoded voicemedia.SpeechDispatchConfig
			if err := json.Unmarshal(plane.created[0].SpeechConfig, &decoded); err != nil {
				t.Fatalf("decode speech config: %v", err)
			}
			if decoded.LiveEngine != tc.wantLiveEngine {
				t.Fatalf("speech_config.live_engine = %q, want %q", decoded.LiveEngine, tc.wantLiveEngine)
			}
			if decoded.Tts == nil || decoded.Tts.Engine != voice.TtsEngineLocal {
				t.Fatalf("speech_config.tts = %+v, want local engine", decoded.Tts)
			}
		})
	}
}

func TestBuildVoiceMediaPolicyCascadedLiveSupported(t *testing.T) {
	noKey := voicekey.Status{Source: voicekey.SourceNone}
	hasKey := voicekey.Status{Source: voicekey.SourceEnvironment}
	localTts := &voicemedia.SpeechDispatchConfig{
		Provider: "local",
		Tts:      &voicemedia.TtsDispatchConfig{Engine: voice.TtsEngineLocal, ModelID: "kokoro-v1.0-int8"},
	}
	systemTts := &voicemedia.SpeechDispatchConfig{
		Provider: "local",
		Tts:      &voicemedia.TtsDispatchConfig{Engine: voice.TtsEngineSystem},
	}

	for _, tc := range []struct {
		name             string
		available        bool
		xai              voicekey.Status
		speech           voice.SpeechResolution
		wantCascadedLive bool
		wantLive         bool
	}{
		{
			name:      "local ASR plus local TTS enables cascaded live without xAI key",
			available: true,
			xai:       noKey,
			speech: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				LocalSpeechAvailable: true,
				LocalSpeechReady:     true,
				Dispatch:             localTts,
			},
			wantCascadedLive: true,
			wantLive:         false,
		},
		{
			name:      "cloud Soniox ASR plus local TTS enables cascaded live",
			available: true,
			xai:       hasKey,
			speech: voice.SpeechResolution{
				ActiveSpeechProvider: "cloud",
				Dispatch:             localTts,
			},
			wantCascadedLive: true,
			wantLive:         true,
		},
		{
			name:      "system TTS disables cascaded live",
			available: true,
			xai:       hasKey,
			speech: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             systemTts,
			},
			wantCascadedLive: false,
			wantLive:         true,
		},
		{
			name:      "missing ASR disables cascaded live even with local TTS",
			available: true,
			xai:       noKey,
			speech: voice.SpeechResolution{
				ActiveSpeechProvider: "none",
				Dispatch:             localTts,
			},
			wantCascadedLive: false,
			wantLive:         false,
		},
		{
			name:      "unavailable voice plane disables cascaded live",
			available: false,
			xai:       hasKey,
			speech: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             localTts,
			},
			wantCascadedLive: false,
			wantLive:         false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			policy := buildVoiceMediaPolicy(tc.available, true, noKey, tc.xai, tc.speech, "")
			if policy.CascadedLiveSupported == nil || *policy.CascadedLiveSupported != tc.wantCascadedLive {
				t.Fatalf("CascadedLiveSupported = %v, want %t", policy.CascadedLiveSupported, tc.wantCascadedLive)
			}
			if policy.LiveSupported == nil || *policy.LiveSupported != tc.wantLive {
				t.Fatalf("LiveSupported = %v, want %t", policy.LiveSupported, tc.wantLive)
			}
		})
	}
}
