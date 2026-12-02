// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";

import { AppSetupDialog } from "./computer-app-setup-dialog";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const baseComputer: TeamHubLocalComputerPage["items"][number] = {
  active_operations: 0,
  computer_id: "computer-1",
  display_name: "My Mac",
  platform: "darwin",
  runtimes: [],
  status: "online",
  upgrade_required: false,
  workspace_grants: [],
};

describe("AppSetupDialog zero-terminal setup", () => {
  it("streams download byte progress, switches Codex login method, and completes OAuth", async () => {
    vi.useFakeTimers();
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const post = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          runtime: "codex",
          phase: "installing",
          progress: { completed: 5_242_880, total: 10_485_760 },
        },
      })
      .mockResolvedValueOnce({
        data: {
          runtime: "codex",
          phase: "awaiting_oauth",
          auth_url: "https://auth.openai.com/oauth/authorize?client_id=abc",
        },
      })
      .mockResolvedValueOnce({
        data: {
          runtime: "codex",
          phase: "awaiting_oauth",
          auth_url: "https://auth.openai.com/codex/device",
          user_code: "ABCD-EFGH",
        },
      });
    const get = vi
      .fn()
      .mockResolvedValueOnce({
        data: { runtime: "codex", phase: "installed" },
      })
      .mockResolvedValueOnce({
        data: { runtime: "codex", phase: "ready" },
      });

    const client = {
      api: { GET: get, POST: post },
    } as unknown as TeamHubClient;
    const queryClient = new QueryClient();
    const onClose = vi.fn();

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider
            runtime={{ client } as unknown as TeamHubRuntime}
          >
            <AppSetupDialog
              app="codex"
              computer={baseComputer}
              onClose={onClose}
              tenantId="tenant-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(post).toHaveBeenCalledWith(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: { runtime: "codex", action: "install" },
      }),
    );
    expect(screen.queryByText(/npm install -g/)).not.toBeInTheDocument();
    const progressbar = screen.getByRole("progressbar");
    expect(progressbar).toHaveAttribute("aria-valuenow", "50");
    expect(screen.getByText("50%")).toBeVisible();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(post).toHaveBeenCalledWith(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: { runtime: "codex", action: "login" },
      }),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Use a code on another device" }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(post).toHaveBeenLastCalledWith(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: { runtime: "codex", action: "login", method: "device" },
      }),
    );

    const signInButton = screen.getByRole("button", {
      name: "Open Codex sign-in page",
    });
    expect(signInButton).toBeVisible();
    expect(screen.getByText("ABCD-EFGH")).toBeVisible();
    fireEvent.click(signInButton);
    expect(openSpy).toHaveBeenCalledWith(
      "https://auth.openai.com/codex/device",
      "_blank",
      "noopener,noreferrer",
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent("Codex is ready");
  });

  it("submits pasted Claude Code authorization codes via submit_code", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({
        data: { runtime: "claude", phase: "installed" },
      })
      .mockResolvedValueOnce({
        data: {
          runtime: "claude",
          phase: "awaiting_oauth",
          auth_url: "https://claude.com/cai/oauth/authorize?client_id=abc",
          accepts_code: true,
        },
      })
      .mockResolvedValueOnce({
        data: {
          runtime: "claude",
          phase: "completing",
        },
      });
    const client = {
      api: { GET: vi.fn(), POST: post },
    } as unknown as TeamHubClient;
    const queryClient = new QueryClient();

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider
            runtime={{ client } as unknown as TeamHubRuntime}
          >
            <AppSetupDialog
              app="claude"
              computer={baseComputer}
              onClose={vi.fn()}
              tenantId="tenant-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      screen.getByRole("button", { name: "Open Claude Code sign-in page" }),
    ).toBeVisible();

    fireEvent.change(screen.getByLabelText("Authorization code"), {
      target: { value: "claude_code_123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(post).toHaveBeenNthCalledWith(
      3,
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: {
          runtime: "claude",
          action: "submit_code",
          code: "claude_code_123",
        },
      }),
    );
  });

  it("auto-updates an incompatible Antigravity runtime directly without terminal commands", async () => {
    vi.useFakeTimers();
    const post = vi.fn().mockResolvedValueOnce({
      data: { runtime: "antigravity", phase: "installing" },
    });
    const get = vi.fn().mockResolvedValueOnce({
      data: { runtime: "antigravity", phase: "ready" },
    });
    const client = {
      api: { GET: get, POST: post },
    } as unknown as TeamHubClient;
    const queryClient = new QueryClient();
    const outdatedComputer: TeamHubLocalComputerPage["items"][number] = {
      ...baseComputer,
      runtimes: [
        {
          type: "antigravity",
          status: "incompatible",
          version: "0.0.1",
          models: [],
        },
      ],
    };

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider
            runtime={{ client } as unknown as TeamHubRuntime}
          >
            <AppSetupDialog
              app="antigravity"
              computer={outdatedComputer}
              onClose={vi.fn()}
              tenantId="tenant-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(post).toHaveBeenCalledWith(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: { runtime: "antigravity", action: "update" },
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Updating Antigravity on My Mac…",
    );
    expect(screen.queryByText("agy update")).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Antigravity is ready",
    );
  });

  it("retries login when web OAuth fails after installation", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({
        data: { runtime: "claude", phase: "installed" },
      })
      .mockRejectedValueOnce(new Error("Could not start web OAuth sign-in"))
      .mockResolvedValueOnce({
        data: {
          runtime: "claude",
          phase: "awaiting_oauth",
          auth_url: "https://claude.ai/oauth/authorize?client_id=retry",
        },
      });
    const client = {
      api: { GET: vi.fn(), POST: post },
    } as unknown as TeamHubClient;
    const queryClient = new QueryClient();

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider
            runtime={{ client } as unknown as TeamHubRuntime}
          >
            <AppSetupDialog
              app="claude"
              computer={baseComputer}
              onClose={vi.fn()}
              tenantId="tenant-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Could not start web OAuth sign-in")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(post).toHaveBeenNthCalledWith(
      3,
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: { runtime: "claude", action: "login" },
      }),
    );
    expect(
      screen.getByRole("button", { name: "Open Claude Code sign-in page" }),
    ).toBeVisible();
  });

  it("falls back to terminal commands when the Computer daemon predates runtime setup", async () => {
    const post = vi.fn().mockRejectedValueOnce(
      new TeamHubError({
        status: 409,
        code: "RUNTIME_SETUP_UNSUPPORTED",
        message: "Upgrade Linger on this Computer to use one-click setup",
      }),
    );
    const client = {
      api: { GET: vi.fn(), POST: post },
    } as unknown as TeamHubClient;
    const queryClient = new QueryClient();

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider
            runtime={{ client } as unknown as TeamHubRuntime}
          >
            <AppSetupDialog
              app="claude"
              computer={baseComputer}
              onClose={vi.fn()}
              tenantId="tenant-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(
      screen.getByText(
        "Update Linger on My Mac to enable one-click install and sign-in, or use the command below.",
      ),
    ).toBeVisible();
    expect(
      screen.getAllByText("curl -fsSL https://claude.ai/install.sh | bash")
        .length,
    ).toBeGreaterThan(0);
  });

  it("directs installed Pi setup to Settings › Models without a duplicate BYOK form", async () => {
    const post = vi.fn();
    const client = {
      api: { GET: vi.fn(), POST: post },
    } as unknown as TeamHubClient;
    const queryClient = new QueryClient();
    const installedPiComputer: TeamHubLocalComputerPage["items"][number] = {
      ...baseComputer,
      runtimes: [
        {
          type: "pi",
          status: "authentication_required",
          version: "1.6.0",
          models: [],
        },
      ],
    };

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider
            runtime={{ client } as unknown as TeamHubRuntime}
          >
            <AppSetupDialog
              app="pi"
              computer={installedPiComputer}
              localModelsHref="/settings/models"
              onClose={vi.fn()}
              tenantId="tenant-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(post).not.toHaveBeenCalled();
    const modelsLink = screen.getByRole("link", {
      name: "Open Settings › Models",
    });
    expect(modelsLink).toHaveAttribute("href", "/settings/models");
  });

  it("runs action=update for a ready runtime with available_version and closes when ready", async () => {
    vi.useFakeTimers();
    const post = vi.fn().mockResolvedValueOnce({
      data: {
        runtime: "codex",
        phase: "installing",
        progress: { completed: 512 * 1024, total: 1024 * 1024 },
      },
    });
    const get = vi.fn().mockResolvedValueOnce({
      data: {
        runtime: "codex",
        phase: "ready",
      },
    });
    const client = {
      api: { GET: get, POST: post },
    } as unknown as TeamHubClient;
    const onClose = vi.fn();
    const queryClient = new QueryClient();
    const readyWithUpdate: TeamHubLocalComputerPage["items"][number] = {
      ...baseComputer,
      runtimes: [
        {
          type: "codex",
          status: "ready",
          version: "0.171.0",
          available_version: "0.180.0",
          models: [],
        },
      ],
    };

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider
            runtime={{ client } as unknown as TeamHubRuntime}
          >
            <AppSetupDialog
              app="codex"
              computer={readyWithUpdate}
              onClose={onClose}
              tenantId="tenant-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(post).toHaveBeenCalledWith(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: { runtime: "codex", action: "update" },
      }),
    );
    expect(
      screen.getByText(
        "Updating to 0.180.0 automatically — no terminal needed.",
      ),
    ).toBeVisible();
    expect(screen.getByText("50%")).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(get).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Codex is ready")).toBeVisible();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("retries action=update when a ready-state update fails", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          runtime: "codex",
          phase: "failed",
          error: {
            code: "RUNTIME_UPDATE_FAILED",
            message: "Update failed: network unreachable",
            retryable: true,
          },
        },
      })
      .mockResolvedValueOnce({
        data: {
          runtime: "codex",
          phase: "installing",
        },
      });
    const client = {
      api: { GET: vi.fn(), POST: post },
    } as unknown as TeamHubClient;
    const queryClient = new QueryClient();
    const readyWithUpdate: TeamHubLocalComputerPage["items"][number] = {
      ...baseComputer,
      runtimes: [
        {
          type: "codex",
          status: "ready",
          version: "0.171.0",
          available_version: "0.180.0",
          models: [],
        },
      ],
    };

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider
            runtime={{ client } as unknown as TeamHubRuntime}
          >
            <AppSetupDialog
              app="codex"
              computer={readyWithUpdate}
              onClose={vi.fn()}
              tenantId="tenant-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(
      screen.getByText("Update failed: network unreachable"),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(post).toHaveBeenNthCalledWith(
      2,
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: { runtime: "codex", action: "update" },
      }),
    );
  });
});
