import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubEventSync } from "@/features/rooms/event-sync";
import {
  VoiceControlContext,
  type VoiceControlContextValue,
} from "@/features/rooms/voice-control/voice-control-context";
import {
  deviceStorageKey,
  readLiveModeEnabled,
} from "@/features/rooms/voice-control/voice-control-storage";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechView,
  TeamHubVoiceMediaPolicy,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { VoiceSettingsPage } from "./voice-settings-page";
import { resolveSpeechComputer } from "./voice-settings-queries";

const audioMeter = vi.hoisted(() => ({
  dispose: vi.fn(),
  listener: undefined as ((level: number) => void) | undefined,
}));

vi.mock("@/features/rooms/chat/voice-mode/voice-media-room", () => ({
  observeAudioLevel: (
    _track: MediaStreamTrack,
    update: (level: number) => void,
  ) => {
    audioMeter.listener = update;
    return audioMeter.dispose;
  },
}));

const tenantId = "tenant-northstar";
const computerId = "comp-studio";
const voiceSettingsPath = "/v0/tenants/{tenantId}/voice-settings";
const voicePolicyPath = "/v0/tenants/{tenantId}/voice-media-policy";
const localSpeechPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech";
const localSpeechActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions";
const localTtsActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions";

function senseVoiceModel(
  overrides: Partial<TeamHubLocalSpeechModel> = {},
): TeamHubLocalSpeechModel {
  return {
    active: false,
    commercial_notice:
      "Custom license (FunASR MODEL_LICENSE v1.1); user opt-in download only.",
    disk_size_bytes: 248_512_512,
    engine: "sherpa-onnx",
    gpu_supported: false,
    id: "sensevoice-small",
    language_count: 5,
    languages: ["zh", "en", "ja", "ko", "yue"],
    license: "FunASR-MODEL-LICENSE-1.1",
    license_url:
      "https://huggingface.co/FunAudioLLM/SenseVoiceSmall/blob/main/MODEL_LICENSE",
    name: "SenseVoice Small (INT8)",
    quality_rating: "fast-cjk",
    ram_estimate_bytes: 629_145_600,
    state: "absent",
    vram_estimate_bytes: 0,
    ...overrides,
  };
}

function whisperModel(
  overrides: Partial<TeamHubLocalSpeechModel> = {},
): TeamHubLocalSpeechModel {
  return {
    active: true,
    commercial_notice: null,
    disk_size_bytes: 601_882_624,
    engine: "whisper.cpp",
    gpu_supported: true,
    id: "whisper-large-v3-turbo",
    language_count: 99,
    languages: ["auto"],
    license: "MIT",
    license_url:
      "https://huggingface.co/openai/whisper-large-v3-turbo/blob/main/LICENSE",
    name: "Whisper Large v3 Turbo (Q5_0)",
    quality_rating: "high-multilingual",
    ram_estimate_bytes: 1_288_490_188,
    state: "loaded",
    vram_estimate_bytes: 1_073_741_824,
    ...overrides,
  };
}

function speechView(
  overrides: Partial<TeamHubLocalSpeechView> = {},
): TeamHubLocalSpeechView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Studio Mac",
      status: "online",
    },
    config: {
      keep_loaded_seconds: 900,
      language: "auto",
      model_id: "whisper-large-v3-turbo",
      use_gpu: true,
    },
    models: [senseVoiceModel(), whisperModel()],
    observed_at: "2026-11-26T13:20:00Z",
    runtime: {
      active_model: "whisper-large-v3-turbo",
      active_sessions: 0,
      effective_device: "metal",
      engine: "whisper.cpp",
      fallback_detail: null,
      idle_remaining_seconds: 850,
      keep_loaded_seconds: 900,
      ram_used_bytes: 800_000_000,
      requested_device: "gpu",
      running: true,
      state: "loaded",
      vram_used_bytes: 900_000_000,
    },
    tool_version: "0.1.0.dev60",
    viewer_is_owner: true,
    ...overrides,
  };
}

