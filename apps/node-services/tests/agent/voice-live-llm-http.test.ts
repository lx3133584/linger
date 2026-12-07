import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  buildLiveToolInstructions,
  recoverVoiceLiveTurnOutput,
  registerVoiceLiveLlmRoute,
  StreamingJsonStringFieldExtractor,
  VOICE_LIVE_LLM_STREAM_PATH,
} from "../../src/agent/executor/http/voice-live-llm-http.js";
import {
  ModelCallError,
  type ModelCall,
} from "../../src/runtime-model-call.js";

function createApp(modelCall?: ModelCall) {
  const app = new Hono();
  registerVoiceLiveLlmRoute(app, {
    modelCall,
    readJsonBody: async (ctx) => ctx.req.json(),
    writeError: (ctx, status, code, message) =>
      ctx.json({ error: { code, message } }, status),
  });
  return app;
}

describe("StreamingJsonStringFieldExtractor", () => {
  it("extracts escaped ASCII, unicode, and surrogate pairs across 1-char boundaries", () => {
    const raw =
      '{"speech":"Hello, \\"world\\"!\\n\\u4f60\\u597d \\uD83D\\uDE00","tool_calls":[]}';
    const extractor = new StreamingJsonStringFieldExtractor("speech");
    let out = "";
    for (let i = 0; i < raw.length; i += 1) {
      out += extractor.push(raw[i]!);
    }
    expect(out).toBe('Hello, "world"!\n\u4f60\u597d \uD83D\uDE00');
  });

  it("ignores nested speech keys when tool_calls precedes speech", () => {
    const raw =
      '{"tool_calls":[{"name":"say","arguments_json":"{\\"speech\\":\\"nested\\"}"}],"meta":{"speech":"also nested"},"count":3,"speech":"Top level spoken reply."}';
    const extractor = new StreamingJsonStringFieldExtractor("speech");
    const chunks = [
      raw.slice(0, 45),
      raw.slice(45, 95),
      raw.slice(95, 130),
      raw.slice(130),
    ];
    let out = "";
    for (const chunk of chunks) {
      out += extractor.push(chunk);
    }
    expect(out).toBe("Top level spoken reply.");
  });

  it("handles leading markdown fences and empty or null speech values", () => {
    const fenced = new StreamingJsonStringFieldExtractor("speech");
    expect(fenced.push('```json\n{"speech":"Fenced reply"}\n```')).toBe(
      "Fenced reply",
    );

    const empty = new StreamingJsonStringFieldExtractor("speech");
    expect(empty.push('{"speech":"","tool_calls":[]}')).toBe("");

    const nullVal = new StreamingJsonStringFieldExtractor("speech");
    expect(nullVal.push('{"speech":null,"tool_calls":[]}')).toBe("");
  });
});

