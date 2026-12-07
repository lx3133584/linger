import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";

import type { VoiceModeModes } from "./voice-mode-session";

/** The Human's Voice Mode switches; each defaults to on. */
export interface VoiceModePreferences {
  readonly asrEnabled?: boolean;
  /** Whether xAI Live is selected over Standard (STT + TTS) in Voice Settings. */
  readonly liveEnabled?: boolean;
  readonly ttsEnabled?: boolean;
}

/** The Voice Mode kinds a policy offers: dictation, or live (xAI or cascaded Standard). */
export function voiceModes(
  policy: TeamHubVoiceMediaPolicy | undefined,
  preferences?: VoiceModePreferences,
): VoiceModeModes {
  const dictation =
    (preferences?.asrEnabled ?? true) && policy?.voice_media_supported === true;
  const xaiLive =
    (preferences?.liveEnabled ?? true) && policy?.live_supported === true;
  if (xaiLive) {
    return { dictation, live: true };
  }
  // Standard (cascaded Live) is the non-xAI engine selected when liveEnabled is
  // false or no xAI key is present, so it depends on STT and TTS switches
  // rather than the xAI liveEnabled preference.
  const cascadedLive =
    (preferences?.asrEnabled ?? true) &&
    (preferences?.ttsEnabled ?? true) &&
    policy?.cascaded_live_supported === true;
  if (cascadedLive) {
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