interface Fixture {
  actions: unknown[];
  policy: TeamHubVoiceMediaPolicy;
  runtime: TestTeamHubRuntime;
  settings: TeamHubVoiceSettings;
  settingsUpdates: unknown[];
  view: TeamHubLocalSpeechView;
}

function setupFixture(options?: {
  policy?: Partial<TeamHubVoiceMediaPolicy>;
  settings?: Partial<TeamHubVoiceSettings>;
  view?: Partial<TeamHubLocalSpeechView>;
}): Fixture {
  const runtime = createTestTeamHubRuntime();
  const template = runtime.seed.localComputers[0]!;
  const view = speechView(options?.view);
  runtime.seed.localComputers = [
    {
      ...template,
      computer_id: view.computer.computer_id,
      display_name: view.computer.display_name,
      status: view.computer.status,
    },
  ];
  const fixture: Fixture = {
    actions: [],
    policy: {
      active_speech_provider: "local",
      local_speech_available: true,
      local_speech_enabled: true,
      local_speech_ready: true,
      soniox_key: { can_save: true, source: "none" },
      voice_available: true,
      voice_media_supported: true,
      xai_key: { can_save: true, source: "none" },
      ...options?.policy,
    },
    runtime,
    settings: {
      keep_loaded_seconds: 900,
      language: "auto",
      local_computer_id: view.computer.computer_id,
      local_model_id: "whisper-large-v3-turbo",
      silence_timeout_seconds: 0,
      speech_provider: "local",
      use_gpu: true,
      ...options?.settings,
    },
    settingsUpdates: [],
    view,
  };

  runtime.server
    .on("GET", voicePolicyPath, () => fixture.policy)
    .on("GET", voiceSettingsPath, () => fixture.settings)
    .on("PUT", voiceSettingsPath, ({ body }) => {
      fixture.settingsUpdates.push(body);
      fixture.settings = {
        ...fixture.settings,
        ...(body as Partial<TeamHubVoiceSettings>),
      };
      return fixture.settings;
    })
    .on("GET", localSpeechPath, () => fixture.view)
    .on("POST", localSpeechActionPath, ({ body }) => {
      fixture.actions.push(body);
      const action = (body as { action: string; model_id?: string }).action;
      return Response.json(
        {
          action,
          computer_id: fixture.view.computer.computer_id,
          model_id: (body as { model_id?: string }).model_id,
        },
        { status: 202 },
      );
    })
    .on("POST", localTtsActionPath, ({ body }) => {
      const action = (body as { action: string; model_id?: string }).action;
      return Response.json(
        {
          action,
          computer_id: fixture.view.computer.computer_id,
          model_id: (body as { model_id?: string }).model_id,
        },
        { status: 202 },
      );
    });

  return fixture;
}

function renderVoicePage(
  fixture: Fixture,
  options?: {
    initialEntry?: string;
    voiceControl?: VoiceControlContextValue | null;
  },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fixture.runtime}>
          <TeamHubEventSync />
          <VoiceControlContext value={options?.voiceControl ?? null}>
            <MemoryRouter
              initialEntries={[
                options?.initialEntry ?? `/t/${tenantId}/settings/voice`,
              ]}
            >
              <Routes>
                <Route
                  element={<VoiceSettingsPage />}
                  path="/t/:tenantId/settings/voice"
                />
                <Route
                  element={<div>Computers page</div>}
                  path="/t/:tenantId/settings/computers"
                />
              </Routes>
            </MemoryRouter>
          </VoiceControlContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  window.localStorage.clear();
  audioMeter.listener = undefined;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: undefined,
  });
});

async function findListening(): Promise<HTMLElement> {
  return screen.findByRole("region", { name: "Listening" });
}

function speechRow(container: HTMLElement, modelId: string): HTMLElement {
  const row = container.querySelector(`[data-speech-model="${modelId}"]`);
  if (!(row instanceof HTMLElement)) throw new Error(`no row ${modelId}`);
  return row;
}

async function findSpeechRow(
  container: HTMLElement,
  modelId: string,
): Promise<HTMLElement> {
  return waitFor(() => speechRow(container, modelId));
}