describe("voice-live-llm-http", () => {
  it("forces minimum reasoning effort (none) and interactive voice_live kind for structured tool turns", async () => {
    const callSpy = vi.fn().mockResolvedValue({
      model: "gpt-5-mini",
      output: {
        speech: "Checking your calendar now.",
        tool_calls: [
          {
            name: "list_calendar",
            arguments_json: '{"range":"today"}',
          },
        ],
      },
    });
    const modelCall = {
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall;
    const app = createApp(modelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        agent_actor_id: "agent_1",
        turn_key: "turn_1",
        session_key: "voice-live:vs_1",
        instructions: "Be warm and brief.",
        input: "What is on my calendar today?",
        tools: [
          {
            name: "list_calendar",
            description: "List calendar events",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const body = await response.text();
    expect(body).toContain("event: delta");
    expect(body).toContain("Checking your calendar now.");
    expect(body).toContain("event: tool_calls");
    expect(body).toContain("list_calendar");
    expect(body).toContain("event: done");
    expect(body).toContain('"effort":"none"');

    expect(callSpy).toHaveBeenCalledTimes(1);
    const args = callSpy.mock.calls[0]?.[0];
    expect(args.kind).toBe("voice_live");
    expect(args.effort).toBe("none");
    expect(args.anotherMe).toEqual({
      tenantId: "tenant_1",
      agentActorId: "agent_1",
    });
    expect(args.sessionKey).toBe("voice-live:vs_1");
  });

  it("streams structured speech deltas before modelCall.call settles without duplicating speech", async () => {
    let releaseCall!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCall = resolve;
    });
    const callSpy = vi.fn().mockImplementation(async (req) => {
      req.onDelta?.('{"speech":"First clause, ');
      req.onDelta?.(
        'second clause.","tool_calls":[{"name":"ping","arguments_json":"{}"}]}',
      );
      await gate;
      return {
        model: "gpt-5-mini",
        statefulSession: true,
        output: {
          speech: "First clause, second clause.",
          tool_calls: [{ name: "ping", arguments_json: "{}" }],
        },
      };
    });
    const modelCall = {
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall;
    const app = createApp(modelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_stream_1",
        instructions: "Be brief.",
        input: "Ping it.",
        tools: [
          {
            name: "ping",
            description: "Ping",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let seenBeforeFinish = "";
    while (!seenBeforeFinish.includes("second clause.")) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      seenBeforeFinish += decoder.decode(chunk.value, { stream: true });
    }
    expect(seenBeforeFinish).toContain('{"text":"First clause, "}');
    expect(seenBeforeFinish).toContain('{"text":"second clause."}');
    expect(seenBeforeFinish).not.toContain("event: done");

    releaseCall();
    let rest = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += decoder.decode(chunk.value, { stream: true });
    }
    const full = seenBeforeFinish + rest;
    const deltaMatches = [
      ...full.matchAll(/event: delta\ndata: (.+)\n\n/g),
    ].map((match) => (JSON.parse(match[1]!) as { text: string }).text);
    expect(deltaMatches.join("")).toBe("First clause, second clause.");
    expect(full).toContain("event: tool_calls");
    expect(full).toContain("event: done");
    expect(full).toContain('"stateful_session":true');
  });

  it("streams plain text turns incrementally with sessionKey and effort none when no tools are supplied", async () => {
    const textSpy = vi.fn().mockImplementation(async (req) => {
      req.onDelta?.("It is ");
      req.onDelta?.("Friday.");
      return {
        model: "local-qwen",
        output: "It is Friday.",
      };
    });
    const modelCall = {
      call: vi.fn(),
      text: textSpy,
    } as unknown as ModelCall;
    const app = createApp(modelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_2",
        session_key: "voice-live:vs_2",
        instructions: "Be brief.",
        input: "What day is it?",
      }),
    });

    expect(response.status).toBe(200);
    const body = await response.text();
    const deltaMatches = [
      ...body.matchAll(/event: delta\ndata: (.+)\n\n/g),
    ].map((match) => (JSON.parse(match[1]!) as { text: string }).text);
    expect(deltaMatches).toEqual(["It is ", "Friday."]);
    expect(body).toContain('"stateful_session":false');
    expect(textSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "voice_live",
        effort: "none",
        sessionKey: "voice-live:vs_2",
        owner: { tenantId: "tenant_1", ownerActorId: "human_1" },
      }),
    );
  });

  it("rejects invalid requests with 400", async () => {
    const app = createApp({
      call: vi.fn(),
      text: vi.fn(),
    } as unknown as ModelCall);
    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenant_id: "t1" }),
    });
    expect(response.status).toBe(400);
  });

  it("compacts Standard Live tool schemas and verbose descriptions while hoisting shared conventions", () => {
    const longDesc =
      "Start a piece of work that takes time or happens outside this call, and keep talking while it runs. " +
      "This second sentence gives useful context. " +
      "Repeated boilerplate guidance that should be omitted from individual entries to keep foreground prompt prefill fast. ".repeat(
        6,
      );
    const instructions = buildLiveToolInstructions("Base voice prompt.", [
      {
        name: "start_task",
        description: longDesc,
        parameters: {
          type: "object",
          required: ["goal", "surface"],
          properties: {
            goal: { type: "string", description: "Verbose goal description" },
            surface: {
              type: "string",
              enum: ["workspace", "web", "desktop", "apps"],
              description: "Where the task runs",
            },
            tags: {
              type: "array",
              items: { type: "string" },
            },
            confirmed: { type: "boolean" },
          },
        },
      },
    ]);
    expect(instructions).toContain("## Tool Conventions");
    expect(instructions).toContain("send_email_canvas");
    expect(instructions).toContain("confirmed: true");
    expect(instructions).toContain("check_reminders");
    expect(instructions).toContain("search_meetings");
    expect(instructions).toContain(
      "never use `page_action`, `search_documents`, or `start_task`",
    );
    expect(instructions).toContain(
      "- start_task(confirmed?:boolean, goal*:string, surface*:workspace|web|desktop|apps, tags?:string[]):",
    );
    expect(instructions).toContain(
      "Start a piece of work that takes time or happens outside this call, and keep talking while it runs.",
    );
    expect(instructions).not.toContain('"additionalProperties"');
    expect(instructions).not.toContain("Verbose goal description");
    expect(instructions.length).toBeLessThan(longDesc.length + 1_650);
  });

  it("recovers missing speech when tool_calls are present without retrying", async () => {
    const callSpy = vi.fn().mockRejectedValue(
      new ModelCallError(
        "invalid_output",
        "Model output for voice_live_turn was rejected: it does not match the voice_live_turn schema: data must have required property 'speech'",
        {
          output:
            '{"tool_calls":[{"name":"recall_memory","arguments":{"query":"weather"}}]}',
          model: "localmodels-byok/inkling-2-mini",
          statefulSession: false,
        },
      ),
    );
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_missing_speech",
        instructions: "Be brief.",
        input: "Check memory.",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toContain("event: error");
    expect(body).toContain("event: tool_calls");
    expect(body).toContain('"name":"recall_memory"');
    expect(body).toContain('\\"query\\":\\"weather\\"');
    expect(body).toContain("event: done");
    expect(body).toContain('"model":"localmodels-byok/inkling-2-mini"');
    expect(callSpy).toHaveBeenCalledTimes(1);
  });

  it("recovers missing tool_calls and preserves already-streamed speech without duplicating it", async () => {
    const callSpy = vi.fn().mockImplementation(async (req) => {
      req.onDelta?.('{"speech":"Hello there!"}');
      throw new ModelCallError(
        "invalid_output",
        "Model output for voice_live_turn was rejected: missing tool_calls",
        {
          output: '{"speech":"Hello there!"}',
          model: "localmodels-byok/inkling-2-mini",
          statefulSession: true,
        },
      );
    });
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_missing_tools",
        instructions: "Be brief.",
        input: "Hi!",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    const body = await response.text();
    const deltaMatches = [
      ...body.matchAll(/event: delta\ndata: (.+)\n\n/g),
    ].map((match) => (JSON.parse(match[1]!) as { text: string }).text);
    expect(deltaMatches).toEqual(["Hello there!"]);
    expect(body).not.toContain("event: error");
    expect(body).toContain('"stateful_session":true');
    expect(callSpy).toHaveBeenCalledTimes(1);
  });

  it("recovers plain spoken text and single-field JSON wrappers as speech", async () => {
    const callSpy = vi.fn().mockRejectedValue(
      new ModelCallError("invalid_output", "it is not valid JSON", {
        output: "It is sunny and twenty-two degrees today.",
        model: "localmodels-byok/inkling-2-mini",
      }),
    );
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_plain_text",
        instructions: "Be brief.",
        input: "How is the weather?",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    const body = await response.text();
    expect(body).not.toContain("event: error");
    expect(body).toContain("It is sunny and twenty-two degrees today.");
    expect(body).toContain("event: done");
    expect(callSpy).toHaveBeenCalledTimes(1);
  });

  it("runs one format-correction retry when output is genuinely unrecoverable and recovers if retry succeeds", async () => {
    const callSpy = vi
      .fn()
      .mockRejectedValueOnce(
        new ModelCallError("invalid_output", "empty object", {
          output: "{}",
          model: "localmodels-byok/inkling-2-mini",
        }),
      )
      .mockResolvedValueOnce({
        model: "localmodels-byok/inkling-2-mini",
        output: {
          speech: "Got it, I can help with that.",
          tool_calls: [],
        },
      });
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_retry_ok",
        session_key: "voice-live:vs_retry",
        instructions: "Be brief.",
        input: "Help me.",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    const body = await response.text();
    expect(body).not.toContain("event: error");
    expect(body).toContain("Got it, I can help with that.");
    expect(body).toContain("event: done");
    expect(callSpy).toHaveBeenCalledTimes(2);
    expect(callSpy.mock.calls[1]?.[0]?.key).toBe("turn_retry_ok:retry1");
    expect(callSpy.mock.calls[1]?.[0]?.sessionKey).toBeUndefined();
    expect(callSpy.mock.calls[1]?.[0]?.input).toContain(
      "## Required Format Correction",
    );
  });

  it("emits SSE error when both initial attempt and correction retry remain unrecoverable", async () => {
    const callSpy = vi.fn().mockRejectedValue(
      new ModelCallError("invalid_output", "truncated json", {
        output: '{"speech":',
      }),
    );
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_retry_fail",
        instructions: "Be brief.",
        input: "Help me.",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    const body = await response.text();
    expect(body).toContain("event: error");
    expect(body).toContain('"code":"invalid_output"');
    expect(callSpy).toHaveBeenCalledTimes(2);
  });
});

