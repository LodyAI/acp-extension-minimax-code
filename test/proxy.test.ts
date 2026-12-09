import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";

import {
  isLodySubagentEvent,
  LODY_EXTENSION_METHODS,
  LODY_SUBAGENT_EVENT_METHOD,
} from "acp-extension-core";
import { describe, expect, it } from "vitest";

import { MiniMaxAuthBridge } from "../src/auth.js";
import {
  MiniMaxCodeAcpProxy,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ProxyOutput,
} from "../src/proxy.js";

function initProxy(
  proxy: MiniMaxCodeAcpProxy,
  opts: {
    subagentEvents?: boolean;
    elicitation?: boolean;
    terminalAuth?: boolean;
    includeGoal?: boolean;
    includeDelegation?: boolean;
    includeSteer?: boolean;
  } = {},
) {
  const {
    subagentEvents = true,
    elicitation = true,
    terminalAuth = false,
    includeGoal = true,
    includeDelegation = true,
    includeSteer = true,
  } = opts;

  const clientOut = proxy.handleClient({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        auth: { terminal: terminalAuth },
        _meta: {
          lody: {
            ...(subagentEvents ? { subagentEvents: { version: 1 } } : {}),
            ...(elicitation ? { elicitation: { version: 1 } } : {}),
          },
        },
      },
    },
  });

  const methods = [
    ...(includeSteer ? ["mcode/session/steer"] : []),
    ...(includeGoal
      ? [
          "mcode/session/goal/get",
          "mcode/session/goal/create",
          "mcode/session/goal/patch",
          "mcode/session/goal/clear",
        ]
      : []),
    ...(includeDelegation
      ? [
          "mcode/session/delegation/get",
          "mcode/session/delegation/stop",
          "mcode/session/delegation/transcript",
        ]
      : []),
  ];

  const runtimeOut = proxy.handleRuntime({
    jsonrpc: "2.0",
    id: 1,
    result: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      agentInfo: { name: "minimax-code", version: "0.8.4" },
      _meta: {
        "minimax-code/extensions": {
          version: 1,
          methods,
          notifications: [
            "mcode/session/goal_update",
            "mcode/session/delegation_update",
          ],
        },
      },
    },
  });

  return { clientOut, runtimeOut };
}

function admitSession(proxy: MiniMaxCodeAcpProxy, sessionId = "sess-1") {
  proxy.handleClient({
    jsonrpc: "2.0",
    id: 10,
    method: "session/new",
    params: { cwd: "/workspace", mcpServers: [] },
  });
  proxy.handleRuntime({
    jsonrpc: "2.0",
    id: 10,
    result: {
      sessionId,
      modes: { currentModeId: "default", availableModes: [] },
      configOptions: [
        {
          id: "permissionMode",
          category: "_permission",
          currentValue: "default",
        },
        {
          id: "model",
          category: "model",
          currentValue: "m:minimax:MiniMax-M3:u",
        },
        {
          id: "thinkingEffort",
          category: "thought_level",
          currentValue: "medium",
        },
      ],
    },
  });
}