function sourceRadio(source: "cloud" | "local"): HTMLElement {
  const radio = screen
    .getByRole("radiogroup", { name: "Voice mode" })
    .querySelector(`[data-voice-source="${source}"]`);
  if (!(radio instanceof HTMLElement)) throw new Error(`no ${source} radio`);
  return radio;
}

function sourcePanel(source: "cloud" | "local"): HTMLElement | null {
  return document.querySelector(`[data-voice-source-panel="${source}"]`);
}

function providerKeyRow(keys: HTMLElement, provider: "soniox" | "xai") {
  return keys.querySelector(
    `[data-voice-provider-key="${provider}"]`,
  ) as HTMLElement;
}

describe("VoiceSettingsPage", () => {
  it("shows the Local panel for a saved local choice and switches to Cloud on click", async () => {
    const fixture = setupFixture({
      policy: { xai_key: { can_save: true, source: "stored" } },
    });
    renderVoicePage(fixture);

    const listening = await findListening();
    await findSpeechRow(listening, "whisper-large-v3-turbo");
    expect(sourceRadio("local")).toHaveAttribute("aria-checked", "true");
    expect(sourceRadio("cloud")).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByRole("region", { name: "Speaking" }),
    ).toBeInTheDocument();
    expect(sourcePanel("cloud")).toBeNull();
    expect(screen.queryByRole("region", { name: "Servers" })).toBeNull();
    await waitFor(() => expect(readLiveModeEnabled(tenantId)).toBe(false));

    fireEvent.click(sourceRadio("cloud"));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        speech_provider: "cloud",
      }),
    );
    expect(readLiveModeEnabled(tenantId)).toBe(true);
    const keys = await screen.findByRole("region", { name: "Servers" });
    expect(sourcePanel("local")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Advanced & hardware/u }),
    ).not.toBeInTheDocument();
    const xai = providerKeyRow(keys, "xai");
    const soniox = providerKeyRow(keys, "soniox");
    expect(within(xai).getByText("Ready")).toBeInTheDocument();
    expect(
      within(xai).getByRole("button", { name: "xAI" }),
    ).toHaveAccessibleDescription("Live");
    expect(
      within(soniox).getByRole("button", { name: "Soniox" }),
    ).toHaveAccessibleDescription("Meeting recording");
    expect(within(xai).getByRole("button", { name: "xAI" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(within(xai).queryByRole("button", { name: "Replace" })).toBeNull();
    expect(within(soniox).getByText("Not set")).toBeInTheDocument();
    expect(
      within(keys).getByRole("combobox", { name: "Language" }),
    ).toBeInTheDocument();
  });

  it("swaps the saved key mask for one replacement field and clears cancelled drafts", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        xai_key: { can_save: true, source: "stored" },
      },
      settings: { speech_provider: "cloud" },
    });
    renderVoicePage(fixture);

    const keys = await screen.findByRole("region", { name: "Servers" });
    const xai = providerKeyRow(keys, "xai");
    const soniox = providerKeyRow(keys, "soniox");

    const toggle = within(xai).getByRole("button", { name: "xAI" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(xai).getByText("••••••••••••")).not.toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(xai).getByText("••••••••••••")).toBeVisible();
    expect(within(xai).queryByLabelText("xAI API key")).toBeNull();

    fireEvent.click(within(xai).getByRole("button", { name: "Replace" }));
    expect(within(xai).queryByText("••••••••••••")).toBeNull();
    const input = within(xai).getByLabelText("xAI API key");
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("placeholder", "Paste a new API key");
    fireEvent.change(input, { target: { value: "discarded-test-key" } });
    fireEvent.click(within(xai).getByRole("button", { name: "Cancel" }));
    expect(within(xai).getByText("••••••••••••")).toBeInTheDocument();
    fireEvent.click(within(xai).getByRole("button", { name: "Replace" }));
    expect(within(xai).getByLabelText("xAI API key")).toHaveValue("");

    fireEvent.click(within(soniox).getByRole("button", { name: "Soniox" }));
    expect(within(soniox).queryByText("Current key")).not.toBeInTheDocument();
    expect(within(soniox).getByLabelText("Soniox API key")).toHaveAttribute(
      "placeholder",
      "Paste your API key",
    );
  });

  it("switches from Cloud to Local on the resolved Computer and stops xAI Live", async () => {
    const fixture = setupFixture({
      policy: { active_speech_provider: "cloud" },
      settings: { speech_provider: "auto" },
    });
    renderVoicePage(fixture);

    await screen.findByRole("region", { name: "Servers" });
    expect(sourceRadio("cloud")).toHaveAttribute("aria-checked", "true");
    await waitFor(() => expect(readLiveModeEnabled(tenantId)).toBe(true));

    await waitFor(() => expect(sourceRadio("local")).toBeEnabled());
    fireEvent.click(sourceRadio("local"));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        local_computer_id: computerId,
        speech_provider: "local",
      }),
    );
    expect(readLiveModeEnabled(tenantId)).toBe(false);
    expect(await findListening()).toBeInTheDocument();
    await waitFor(() =>
      expect(fixture.actions).toContainEqual(
        expect.objectContaining({ action: "configure" }),
      ),
    );
  });

  it("saves a provider key inline and shows it as ready", async () => {
    const fixture = setupFixture({
      policy: { active_speech_provider: "cloud" },
      settings: { speech_provider: "cloud" },
    });
    fixture.runtime.server.on(
      "PUT",
      "/v0/voice-provider-keys/{provider}",
      () => {
        fixture.policy = {
          ...fixture.policy,
          soniox_key: { can_save: true, source: "stored" },
        };
        return { ok: true };
      },
    );
    renderVoicePage(fixture);

    const keys = await screen.findByRole("region", { name: "Servers" });
    const soniox = providerKeyRow(keys, "soniox");
    fireEvent.click(within(soniox).getByRole("button", { name: "Soniox" }));
    fireEvent.change(within(soniox).getByLabelText("Soniox API key"), {
      target: { value: "soniox-test-key" },
    });
    fireEvent.click(within(soniox).getByRole("button", { name: "Save key" }));

    expect(await within(soniox).findByText("Ready")).toBeInTheDocument();
    expect(
      within(soniox).getByRole("button", { name: "Replace" }),
    ).toBeInTheDocument();
    expect(fixture.settingsUpdates).toEqual([]);
  });

  it("offers no key action for a key the server sets", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        soniox_key: { can_save: false, source: "environment" },
      },
      settings: { speech_provider: "cloud" },
    });
    renderVoicePage(fixture);

    const keys = await screen.findByRole("region", { name: "Servers" });
    const soniox = providerKeyRow(keys, "soniox");
    expect(within(soniox).getByText("Set by your server")).toBeInTheDocument();
    fireEvent.click(within(soniox).getByRole("button", { name: "Soniox" }));
    expect(within(soniox).getByText("••••••••••••")).toBeVisible();
    expect(
      within(soniox).queryByRole("button", { name: "Replace" }),
    ).toBeNull();
    expect(within(soniox).queryByLabelText("Soniox API key")).toBeNull();
  });

  it("does not mark any model in use when the saved local model is unavailable", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "none",
        local_speech_ready: false,
        soniox_key: { can_save: true, source: "stored" },
      },
      settings: { local_model_id: "missing-model", speech_provider: "local" },
    });
    renderVoicePage(fixture);
    const listening = await findListening();
    await findSpeechRow(listening, "sensevoice-small");
    expect(sourceRadio("local")).toHaveAttribute("aria-checked", "true");
    expect(within(listening).queryByText("In use")).not.toBeInTheDocument();
    expect(fixture.settingsUpdates).toHaveLength(0);
  });

  it.each([
    {
      name: "the Computer's configured model after idle unloading",
      preferred: undefined,
      configured: "qwen3-asr-0.6b",
      selected: "qwen3-asr-0.6b",
    },
    {
      name: "a saved preference over the Computer's configuration",
      preferred: "sensevoice-small",
      configured: "qwen3-asr-0.6b",
      selected: "sensevoice-small",
    },
    {
      name: "the first downloaded model when configuration is unavailable",
      preferred: undefined,
      configured: "missing-model",
      selected: "sensevoice-small",
    },
    {
      name: "no fallback when the saved model is unavailable",
      preferred: "missing-model",
      configured: "qwen3-asr-0.6b",
      selected: undefined,
    },
  ])(
    "marks the model in use like dispatch for $name",
    async ({ preferred, configured, selected }) => {
      const fixture = setupFixture({
        settings: { local_model_id: preferred, speech_provider: "auto" },
        view: {
          config: {
            keep_loaded_seconds: 900,
            language: "auto",
            model_id: configured,
            use_gpu: true,
          },
          models: [
            senseVoiceModel({ state: "idle" }),
            senseVoiceModel({
              id: "qwen3-asr-0.6b",
              name: "Qwen3-ASR 0.6B",
              state: "idle",
            }),
          ],
          runtime: {
            active_sessions: 0,
            keep_loaded_seconds: 900,
            ram_used_bytes: 0,
            requested_device: "gpu",
            running: true,
            state: "standby",
            vram_used_bytes: 0,
          },
        },
      });
      renderVoicePage(fixture);
      const listening = await findListening();
      await findSpeechRow(listening, "sensevoice-small");
      for (const modelId of ["sensevoice-small", "qwen3-asr-0.6b"]) {
        const row = speechRow(listening, modelId);
        const radio = within(row).getByRole("radio");
        if (modelId === selected) {
          expect(within(row).getByText("In use")).toBeInTheDocument();
          expect(radio).toHaveAttribute("aria-checked", "true");
        } else {
          expect(within(row).queryByText("In use")).not.toBeInTheDocument();
          expect(radio).toHaveAttribute("aria-checked", "false");
          expect(radio).toBeEnabled();
        }
      }
      expect(fixture.settingsUpdates).toHaveLength(0);
    },
  );

  it("offers local speech models by capability and names one only when expanded", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture);

    const listening = await findListening();
    const senseRow = await findSpeechRow(listening, "sensevoice-small");
    const whisperRow = speechRow(listening, "whisper-large-v3-turbo");
    const picker = within(listening).getByRole("radiogroup", {
      name: "Speech-to-text",
    });
    expect(
      within(picker)
        .getAllByRole("radio")
        .map((radio) => radio.getAttribute("aria-label")),
    ).toEqual(["Fast", "Multilingual"]);
    expect(
      within(senseRow).getByText("5 languages · 237 MB"),
    ).toBeInTheDocument();
    expect(
      within(whisperRow).getByText("99 languages · 574 MB"),
    ).toBeInTheDocument();
    expect(listening.querySelector("[data-brand]")).toBeNull();
    for (const radio of within(picker).getAllByRole("radio")) {
      expect(radio).not.toHaveTextContent(/SenseVoice|Whisper/u);
    }

    // SenseVoice is not on the Computer: nothing to name or remove yet.
    expect(
      within(senseRow).queryByRole("button", { name: /details$/u }),
    ).not.toBeInTheDocument();

    // The model in use shows only its name and its removal when expanded.
    expect(
      within(whisperRow).getByRole("radio", { name: "Multilingual" }),
    ).toHaveAttribute("aria-checked", "true");
    fireEvent.click(
      within(whisperRow).getByRole("button", { name: "Multilingual details" }),
    );
    expect(
      within(whisperRow).getByText("Whisper Large v3 Turbo (Q5_0)"),
    ).toBeInTheDocument();
    expect(
      within(whisperRow).getByRole("button", {
        name: "Remove from Computer Multilingual",
      }),
    ).toBeInTheDocument();
    expect(within(whisperRow).queryByRole("link")).toBeNull();
  });

  it("executes Download, Cancel, Use, and confirmed Delete actions on speech models inline in the Local panel", async () => {
    const fixture = setupFixture({
      // The saved model is gone, so no row is in use and each offers Use.
      settings: {
        local_model_id: "missing-model",
        speech_provider: "local",
      },
      view: {
        config: {
          keep_loaded_seconds: 900,
          language: "auto",
          model_id: "missing-model",
          use_gpu: true,
        },
        models: [
          senseVoiceModel({ state: "absent" }),
          whisperModel({ active: false, state: "idle" }),
        ],
      },
    });
    renderVoicePage(fixture);

    const modal = await findListening();

    // Download SenseVoice (custom license opens pre-download review dialog first)
    const senseRow = await findSpeechRow(modal, "sensevoice-small");
    fireEvent.click(
      within(senseRow).getByRole("button", {
        name: "Download Fast",
      }),
    );
    const licenseDialog = await screen.findByRole("dialog", {
      name: "Review model license",
    });
    expect(
      within(licenseDialog).getByText("Review model license"),
    ).toBeInTheDocument();
    expect(
      within(licenseDialog).getByText(/^Before downloading SenseVoice, /u),
    ).toBeInTheDocument();
    expect(
      within(licenseDialog).getByRole("link", {
        name: /View FunASR MODEL_LICENSE v1\.1/u,
      }),
    ).toHaveAttribute(
      "href",
      "https://huggingface.co/FunAudioLLM/SenseVoiceSmall/blob/main/MODEL_LICENSE",
    );
    expect(fixture.actions).toEqual([]);
    fireEvent.click(
      within(licenseDialog).getByRole("button", { name: "Agree & download" }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "download",
        include_gpu_engine: false,
        model_id: "sensevoice-small",
      }),
    );

    // Live local-speech invalidation updates row to downloading + Cancel
    fixture.view = speechView({
      models: [
        senseVoiceModel({
          download: {
            bytes_per_second: 12_582_912,
            done_bytes: 124_256_256,
            step: "download",
            total_bytes: 248_512_512,
          },
          state: "downloading",
        }),
        whisperModel({ active: false, state: "idle" }),
      ],
      observed_at: "2026-11-26T13:20:05Z",
    });
    act(() => {
      fixture.runtime.events.emitSignal({
        hint: {
          id: computerId,
          resource: "local-speech",
          tenant_id: tenantId,
        },
        type: "resource.invalidated",
      });
    });

    const progress = await within(senseRow).findByRole("progressbar", {
      name: "Fast download progress",
    });
    await waitFor(() =>
      expect(progress).toHaveAttribute("aria-valuenow", "50"),
    );

    fireEvent.click(
      within(senseRow).getByRole("button", {
        name: "Cancel Fast",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "cancel",
        model_id: "sensevoice-small",
      }),
    );

    // Use Whisper (idle -> saves voice-settings + configure + background load prewarm)
    const whisperRow = speechRow(modal, "whisper-large-v3-turbo");
    fireEvent.click(
      within(whisperRow).getByRole("radio", { name: "Multilingual" }),
    );
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({
        local_computer_id: computerId,
        local_model_id: "whisper-large-v3-turbo",
        speech_provider: "local",
      }),
    );
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "load",
        model_id: "whisper-large-v3-turbo",
        use_gpu: true,
      }),
    );

    // Remove from Computer lives inside the expanded panel and requires ModalDialog confirmation.
    fireEvent.click(
      within(whisperRow).getByRole("button", {
        name: "Multilingual details",
      }),
    );
    fireEvent.click(
      within(whisperRow).getByRole("button", {
        name: "Remove from Computer Multilingual",
      }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Delete speech-to-text model?",
    });
    expect(
      within(dialog).getByText("Delete speech-to-text model?"),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(fixture.actions).toContainEqual({
        action: "remove",
        model_id: "whisper-large-v3-turbo",
      }),
    );
  });

  it("keeps Local chosen when the model in use is removed", async () => {
    const fixture = setupFixture({
      settings: { local_model_id: "sensevoice-small" },
      view: {
        models: [
          senseVoiceModel({ active: true, state: "idle" }),
          whisperModel({ active: false, state: "idle" }),
        ],
      },
    });
    renderVoicePage(fixture);

    const listening = await findListening();
    const senseRow = await findSpeechRow(listening, "sensevoice-small");
    fireEvent.click(
      within(senseRow).getByRole("button", { name: "Fast details" }),
    );
    fireEvent.click(
      within(senseRow).getByRole("button", {
        name: "Remove from Computer Fast",
      }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Delete speech-to-text model?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ local_model_id: "" }),
    );
    expect(fixture.settings.speech_provider).toBe("local");
    expect(sourceRadio("local")).toHaveAttribute("aria-checked", "true");
  });

  it("shows localized GPU fallback notice banner in the Local panel when use_gpu is true and fallback_reason is set", async () => {
    const fixture = setupFixture({
      settings: { use_gpu: true },
      view: {
        runtime: {
          ...speechView().runtime!,
          effective_device: "cpu",
          fallback_reason: "yielded_to_llm",
          requested_device: "gpu",
        },
      },
    });
    renderVoicePage(fixture);

    expect(
      await screen.findByText(
        /yielded GPU memory to the active local LLM and is running on CPU/u,
      ),
    ).toBeInTheDocument();
  });

  it("persists Language in the Local panel", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture);

    const listening = await findListening();
    await findSpeechRow(listening, "whisper-large-v3-turbo");

    fireEvent.click(
      within(listening).getByRole("combobox", { name: "Language" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Japanese" }));
    await waitFor(() =>
      expect(fixture.settingsUpdates).toContainEqual({ language: "ja" }),
    );
  });

  it("keeps microphone selection strictly in localStorage and runs clash-safe Test with full cleanup", async () => {
    const trackStop = vi.fn();
    const fakeStream = {
      getAudioTracks: () => [{ stop: trackStop }],
      getTracks: () => [{ stop: trackStop }],
    } as unknown as MediaStream;

    const getUserMedia = vi.fn(async () => fakeStream);
    const enumerateDevices = vi.fn(async () => [
      {
        deviceId: "mic-usb",
        groupId: "grp-1",
        kind: "audioinput",
        label: "USB Studio Mic",
      },
    ]);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        addEventListener: vi.fn(),
        enumerateDevices,
        getUserMedia,
        removeEventListener: vi.fn(),
      },
    });

    const fixture = setupFixture();
    const { unmount } = renderVoicePage(fixture);

    await screen.findByRole("region", { name: "Microphone" });

    // Select USB mic -> stored in localStorage, NEVER sent to voice-settings API.
    fireEvent.click(screen.getByRole("combobox", { name: "Input" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "USB Studio Mic" }),
    );
    await waitFor(() =>
      expect(window.localStorage.getItem(deviceStorageKey(tenantId))).toContain(
        "mic-usb",
      ),
    );
    expect(fixture.settingsUpdates).toEqual([]);

    // Click Test -> opens getUserMedia, drives level meter, stops cleanly on unmount.
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByRole("button", { name: "Stop test" }),
    ).toBeInTheDocument();

    act(() => {
      audioMeter.listener?.(0.64);
    });
    expect(
      screen.getByRole("meter", { name: "Microphone input level" }),
    ).toHaveAttribute("aria-valuenow", "64");

    unmount();
    expect(audioMeter.dispose).toHaveBeenCalledTimes(1);
    expect(trackStop).toHaveBeenCalledTimes(1);
  });

  it("disables microphone Test with an explanatory hint while a recording is active", async () => {
    const fixture = setupFixture();
    const activeRecordingControl = {
      captureState: {
        capture: { id: "cap-1" },
        status: "recording",
      },
      composerMicrophoneActive: false,
      devices: [],
      listenerStatus: "listening",
      selectedDeviceId: "",
    } as unknown as VoiceControlContextValue;

    renderVoicePage(fixture, { voiceControl: activeRecordingControl });
    await screen.findByRole("region", { name: "Microphone" });

    expect(screen.getByRole("button", { name: "Test" })).toBeDisabled();
    expect(
      screen.getByText(/Microphone is currently in use/u),
    ).toBeInTheDocument();
  });

  it("shows the offline Computer in the Local panel", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "none",
        local_speech_available: false,
        local_speech_ready: false,
      },
      view: {
        available: false,
        computer: {
          computer_id: computerId,
          display_name: "Studio Mac",
          status: "offline",
        },
        models: [],
      },
    });
    renderVoicePage(fixture);

    const listening = await findListening();
    expect(
      await within(listening).findByText("Studio Mac is offline"),
    ).toBeInTheDocument();
  });

  it("shows only the cloud parts, without reading Computers or rendering Advanced & hardware, when the deployment does not offer local speech", async () => {
    const fixture = setupFixture({
      policy: {
        active_speech_provider: "cloud",
        local_speech_available: false,
        local_speech_enabled: false,
        local_speech_ready: false,
        soniox_key: { can_save: true, source: "stored" },
      },
      // A row saved while local speech was on still says local.
      settings: { speech_provider: "local" },
    });
    let speechReads = 0;
    fixture.runtime.server.on("GET", localSpeechPath, () => {
      speechReads += 1;
      return fixture.view;
    });
    renderVoicePage(fixture);

    const keys = await screen.findByRole("region", { name: "Servers" });
    expect(
      screen.getByRole("heading", { level: 1, name: "Voice" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    expect(sourcePanel("local")).toBeNull();
    expect(
      within(keys).getByRole("combobox", { name: "Language" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Advanced & hardware/u }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: "Use GPU" }),
    ).not.toBeInTheDocument();
    expect(speechReads).toBe(0);
  });

  it("prefers an online Computer and falls back to the configured offline Computer when none are online", () => {
    const runtime = createTestTeamHubRuntime();
    const base = runtime.seed.localComputers[0]!;
    const offlineConfigured = {
      ...base,
      computer_id: "comp-offline",
      display_name: "Offline Mac",
      status: "offline" as const,
    };
    const onlineSecondary = {
      ...base,
      computer_id: "comp-online",
      display_name: "Online Studio",
      status: "online" as const,
    };

    expect(
      resolveSpeechComputer({
        computers: [offlineConfigured, onlineSecondary],
        configuredComputerId: "comp-offline",
      })?.computer_id,
    ).toBe("comp-online");

    expect(
      resolveSpeechComputer({
        computers: [offlineConfigured],
        configuredComputerId: "comp-offline",
      })?.computer_id,
    ).toBe("comp-offline");
  });

  it("clears only the device binding when selecting System default without calling disconnectDevice", async () => {
    const usbMic = {
      deviceId: "mic-usb",
      groupId: "grp-1",
      label: "USB Studio Mic",
    };
    const clearDeviceBinding = vi.fn(async () => undefined);
    const disconnectDevice = vi.fn(async () => undefined);
    const voiceControl = {
      boundDevice: usbMic,
      captureState: { status: "idle" },
      clearDeviceBinding,
      composerMicrophoneActive: true,
      devices: [usbMic],
      disconnectDevice,
      listenerStatus: "composer_recording",
      selectedDeviceId: usbMic.deviceId,
    } as unknown as VoiceControlContextValue;
    window.localStorage.setItem(
      deviceStorageKey(tenantId),
      JSON.stringify({ ...usbMic, manual: true }),
    );
    const fixture = setupFixture();
    renderVoicePage(fixture, { voiceControl });

    await screen.findByRole("region", { name: "Microphone" });

    fireEvent.click(screen.getByRole("combobox", { name: "Input" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "System default" }),
    );

    await waitFor(() => expect(clearDeviceBinding).toHaveBeenCalledOnce());
    expect(disconnectDevice).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(deviceStorageKey(tenantId))).toBeNull();
  });

  it("omits the advanced hardware section from Local voice settings", async () => {
    const fixture = setupFixture();
    renderVoicePage(fixture);
    await findListening();

    expect(
      screen.queryByRole("region", { name: "Advanced & hardware" }),
    ).toBeNull();
    expect(screen.queryByRole("switch", { name: "Use GPU" })).toBeNull();
    expect(screen.getByRole("main")).not.toHaveClass("min-h-0");
  });
});
