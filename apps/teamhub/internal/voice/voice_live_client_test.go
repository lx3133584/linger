package voice

import (
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

// The Runtime offers page tools only when the live context names web, so a
// session the Mobile App created must reach it as mobile.
func TestLiveContextNamesTheSessionClient(t *testing.T) {
	for _, tc := range []struct {
		client string
		want   teamhubinternal.VoiceLiveContextClient
	}{
		{voicemedia.ClientWeb, teamhubinternal.VoiceLiveContextClientWeb},
		{voicemedia.ClientMobile, teamhubinternal.VoiceLiveContextClientMobile},
		{"", teamhubinternal.VoiceLiveContextClientWeb},
	} {
		got := liveContextClient(voicelive.Session{Client: tc.client})
		if got == nil || *got != tc.want {
			t.Fatalf("client %q = %v, want %q", tc.client, got, tc.want)
		}
	}
}

func TestBuildLiveContextBaseProjectsCascadedFields(t *testing.T) {
	session := voicelive.Session{
		ID:           "vs_cascaded_1",
		TenantID:     "ten_1",
		RoomID:       "room_1",
		HumanActorID: "act_human",
		Agent:        store.Actor{ID: "act_agent", DisplayName: "Linger"},
		Client:       voicemedia.ClientWeb,
		LiveEngine:   voicemedia.LiveEngineCascaded,
	}
	ctx := buildLiveContextBase(
		session,
		"Private",
		voicelive.UserMemory{Name: "Bo"},
		nil,
		[]voicelive.HistoryMessage{{Role: "user", Text: "Hello"}},
	)
	if ctx.LiveEngine == nil || *ctx.LiveEngine != teamhubinternal.Cascaded {
		t.Fatalf("LiveEngine = %v, want cascaded", ctx.LiveEngine)
	}
	if ctx.TenantId == nil || *ctx.TenantId != "ten_1" {
		t.Fatalf("TenantId = %v, want ten_1", ctx.TenantId)
	}
	if ctx.OwnerActorId == nil || *ctx.OwnerActorId != "act_human" {
		t.Fatalf("OwnerActorId = %v, want act_human", ctx.OwnerActorId)
	}
	if ctx.AgentActorId == nil || *ctx.AgentActorId != "act_agent" {
		t.Fatalf("AgentActorId = %v, want act_agent", ctx.AgentActorId)
	}
	if !strings.Contains(ctx.Instructions, "Cascaded Speech Pipeline Constraints") {
		t.Fatalf("expected cascaded instructions, got: %s", ctx.Instructions)
	}
	if len(ctx.History) != 1 || ctx.History[0].Text != "Hello" {
		t.Fatalf("unexpected history: %+v", ctx.History)
	}

	// Default / xAI session selects xai engine and non-cascaded instructions.
	session.LiveEngine = ""
	xaiCtx := buildLiveContextBase(session, "Private", voicelive.UserMemory{Name: "Bo"}, nil, nil)
	if xaiCtx.LiveEngine == nil || *xaiCtx.LiveEngine != teamhubinternal.Xai {
		t.Fatalf("default LiveEngine = %v, want xai", xaiCtx.LiveEngine)
	}
	if strings.Contains(xaiCtx.Instructions, "Cascaded Speech Pipeline Constraints") {
		t.Fatalf("unexpected cascaded instructions on xAI session")
	}
}
