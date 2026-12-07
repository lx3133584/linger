import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";

import type { VoiceModeModes } from "./voice-mode-session";

/** The Human's Voice Mode choice; it defaults to xAI Live. */
export interface VoiceModePreferences {
  /** Whether Voice Settings uses Cloud (xAI Live) rather than Local speech. */
  readonly liveEnabled?: boolean;
}

/** The Voice Mode kinds a policy offers: dictation, or live (xAI or cascaded Standard). */
export function voiceModes(
  policy: TeamHubVoiceMediaPolicy | undefined,
  preferences?: VoiceModePreferences,
): VoiceModeModes {
  const dictation = policy?.voice_media_supported === true;
  const xaiLive =
    (preferences?.liveEnabled ?? true) && policy?.live_supported === true;
  if (xaiLive) {
    return { dictation, live: true };
  }
  // Cascaded Live (local speech, the model, local speech synthesis) runs when
  // xAI Live is not chosen or has no key.
  if (policy?.cascaded_live_supported === true) {
    return { dictation, live: true, liveEngine: "cascaded" };
  }
  return { dictation, live: false };
}

/** Whether a policy offers any Voice Mode the Human has switched on. */
export function voiceModeAvailable(
  policy: TeamHubVoiceMediaPolicy,
  preferences?: VoiceModePreferences,
) {
  const modes = voiceModes(policy, preferences);
  return modes.dictation || modes.live;
}