describe("MiniMaxCodeAcpProxy", () => {
  it("negotiates minimax-code/extensions notifications and advertises only supported Core capabilities", () => {
    const proxy = new MiniMaxCodeAcpProxy();
    const { clientOut, runtimeOut } = initProxy(proxy, { includeGoal: false });

    const forwardedInit = clientOut.toRuntime[0] as JsonRpcRequest;
    expect(
      (
        forwardedInit.params as Record<
          string,
          Record<string, Record<string, unknown>>
        >
      )["clientCapabilities"]?.["_meta"]?.["minimax-code/extensions"],
    ).toEqual({ version: 1, notifications: true });

    const initResp = runtimeOut.toClient[0] as JsonRpcResponse;
    const lody = (
      initResp.result as {
        agentCapabilities: { _meta: { lody: Record<string, unknown> } };
      }
    ).agentCapabilities._meta.lody;

    expect(lody["steering"]).toEqual({
      version: 1,
      transport: "request",
      upstreamTurn: "same",
      configPolicy: "active",
    });
    expect(lody["subagentEvents"]).toEqual({ version: 1 });
    expect(lody["subagents"]).toEqual({
      version: 1,
      lifecycle: true,
      list: true,
      cancel: true,
      output: true,
    });
    expect(lody["sessionTitle"]).toEqual({ version: 1 });
    expect(lody["usage"]).toEqual({ version: 1 });
    expect(lody["elicitation"]).toEqual({ version: 1 });
    // Goal omitted because upstream did not list goal methods.
    expect(lody["goal"]).toBeUndefined();
    // Unexposed capabilities are never advertised.
    expect(lody["rateLimits"]).toBeUndefined();
    expect(lody["sessionActivity"]).toBeUndefined();
    expect(lody["sessionArchive"]).toBeUndefined();
  });

  it("translates startup _meta.lody.sessionConfig in order and suppresses intermediate config_option_update", () => {
    const proxy = new MiniMaxCodeAcpProxy();
    initProxy(proxy);

    proxy.handleClient({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: {
        cwd: "/workspace",
        mcpServers: [],
        _meta: {
          lody: {
            sessionConfig: {
              version: 1,
              modelId: "m:minimax:MiniMax-M3-Pro:u",
              configOptionValues: {
                mode: "plan",
                permissionMode: "auto",
                thinkingEffort: "high",
              },
            },
          },
        },
      },
    });

    // Upstream returns initial session with defaults.
    const step1 = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: 2,
      result: {
        sessionId: "sess-cfg",
        modes: {
          currentModeId: "default",
          availableModes: [{ id: "default" }, { id: "plan" }],
        },
        configOptions: [
          {
            id: "permissionMode",
            category: "_permission",
            currentValue: "default",
          },
          {
            id: "model",
            category: "model",
            currentValue: "m:minimax:MiniMax-M3:u",
          },
          {
            id: "thinkingEffort",
            category: "thought_level",
            currentValue: "medium",
          },
        ],
      },
    });
    expect(step1.toClient).toEqual([]);
    const req1 = step1.toRuntime[0] as JsonRpcRequest;
    expect(req1.method).toBe("session/set_mode");
    expect(req1.params).toEqual({ sessionId: "sess-cfg", modeId: "plan" });

    // Intermediate config_option_update while establishing must not leak to client.
    const suppressed = proxy.handleRuntime({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-cfg",
        update: { sessionUpdate: "config_option_update", configOptions: [] },
      },
    });
    expect(suppressed.toClient).toEqual([]);

    // Step 2: permissionMode
    const step2 = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: req1.id,
      result: {},
    });
    const req2 = step2.toRuntime[0] as JsonRpcRequest;
    expect(req2.method).toBe("session/set_config_option");
    expect(req2.params).toEqual({
      sessionId: "sess-cfg",
      configId: "permissionMode",
      value: "auto",
    });

    // Step 3: model
    const step3 = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: req2.id,
      result: {
        configOptions: [
          {
            id: "permissionMode",
            category: "_permission",
            currentValue: "auto",
          },
          {
            id: "model",
            category: "model",
            currentValue: "m:minimax:MiniMax-M3:u",
          },
          {
            id: "thinkingEffort",
            category: "thought_level",
            currentValue: "medium",
          },
        ],
      },
    });
    const req3 = step3.toRuntime[0] as JsonRpcRequest;
    expect(req3.params).toEqual({
      sessionId: "sess-cfg",
      configId: "model",
      value: "m:minimax:MiniMax-M3-Pro:u",
    });

    // Step 4: thinkingEffort
    const step4 = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: req3.id,
      result: {
        configOptions: [
          {
            id: "permissionMode",
            category: "_permission",
            currentValue: "auto",
          },
          {
            id: "model",
            category: "model",
            currentValue: "m:minimax:MiniMax-M3-Pro:u",
          },
          {
            id: "thinkingEffort",
            category: "thought_level",
            currentValue: "medium",
          },
        ],
      },
    });
    const req4 = step4.toRuntime[0] as JsonRpcRequest;
    expect(req4.params).toEqual({
      sessionId: "sess-cfg",
      configId: "thinkingEffort",
      value: "high",
    });

    // Final settled session/new response delivered to client.
    const done = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: req4.id,
      result: {
        configOptions: [
          {
            id: "permissionMode",
            category: "_permission",
            currentValue: "auto",
          },
          {
            id: "model",
            category: "model",
            currentValue: "m:minimax:MiniMax-M3-Pro:u",
          },
          {
            id: "thinkingEffort",
            category: "thought_level",
            currentValue: "high",
          },
        ],
      },
    });
    expect(done.toRuntime).toEqual([]);
    expect(done.toClient).toHaveLength(1);
    const finalResp = done.toClient[0] as JsonRpcResponse;
    expect(finalResp.id).toBe(2);
    expect(finalResp.result).toMatchObject({
      sessionId: "sess-cfg",
      modes: { currentModeId: "plan" },
      configOptions: [
        { id: "permissionMode", currentValue: "auto" },
        { id: "model", currentValue: "m:minimax:MiniMax-M3-Pro:u" },
        { id: "thinkingEffort", currentValue: "high" },
      ],
    });
  });

  it("bridges _lody/session/steer distinguishing injected, proven refusal, and ambiguous error", () => {
    const proxy = new MiniMaxCodeAcpProxy();
    initProxy(proxy);
    admitSession(proxy);

    // 1. Injected
    const out1 = proxy.handleClient({
      jsonrpc: "2.0",
      id: 20,
      method: LODY_EXTENSION_METHODS.sessionSteer,
      params: {
        sessionId: "sess-1",
        steerId: "steer-1",
        prompt: [{ type: "text", text: "Also add unit tests" }],
      },
    });
    const up1 = out1.toRuntime[0] as JsonRpcRequest;
    expect(up1.method).toBe("mcode/session/steer");
    expect(up1.params).toEqual({
      sessionId: "sess-1",
      text: "Also add unit tests",
      clientRequestId: "steer-1",
    });

    const resp1 = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: up1.id,
      result: { turnId: "t-1", mode: "steered" },
    });
    expect(resp1.toClient).toEqual([
      {
        jsonrpc: "2.0",
        method: LODY_EXTENSION_METHODS.sessionSteerApplied,
        params: { sessionId: "sess-1", steerId: "steer-1" },
      },
      { jsonrpc: "2.0", id: 20, result: { outcome: "injected" } },
    ]);

    // 2. Proven refusal (-32602 or local_session_busy) -> { outcome: "failed" }
    const out2 = proxy.handleClient({
      jsonrpc: "2.0",
      id: 21,
      method: LODY_EXTENSION_METHODS.sessionSteer,
      params: {
        sessionId: "sess-1",
        steerId: "steer-2",
        prompt: [{ type: "text", text: "Late steer" }],
      },
    });
    const up2 = out2.toRuntime[0] as JsonRpcRequest;
    const resp2 = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: up2.id,
      error: {
        code: -32603,
        message: "busy",
        data: { code: "local_session_busy", retryable: true },
      },
    });
    expect(resp2.toClient).toEqual([
      { jsonrpc: "2.0", id: 21, result: { outcome: "failed" } },
    ]);

    // 3. Unexpected internal error -> propagated as JSON-RPC error (keeps consumer "unknown")
    const out3 = proxy.handleClient({
      jsonrpc: "2.0",
      id: 22,
      method: LODY_EXTENSION_METHODS.sessionSteer,
      params: {
        sessionId: "sess-1",
        steerId: "steer-3",
        prompt: [{ type: "text", text: "Ambiguous steer" }],
      },
    });
    const up3 = out3.toRuntime[0] as JsonRpcRequest;
    const resp3 = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: up3.id,
      error: { code: -32603, message: "disk I/O error" },
    });
    expect((resp3.toClient[0] as JsonRpcResponse).error).toEqual({
      code: -32603,
      message: "disk I/O error",
    });
  });

  it("bridges _lody/session/goal, prompt._meta.lody.goalControl, and mcode/session/goal_update", () => {
    const proxy = new MiniMaxCodeAcpProxy();
    initProxy(proxy);
    admitSession(proxy);

    // Out-of-band pause
    const out = proxy.handleClient({
      jsonrpc: "2.0",
      id: 30,
      method: LODY_EXTENSION_METHODS.sessionGoal,
      params: { sessionId: "sess-1", action: "pause" },
    });
    const up = out.toRuntime[0] as JsonRpcRequest;
    expect(up.method).toBe("mcode/session/goal/patch");

    const res = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: up.id,
      result: {
        goal: {
          objective: "Ship",
          status: "paused",
          createdAt: 1_760_000_000_000,
          updatedAt: 1_760_000_010_000,
        },
      },
    });
    expect(res.toClient).toHaveLength(2);
    expect((res.toClient[0] as JsonRpcNotification).method).toBe(
      "session/update",
    );
    expect((res.toClient[1] as JsonRpcResponse).result).toEqual({
      goal: {
        objective: "Ship",
        status: "paused",
        createdAtEpochSeconds: 1_760_000_000,
        updatedAtEpochSeconds: 1_760_000_010,
      },
    });

    // prompt._meta.lody.goalControl set -> calls create then forwards stripped prompt
    const promptGoal = proxy.handleClient({
      jsonrpc: "2.0",
      id: 31,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "Begin" }],
        _meta: {
          lody: {
            goalControl: {
              version: 1,
              action: "set",
              objective: "Build feature",
            },
          },
        },
      },
    });
    const createReq = promptGoal.toRuntime[0] as JsonRpcRequest;
    expect(createReq.method).toBe("mcode/session/goal/create");
    const afterCreate = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: createReq.id,
      result: { goal: { objective: "Build feature", status: "active" } },
    });
    expect(afterCreate.toRuntime).toEqual([
      {
        jsonrpc: "2.0",
        id: 31,
        method: "session/prompt",
        params: {
          sessionId: "sess-1",
          prompt: [{ type: "text", text: "Begin" }],
        },
      },
    ]);

    // prompt._meta.lody.goalControl clear -> clears goal and settles without sending fallback text to LLM
    const clearPrompt = proxy.handleClient({
      jsonrpc: "2.0",
      id: 32,
      method: "session/prompt",
      params: {
        sessionId: "sess-1",
        prompt: [{ type: "text", text: "/goal clear" }],
        _meta: { lody: { goalControl: { version: 1, action: "clear" } } },
      },
    });
    const clearReq = clearPrompt.toRuntime[0] as JsonRpcRequest;
    expect(clearReq.method).toBe("mcode/session/goal/clear");
    const afterClear = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: clearReq.id,
      result: { cleared: true },
    });
    expect(afterClear.toRuntime).toEqual([]);
    expect(afterClear.toClient[1]).toEqual({
      jsonrpc: "2.0",
      id: 32,
      result: { stopReason: "end_turn" },
    });

    // Push notification translation
    const pushed = proxy.handleRuntime({
      jsonrpc: "2.0",
      method: "mcode/session/goal_update",
      params: {
        sessionId: "sess-1",
        goal: { objective: "Build feature", status: "usage_limited" },
      },
    });
    expect(pushed.toClient).toEqual([
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "session_info_update",
            _meta: {
              lody: { goal: { objective: "Build feature", status: "limited" } },
            },
          },
        },
      },
    ]);
  });

  it("bridges delegation events & _lody/subagents/{list,cancel,output}, title tags, and prompt usage", () => {
    let seq = 0;
    const proxy = new MiniMaxCodeAcpProxy({ newId: () => `id-${++seq}` });
    initProxy(proxy);
    admitSession(proxy);

    // Delegation update -> Core subagent event
    const delOut = proxy.handleRuntime({
      jsonrpc: "2.0",
      method: "mcode/session/delegation_update",
      params: {
        sessionId: "sess-1",
        snapshot: {
          schemaVersion: 1,
          rootSessionId: "sess-1",
          members: [
            {
              sessionId: "sub-1",
              parentSessionId: "sess-1",
              agentName: "worker",
              task: "Inspect code",
              status: "running",
              createdAtMs: 1_760_000_000_000,
            },
          ],
        },
      },
    });
    expect(delOut.toClient).toHaveLength(1);
    const subEvent = delOut.toClient[0] as JsonRpcNotification;
    expect(subEvent.method).toBe(LODY_SUBAGENT_EVENT_METHOD);
    expect(isLodySubagentEvent(subEvent.params)).toBe(true);
    const runId = (subEvent.params as { runId: string }).runId;

    // _lody/subagents/cancel resolves runId back to native sub-1
    const cancelOut = proxy.handleClient({
      jsonrpc: "2.0",
      id: 40,
      method: LODY_EXTENSION_METHODS.subagentsCancel,
      params: { sessionId: "sess-1", taskId: runId },
    });
    const stopReq = cancelOut.toRuntime[0] as JsonRpcRequest;
    expect(stopReq.method).toBe("mcode/session/delegation/stop");
    expect(stopReq.params).toEqual({
      sessionId: "sess-1",
      targetSessionId: "sub-1",
    });
    expect(
      proxy.handleRuntime({
        jsonrpc: "2.0",
        id: stopReq.id,
        result: { receipt: {} },
      }).toClient,
    ).toEqual([{ jsonrpc: "2.0", id: 40, result: {} }]);

    // _lody/subagents/output formats transcript
    const outputOut = proxy.handleClient({
      jsonrpc: "2.0",
      id: 41,
      method: LODY_EXTENSION_METHODS.subagentsOutput,
      params: { sessionId: "sess-1", taskId: runId, tail: 1 },
    });
    const txReq = outputOut.toRuntime[0] as JsonRpcRequest;
    expect(txReq.method).toBe("mcode/session/delegation/transcript");
    const txRes = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: txReq.id,
      result: {
        updates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "first\nsecond" },
          },
        ],
      },
    });
    expect(txRes.toClient).toEqual([
      { jsonrpc: "2.0", id: 41, result: { output: "second" } },
    ]);

    // Live title gets _meta.lody.titleSource = "generated"
    const titleOut = proxy.handleRuntime({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "session_info_update",
          title: "Fix login flow",
        },
      },
    });
    expect(titleOut.toClient[0]).toEqual({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "session_info_update",
          title: "Fix login flow",
          _meta: { lody: { titleSource: "generated" } },
        },
      },
    });

    // PromptResponse emits _lody/session/usage_update before the prompt response
    proxy.handleClient({
      jsonrpc: "2.0",
      id: 42,
      method: "session/prompt",
      params: { sessionId: "sess-1", prompt: [{ type: "text", text: "hi" }] },
    });
    const promptDone = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: 42,
      result: {
        stopReason: "end_turn",
        usage: { totalTokens: 30, inputTokens: 20, outputTokens: 10 },
        _meta: { "minimax-code/turn": { runId: "acp_t1", turnId: "t1" } },
      },
    });
    expect(promptDone.toClient).toHaveLength(2);
    expect((promptDone.toClient[0] as JsonRpcNotification).method).toBe(
      LODY_EXTENSION_METHODS.sessionUsageUpdate,
    );
    expect((promptDone.toClient[1] as JsonRpcResponse).id).toBe(42);
  });

  it("does not emit title tags or subagent events during session/load replay", () => {
    const proxy = new MiniMaxCodeAcpProxy();
    initProxy(proxy);

    proxy.handleClient({
      jsonrpc: "2.0",
      id: 50,
      method: "session/load",
      params: { sessionId: "sess-replay", cwd: "/workspace", mcpServers: [] },
    });

    const titleDuringReplay = proxy.handleRuntime({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-replay",
        update: { sessionUpdate: "session_info_update", title: "Old title" },
      },
    });
    expect(
      (
        titleDuringReplay.toClient[0] as {
          params: { update: { _meta?: unknown } };
        }
      ).params.update._meta,
    ).toBeUndefined();

    const delegationDuringReplay = proxy.handleRuntime({
      jsonrpc: "2.0",
      method: "mcode/session/delegation_update",
      params: {
        sessionId: "sess-replay",
        snapshot: {
          schemaVersion: 1,
          rootSessionId: "sess-replay",
          members: [],
        },
      },
    });
    expect(delegationDuringReplay.toClient).toEqual([]);
  });

  it("bridges protocol authenticate end-to-end when client lacks terminal auth", async () => {
    const loginChild = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      killed: boolean;
      kill: () => boolean;
    };
    loginChild.stdout = new PassThrough();
    loginChild.stderr = new PassThrough();
    loginChild.killed = false;
    loginChild.kill = () => {
      loginChild.killed = true;
      return true;
    };

    const spawnImpl = (() => {
      queueMicrotask(() => {
        loginChild.stderr.write(
          "Open: https://account.minimax.cn/oauth2/device\nCode: ZZZZ-1234\n",
        );
      });
      return loginChild as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const asyncToClient: JsonRpcMessage[] = [];
    const asyncToRuntime: JsonRpcMessage[] = [];
    let resolveAuthDone!: () => void;
    const authDone = new Promise<void>((r) => {
      resolveAuthDone = r;
    });

    const authBridge = new MiniMaxAuthBridge({
      runtime: { command: "/opt/mcode", prefixArgs: [], source: "env" },
      spawnImpl,
      platform: "darwin",
    });

    const proxy = new MiniMaxCodeAcpProxy({
      authBridge,
      onAsyncOutput: (out: ProxyOutput) => {
        for (const msg of out.toClient) {
          asyncToClient.push(msg);
          // Respond to reverse elicitation/create
          if (
            "method" in msg &&
            msg.method === "elicitation/create" &&
            "id" in msg
          ) {
            proxy.handleClient({
              jsonrpc: "2.0",
              id: msg.id,
              result: { action: "accept" },
            });
            queueMicrotask(() => loginChild.emit("close", 0, null));
          }
          if ("id" in msg && msg.id === 99) {
            resolveAuthDone();
          }
        }
        for (const msg of out.toRuntime) {
          asyncToRuntime.push(msg);
          if ("method" in msg && msg.method === "authenticate" && "id" in msg) {
            proxy.handleRuntime({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        }
      },
    });

    const { runtimeOut } = initProxy(proxy, { terminalAuth: false });
    const initResp = runtimeOut.toClient[0] as JsonRpcResponse;
    expect(
      (
        initResp.result as { authMethods: Array<{ id: string }> }
      ).authMethods.map((m) => m.id),
    ).toEqual([
      "minimax-code-login",
      "minimax-code-login-global",
      "minimax-code-api-key",
      "minimax-code-api-key-global",
    ]);

    proxy.handleClient({
      jsonrpc: "2.0",
      id: 99,
      method: "authenticate",
      params: { methodId: "minimax-code-login" },
    });

    await authDone;
    const urlElicitation = asyncToClient.find(
      (m) => "method" in m && m.method === "elicitation/create",
    ) as { params?: Record<string, unknown> } | undefined;
    expect(urlElicitation?.params).toMatchObject({
      mode: "url",
      requestId: 99,
      url: "https://account.minimax.cn/oauth2/device",
    });
    expect(typeof urlElicitation?.params?.["elicitationId"]).toBe("string");
    expect(
      asyncToClient.some((m) => "id" in m && m.id === 99 && "result" in m),
    ).toBe(true);
    expect(
      asyncToRuntime.some((m) => "method" in m && m.method === "authenticate"),
    ).toBe(true);
  });

  it("includes requestId and valid form schema for bridged API-key authenticate", async () => {
    const helperChild = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      killed: boolean;
      kill: () => boolean;
    };
    helperChild.stdin = new PassThrough();
    helperChild.stdout = new PassThrough();
    helperChild.stderr = new PassThrough();
    helperChild.killed = false;
    helperChild.kill = () => {
      helperChild.killed = true;
      return true;
    };
    helperChild.stdin.on("data", (chunk) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        const parsed = JSON.parse(line) as { id?: number };
        if (parsed.id === 1) {
          helperChild.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } })}\n`,
          );
        } else if (parsed.id === 2) {
          helperChild.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} })}\n`,
          );
        }
      }
    });

    const spawnImpl = (() =>
      helperChild as unknown as ChildProcess) as unknown as typeof spawn;
    const asyncToClient: JsonRpcMessage[] = [];
    let resolveAuthDone!: () => void;
    const authDone = new Promise<void>((r) => {
      resolveAuthDone = r;
    });

    const authBridge = new MiniMaxAuthBridge({
      runtime: { command: "/opt/mcode", prefixArgs: [], source: "env" },
      spawnImpl,
      platform: "darwin",
    });
    const proxy = new MiniMaxCodeAcpProxy({
      authBridge,
      onAsyncOutput: (out: ProxyOutput) => {
        for (const msg of out.toClient) {
          asyncToClient.push(msg);
          if (
            "method" in msg &&
            msg.method === "elicitation/create" &&
            "id" in msg
          ) {
            proxy.handleClient({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                action: "accept",
                content: { apiKey: "sk-minimax-test" },
              },
            });
          }
          if ("id" in msg && msg.id === 100) {
            resolveAuthDone();
          }
        }
        for (const msg of out.toRuntime) {
          if ("method" in msg && msg.method === "authenticate" && "id" in msg) {
            proxy.handleRuntime({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        }
      },
    });

    initProxy(proxy, { terminalAuth: false });
    proxy.handleClient({
      jsonrpc: "2.0",
      id: 100,
      method: "authenticate",
      params: { methodId: "minimax-code-api-key" },
    });

    await authDone;
    const formElicitation = asyncToClient.find(
      (m) => "method" in m && m.method === "elicitation/create",
    ) as { params?: Record<string, unknown> } | undefined;
    expect(formElicitation?.params).toMatchObject({
      mode: "form",
      requestId: 100,
    });
    expect(formElicitation?.params?.["elicitationId"]).toBeUndefined();
    expect(
      asyncToClient.some((m) => "id" in m && m.id === 100 && "result" in m),
    ).toBe(true);
  });

  it("projects 0.8.5 modelCapabilities, supports contextWindow & session/set_model, and accepts V2 ai.lody/* client meta", () => {
    const proxy = new MiniMaxCodeAcpProxy();

    // Client advertises V2 reverse-DNS capabilities only (no nested _meta.lody)
    proxy.handleClient({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          auth: { terminal: true },
          _meta: {
            "ai.lody/subagent_events": { version: 1 },
            "ai.lody/elicitation": { version: 1, answerNotes: true },
          },
        },
      },
    });
    const initResp = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        _meta: {
          "minimax-code/profile": "default",
          promptQueueing: { supported: true },
          sideQuestion: { supported: true },
          "minimax-code/extensions": {
            version: 1,
            methods: [
              "mcode/session/steer",
              "mcode/session/btw",
              "mcode/session/goal/get",
              "mcode/session/goal/create",
              "mcode/session/goal/patch",
              "mcode/session/goal/clear",
              "mcode/session/delegation/get",
              "mcode/session/delegation/stop",
              "mcode/session/delegation/transcript",
            ],
          },
        },
      },
    }).toClient[0] as JsonRpcResponse;

    const initResult = initResp.result as {
      agentCapabilities: { _meta: Record<string, unknown> };
      _meta: Record<string, unknown>;
    };
    // Publishes V2 reverse-DNS keys alongside legacy _meta.lody
    expect(initResult.agentCapabilities._meta["ai.lody/usage"]).toEqual({
      version: 1,
    });
    expect(
      initResult.agentCapabilities._meta["ai.lody/steering"],
    ).toMatchObject({ version: 1, transport: "request" });
    // Preserves upstream 0.8.5 initialize._meta
    expect(initResult._meta["promptQueueing"]).toEqual({ supported: true });
    expect(initResult._meta["sideQuestion"]).toEqual({ supported: true });
    expect(initResult._meta["minimax-code/profile"]).toBe("default");

    // session/new with V2 ai.lody/session_config changing model + effort + contextWindow
    proxy.handleClient({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: {
        cwd: "/workspace",
        mcpServers: [],
        _meta: {
          "ai.lody/session_config": {
            version: 1,
            modelId: "minimax/MiniMax-M4",
            configOptionValues: {
              thinkingEffort: "high",
              contextWindow: "1000000",
            },
          },
        },
      },
    });

    const modelsPayload = {
      currentModelId: "minimax/MiniMax-M3",
      availableModels: [
        {
          modelId: "minimax/MiniMax-M3",
          name: "MiniMax M3",
          _meta: {
            "minimax-code/model": {
              providerId: "minimax",
              modelId: "MiniMax-M3",
              contextLimit: 204800,
              thinking: { mode: "forced_off" },
            },
          },
        },
        {
          modelId: "minimax/MiniMax-M4",
          name: "MiniMax M4",
          _meta: {
            "minimax-code/model": {
              providerId: "minimax",
              modelId: "MiniMax-M4",
              contextLimit: 204800,
              contextWindowOptions: [204800, 1000000],
              thinking: {
                mode: "forced_on",
                defaultEffort: "medium",
                effortOptions: ["low", "medium", "high"],
              },
            },
          },
        },
      ],
    };

    const step1 = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: 2,
      result: {
        sessionId: "sess-085",
        models: modelsPayload,
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "minimax/MiniMax-M3",
          },
        ],
      },
    });
    const req1 = step1.toRuntime[0] as JsonRpcRequest;
    expect(req1.method).toBe("session/set_config_option");
    expect(req1.params).toEqual({
      sessionId: "sess-085",
      configId: "model",
      value: "minimax/MiniMax-M4",
    });

    const step2 = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: req1.id,
      result: {
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "minimax/MiniMax-M4",
          },
          {
            id: "thinkingEffort",
            category: "thought_level",
            currentValue: "medium",
          },
          { id: "contextWindow", currentValue: "204800" },
        ],
        models: { ...modelsPayload, currentModelId: "minimax/MiniMax-M4" },
      },
    });
    const req2 = step2.toRuntime[0] as JsonRpcRequest;
    expect(req2.params).toEqual({
      sessionId: "sess-085",
      configId: "thinkingEffort",
      value: "high",
    });

    const step3 = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: req2.id,
      result: {
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "minimax/MiniMax-M4",
          },
          {
            id: "thinkingEffort",
            category: "thought_level",
            currentValue: "high",
          },
          { id: "contextWindow", currentValue: "204800" },
        ],
      },
    });
    const req3 = step3.toRuntime[0] as JsonRpcRequest;
    expect(req3.params).toEqual({
      sessionId: "sess-085",
      configId: "contextWindow",
      value: "1000000",
    });

    const settled = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: req3.id,
      result: {
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "minimax/MiniMax-M4",
          },
          {
            id: "thinkingEffort",
            category: "thought_level",
            currentValue: "high",
          },
          { id: "contextWindow", currentValue: "1000000" },
        ],
      },
    });
    const newResp = settled.toClient[0] as JsonRpcResponse;
    expect(newResp.id).toBe(2);
    const newResult = newResp.result as {
      _meta: {
        "ai.lody/model_capabilities": unknown;
        "ai.lody/model_reasoning_efforts": unknown;
        lody: {
          modelCapabilities: unknown;
          modelReasoningEfforts: unknown;
        };
      };
    };
    const expectedCaps = {
      version: 1,
      models: {
        "minimax/MiniMax-M3": { effortValues: [] },
        "minimax/MiniMax-M4": { effortValues: ["low", "medium", "high"] },
      },
    };
    const expectedEfforts = {
      "minimax/MiniMax-M3": [],
      "minimax/MiniMax-M4": ["low", "medium", "high"],
    };
    expect(newResult._meta.lody.modelCapabilities).toEqual(expectedCaps);
    expect(newResult._meta["ai.lody/model_capabilities"]).toEqual(expectedCaps);
    expect(newResult._meta.lody.modelReasoningEfforts).toEqual(expectedEfforts);
    expect(newResult._meta["ai.lody/model_reasoning_efforts"]).toEqual(
      expectedEfforts,
    );

    // session/set_model updates usage fallback model/contextWindow & projects modelCapabilities
    proxy.handleClient({
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_model",
      params: { sessionId: "sess-085", modelId: "minimax/MiniMax-M3" },
    });
    const setModelResp = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: 3,
      result: {
        models: { ...modelsPayload, currentModelId: "minimax/MiniMax-M3" },
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "minimax/MiniMax-M3",
          },
        ],
      },
    }).toClient[0] as JsonRpcResponse;
    expect(
      (
        setModelResp.result as {
          _meta: { lody: { modelReasoningEfforts: unknown } };
        }
      )._meta.lody.modelReasoningEfforts,
    ).toEqual(expectedEfforts);

    // Prompt usage uses the updated modelId and contextLimit from session/set_model
    proxy.handleClient({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: {
        sessionId: "sess-085",
        prompt: [{ type: "text", text: "ping" }],
        _meta: { "ai.lody/goal_control": { version: 1, action: "clear" } },
      },
    });
    // Goal clear should have been intercepted from V2 ai.lody/goal_control
    // (sent as synthetic mcode/session/goal/clear).
    const promptWithUsage = proxy.handleClient({
      jsonrpc: "2.0",
      id: 5,
      method: "session/prompt",
      params: { sessionId: "sess-085", prompt: [{ type: "text", text: "hi" }] },
    });
    expect(promptWithUsage.toRuntime).toHaveLength(1);
    const promptDone = proxy.handleRuntime({
      jsonrpc: "2.0",
      id: 5,
      result: {
        stopReason: "end_turn",
        usage: { totalTokens: 50, inputTokens: 30, outputTokens: 20 },
        _meta: { "minimax-code/turn": { runId: "acp_r5", turnId: "t5" } },
      },
    });
    const usageNotif = promptDone.toClient[0] as JsonRpcNotification;
    expect(usageNotif.method).toBe(LODY_EXTENSION_METHODS.sessionUsageUpdate);
    expect(
      (
        usageNotif.params as {
          usage: { contextWindow: number };
          modelUsage: Record<string, unknown>;
        }
      ).usage.contextWindow,
    ).toBe(204800);
    expect(
      Object.keys(
        (usageNotif.params as { modelUsage: Record<string, unknown> })
          .modelUsage,
      ),
    ).toEqual(["minimax/MiniMax-M3"]);
  });
});
