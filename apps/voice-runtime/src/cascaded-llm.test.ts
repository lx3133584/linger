import { describe, expect, it, vi } from "vitest";
import {
  createNodeServicesLiveLlmStreamer,
  type CascadedLlmStreamEvent,
} from "./cascaded-llm.js";

describe("createNodeServicesLiveLlmStreamer", () => {
  it("extracts structured error.code and error.message from non-2xx JSON responses", async () => {
    const fetchImpl: typeof fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "local_runtime_unavailable",
              message: "No local runtime available",
              request_id: "req_1",
            },
          }),
          {
            status: 503,
            headers: { "content-type": "application/json" },
          },
        ),
    );
    const stream = createNodeServicesLiveLlmStreamer({
      url: "http://127.0.0.1:8788",
      token: "secret",
      fetchImpl,
    });

    const events: CascadedLlmStreamEvent[] = [];
    for await (const ev of stream({
      tenantId: "tenant_1",
      turnKey: "turn_1",
      instructions: "Speak briefly.",
      input: "Hello",
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events).toEqual([
      {
        type: "error",
        code: "local_runtime_unavailable",
        message: "No local runtime available",
      },
    ]);
  });

  it("falls back to live_llm_http_<status> for non-JSON error bodies", async () => {
    const fetchImpl: typeof fetch = vi.fn(
      async () => new Response("upstream bad gateway", { status: 502 }),
    );
    const stream = createNodeServicesLiveLlmStreamer({
      url: "http://127.0.0.1:8788",
      token: "secret",
      fetchImpl,
    });

    const events: CascadedLlmStreamEvent[] = [];
    for await (const ev of stream({
      tenantId: "tenant_1",
      turnKey: "turn_2",
      instructions: "Speak briefly.",
      input: "Hello",
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events).toEqual([
      {
        type: "error",
        code: "live_llm_http_502",
        message: "Live LLM endpoint returned HTTP 502",
      },
    ]);
  });

  it("forwards expected_session_instance_id and parses session_instance_id on done", async () => {
    let seenBody: Record<string, unknown> | undefined;
    const fetchImpl: typeof fetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        seenBody = JSON.parse(rawBody) as Record<string, unknown>;
        const sse = [
          'event: delta\ndata: {"text":"Hi."}\n\n',
          'event: done\ndata: {"model":"pi","effort":"none","stateful_session":true,"session_instance_id":"inst_abc"}\n\n',
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    );
    const stream = createNodeServicesLiveLlmStreamer({
      url: "http://127.0.0.1:8788",
      token: "secret",
      fetchImpl,
    });

    const events: CascadedLlmStreamEvent[] = [];
    for await (const ev of stream({
      tenantId: "tenant_1",
      sessionKey: "voice-live:vs_1:0",
      expectedSessionInstanceId: "inst_prev",
      turnKey: "turn_3",
      instructions: "Speak briefly.",
      input: "USER: Hi",
      tools: [],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(seenBody?.expected_session_instance_id).toBe("inst_prev");
    expect(events).toEqual([
      { type: "delta", text: "Hi." },
      {
        type: "done",
        model: "pi",
        effort: "none",
        statefulSession: true,
        sessionInstanceId: "inst_abc",
      },
    ]);
  });
});