describe("recoverVoiceLiveTurnOutput", () => {
  const allowed = new Set(["recall_memory", "list_calendar"]);

  it("recovers missing speech, missing tool_calls, alternate text fields, think tags, and plain text", () => {
    expect(
      recoverVoiceLiveTurnOutput(
        '<think>internal</think>\n{"tool_calls":[{"name":"recall_memory","arguments":{"query":"notes"}}]}',
        allowed,
      ),
    ).toEqual({
      speech: "",
      tool_calls: [
        { name: "recall_memory", arguments_json: '{"query":"notes"}' },
      ],
    });
    expect(
      recoverVoiceLiveTurnOutput('{"speech":"Sure thing."}', allowed),
    ).toEqual({
      speech: "Sure thing.",
      tool_calls: [],
    });
    expect(recoverVoiceLiveTurnOutput('{"reply":"All set!"}', allowed)).toEqual(
      {
        speech: "All set!",
        tool_calls: [],
      },
    );
    expect(
      recoverVoiceLiveTurnOutput('{"spoken_text":"Custom field."}', allowed),
    ).toEqual({
      speech: "Custom field.",
      tool_calls: [],
    });
    expect(
      recoverVoiceLiveTurnOutput("Plain spoken answer without JSON.", allowed),
    ).toEqual({
      speech: "Plain spoken answer without JSON.",
      tool_calls: [],
    });
    expect(
      recoverVoiceLiveTurnOutput(
        '{"name":"list_calendar","arguments":{"range":"today"}}',
        allowed,
      ),
    ).toEqual({
      speech: "",
      tool_calls: [
        { name: "list_calendar", arguments_json: '{"range":"today"}' },
      ],
    });
  });

  it("rejects empty objects, empty tool_calls without speech, and truncated JSON so retry runs", () => {
    expect(recoverVoiceLiveTurnOutput("{}", allowed)).toBeUndefined();
    expect(
      recoverVoiceLiveTurnOutput('{"tool_calls":[]}', allowed),
    ).toBeUndefined();
    expect(recoverVoiceLiveTurnOutput('{"speech":', allowed)).toBeUndefined();
    expect(
      recoverVoiceLiveTurnOutput(
        '{"tool_calls":[{"name":"unknown_tool","arguments_json":"{}"}]}',
        allowed,
      ),
    ).toBeUndefined();
  });

  it("preserves sessionKey and expectedSessionInstanceId on :retry1 when attempt 1 stayed stateful", async () => {
    const callSpy = vi
      .fn()
      .mockRejectedValueOnce(
        new ModelCallError("invalid_output", "empty object", {
          output: "{}",
          model: "localmodels-byok/inkling-2-mini",
          statefulSession: true,
          sessionInstanceId: "inst-live-1",
        }),
      )
      .mockResolvedValueOnce({
        model: "localmodels-byok/inkling-2-mini",
        statefulSession: true,
        sessionInstanceId: "inst-live-1",
        output: {
          speech: "Sure, sending it now.",
          tool_calls: [],
        },
      });
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        session_key: "live-sess-1",
        expected_session_instance_id: "inst-live-1",
        turn_key: "turn_2",
        instructions: "Be brief.",
        input: "USER: Yes, send it",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    const body = await response.text();
    expect(body).toContain("Sure, sending it now.");
    expect(body).toContain('"session_instance_id":"inst-live-1"');
    expect(callSpy).toHaveBeenCalledTimes(2);
    expect(callSpy.mock.calls[1]![0]).toMatchObject({
      key: "turn_2:retry1",
      sessionKey: "live-sess-1",
      expectedSessionInstanceId: "inst-live-1",
    });
  });

  it("emits session_stale instead of running a context-less stateless :retry1 on a delta turn when session was not retained", async () => {
    const callSpy = vi.fn().mockRejectedValueOnce(
      new ModelCallError("invalid_output", "empty object", {
        output: "{}",
        model: "localmodels-byok/inkling-2-mini",
        statefulSession: false,
      }),
    );
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        session_key: "live-sess-1",
        expected_session_instance_id: "inst-live-1",
        turn_key: "turn_2_retired",
        instructions: "Be brief.",
        input: "USER: Do what we just discussed",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    const body = await response.text();
    expect(callSpy).toHaveBeenCalledTimes(1);
    expect(body).toContain("event: error");
    expect(body).toContain('"code":"session_stale"');
  });

  it("aborts modelCall when the SSE response body stream is canceled directly", async () => {
    let capturedSignal: AbortSignal | undefined;
    const callSpy = vi.fn().mockImplementation(
      (req: { readonly signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = req.signal;
          req.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        }),
    );
    const app = createApp({
      call: callSpy,
      text: vi.fn(),
    } as unknown as ModelCall);

    const response = await app.request(VOICE_LIVE_LLM_STREAM_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tenant_id: "tenant_1",
        owner_actor_id: "human_1",
        turn_key: "turn_cancel",
        instructions: "Be brief.",
        input: "Hello",
        tools: [
          {
            name: "recall_memory",
            description: "Recall memory",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    });

    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);
    await response.body?.cancel();
    expect(capturedSignal?.aborted).toBe(true);
  });
});
