import { describe, expect, it } from "vitest";

import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";
import { voiceModeAvailable, voiceModes } from "./voice-mode-modes";

function makePolicy(
  overrides: Partial<TeamHubVoiceMediaPolicy> = {},
): TeamHubVoiceMediaPolicy {
  return {
    voice_media_supported: true,
    live_supported: false,
    cascaded_live_supported: true,
    ...overrides,
  };
}

describe("voiceModes", () => {
  it("enables Standard cascaded Live when STT and TTS are on", () => {
    const modes = voiceModes(makePolicy(), {
      liveEnabled: true,
      asrEnabled: true,
      ttsEnabled: true,
    });
    expect(modes).toEqual({
      dictation: true,
      live: true,
      liveEngine: "cascaded",
    });
  });

  it("keeps Standard cascaded Live active when liveEnabled is false (Standard selected over xAI)", () => {
    const modes = voiceModes(makePolicy(), {
      liveEnabled: false,
      asrEnabled: true,
      ttsEnabled: true,
    });
    expect(modes).toEqual({
      dictation: true,
      live: true,
      liveEngine: "cascaded",
    });
    // When both xAI and Standard Live are supported, choosing Standard
    // (liveEnabled = false) selects cascaded Standard Live instead of xAI.
    const bothSupported = voiceModes(
      makePolicy({ live_supported: true, cascaded_live_supported: true }),
      { liveEnabled: false, asrEnabled: true, ttsEnabled: true },
    );
    expect(bothSupported).toEqual({
      dictation: true,
      live: true,
      liveEngine: "cascaded",
    });
  });

  it("falls back to dictation when ttsEnabled is off while keeping xAI Live independent", () => {
    const cascadedOnly = voiceModes(makePolicy(), {
      liveEnabled: false,
      asrEnabled: true,
      ttsEnabled: false,
    });
    expect(cascadedOnly).toEqual({
      dictation: true,
      live: false,
    });

    const withXai = voiceModes(
      makePolicy({ live_supported: true, cascaded_live_supported: true }),
      { liveEnabled: true, asrEnabled: true, ttsEnabled: false },
    );
    expect(withXai).toEqual({
      dictation: true,
      live: true,
    });
  });

  it("disables Standard cascaded Live when asrEnabled is off while keeping xAI Live independent", () => {
    const cascadedOnly = voiceModes(makePolicy(), {
      liveEnabled: true,
      asrEnabled: false,
      ttsEnabled: true,
    });
    expect(cascadedOnly).toEqual({
      dictation: false,
      live: false,
    });
    expect(
      voiceModeAvailable(makePolicy(), {
        liveEnabled: true,
        asrEnabled: false,
        ttsEnabled: true,
      }),
    ).toBe(false);

    const withXai = voiceModes(
      makePolicy({ live_supported: true, cascaded_live_supported: true }),
      { liveEnabled: true, asrEnabled: false, ttsEnabled: true },
    );
    expect(withXai).toEqual({
      dictation: false,
      live: true,
    });
  });
});
