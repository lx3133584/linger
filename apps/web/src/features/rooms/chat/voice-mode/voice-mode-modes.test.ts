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
  it("runs cascaded Live when xAI Live has no key", () => {
    expect(voiceModes(makePolicy(), { liveEnabled: true })).toEqual({
      dictation: true,
      live: true,
      liveEngine: "cascaded",
    });
  });

  it("uses xAI Live for Cloud and cascaded Live for Local", () => {
    const bothSupported = makePolicy({
      live_supported: true,
      cascaded_live_supported: true,
    });
    expect(voiceModes(bothSupported, { liveEnabled: true })).toEqual({
      dictation: true,
      live: true,
    });
    expect(voiceModes(bothSupported, { liveEnabled: false })).toEqual({
      dictation: true,
      live: true,
      liveEngine: "cascaded",
    });
  });

  it("offers dictation alone when no Live engine is available", () => {
    const policy = makePolicy({ cascaded_live_supported: false });
    expect(voiceModes(policy, { liveEnabled: false })).toEqual({
      dictation: true,
      live: false,
    });
    expect(
      voiceModeAvailable(
        makePolicy({
          cascaded_live_supported: false,
          voice_media_supported: false,
        }),
      ),
    ).toBe(false);
  });
});
