import assert from "node:assert/strict";
import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ambiguousServer,
  expose,
  parseCall,
  resolveCall,
  searchTools,
  TOOL_CALL,
  TOOL_SEARCH,
  type McpTool,
} from "../providers/antigravity-provider/server/internal/mcp-tools.js";
import {
  createMcpProxy,
  MetaToolCollision,
} from "../providers/antigravity-provider/server/internal/mcp-proxy.js";
import { MetaToolCalls } from "../providers/antigravity-provider/server/internal/meta-tool-calls.js";
import { createMcpProxySettingsStore } from "../providers/antigravity-provider/server/internal/settings-store.js";
import { createAntigravityProvider } from "../providers/antigravity-provider/server/provider.js";
import {
  mcpLazyProxySettingsSchema,
  type McpLazyProxySettings,
} from "../providers/antigravity-provider/shared/settings.js";

const tool = (
  name: string,
  description = `${name} description`,
  padding = 0,
): McpTool => ({
  name,
  description,
  inputSchema: {
    type: "object",
    properties: {
      value: { type: "string", description: "x".repeat(padding) },
    },
  },
});

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("MCP tools & MetaToolCalls", () => {
  const upstream = [
    tool("list_agents"),
    tool("create_agent"),
    tool("kill_agent"),
    tool("rename_workspace"),
  ];

  it("keeps direct tools in upstream order and defers the rest behind two meta-tools", () => {
    const got = expose(upstream, [
      "rename_workspace",
      "missing_tool",
      "create_agent",
      "create_agent",
    ]);
    assert.deepEqual(
      got.tools.map((t) => t.name),
      ["create_agent", "rename_workspace", TOOL_SEARCH, TOOL_CALL],
    );
    assert.deepEqual(got.direct, ["create_agent", "rename_workspace"]);
    assert.equal(got.deferred, 2);
    assert.deepEqual(got.overflow, []);
    assert.deepEqual(got.shadowed, []);
    assert.match(String(got.tools[2]?.description), /list_agents, kill_agent/);
  });

  it("searches, enforces budget, detects collisions and strips toolSummary", () => {
    const got = searchTools(upstream, "agent kill_agent");
    assert.equal(got.tools[0]?.name, "kill_agent");
    assert.equal(ambiguousServer(["paseo", "paseo_other"]), undefined);
    assert.equal(ambiguousServer(["paseo", "paseo_tool"]), "paseo_tool");
    assert.deepEqual(
      parseCall({
        name: " kill_agent ",
        arguments: { agentId: "a", toolSummary: "inner" },
        toolSummary: "outer",
      }),
      { name: "kill_agent", arguments: { agentId: "a" } },
    );
    assert.ok("error" in resolveCall(upstream, { name: TOOL_CALL }));
  });

  it("restores proxied tool calls on updates and permission cards without lasting grants", () => {
    const META = "mcp_paseo_tool_call";
    const calls = new MetaToolCalls();
    const wire = {
      name: META,
      title: `Run ${META}`,
      kind: "other",
      status: "pending",
      rawInput: {
        name: "archive_workspace",
        arguments: { workspaceId: "w", toolSummary: "hidden" },
        toolSummary: "outer",
      },
    };
    const updateFrame = {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s",
        update: { sessionUpdate: "tool_call", toolCallId: "t", ...wire },
      },
    } as AcpStreamMessage;
    const mappedUpdate = calls.map(updateFrame, () => true) as {
      params: { update: Record<string, unknown> };
    };
    assert.equal(
      mappedUpdate.params.update.name,
      "mcp_paseo_archive_workspace",
    );
    assert.deepEqual(mappedUpdate.params.update.rawInput, {
      workspaceId: "w",
    });

    const permissionFrame = {
      jsonrpc: "2.0",
      id: "1",
      method: "session/request_permission",
      params: {
        sessionId: "s",
        toolCall: { toolCallId: "t", ...wire },
        options: [
          { optionId: "always", name: "Always allow", kind: "allow_always" },
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
          { optionId: "never", name: "Never", kind: "reject_always" },
        ],
      },
    } as AcpStreamMessage;
    const mappedPerm = calls.map(permissionFrame, () => true) as {
      params: {
        toolCall: Record<string, unknown>;
        options: Array<{ optionId: string; kind: string }>;
      };
    };
    assert.equal(
      mappedPerm.params.toolCall.name,
      "mcp_paseo_archive_workspace",
    );
    assert.deepEqual(
      mappedPerm.params.options.map((o) => o.kind),
      ["allow_once", "reject_once"],
    );
  });
});

describe("MCP loopback proxy HTTP server & live provider wiring", () => {
  it("lists direct + meta-tools, searches deferred tools, forwards tool_call, and enforces auth", async () => {
    const TOOLS = [
      tool("list_agents"),
      tool("create_agent"),
      tool("kill_agent"),
      tool("rename_workspace"),
    ];
    const seenHeaders: IncomingHttpHeaders[] = [];
    const upstream = createServer((req, res: ServerResponse) => {
      seenHeaders.push(req.headers);
      const chunks: Buffer[] = [];
      req
        .on("data", (c) => chunks.push(c))
        .on("end", () => {
          const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            id?: unknown;
            method?: string;
            params?: Record<string, unknown>;
          };
          if (rpc.method === "tools/list") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { tools: TOOLS },
              }),
            );
            return;
          }
          if (rpc.method === "tools/call") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: `ran ${String(rpc.params?.name)}:${JSON.stringify(rpc.params?.arguments)}`,
                    },
                  ],
                },
              }),
            );
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
        });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const port = (upstream.address() as AddressInfo).port;
    const proxy = await createMcpProxy({
      upstream: new URL(`http://127.0.0.1:${port}/mcp/agents`),
      headers: { Authorization: "Bearer secret-upstream-token" },
      directTools: ["list_agents"],
    });
    try {
      const badAuth = await fetch(proxy.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(badAuth.status).toBe(401);

      const listed = (await fetch(proxy.url, {
        method: "POST",
        headers: {
          ...proxy.headers,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }).then((r) => r.json())) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listed.result.tools.map((t) => t.name)).toEqual([
        "list_agents",
        TOOL_SEARCH,
        TOOL_CALL,
      ]);

      const called = (await fetch(proxy.url, {
        method: "POST",
        headers: {
          ...proxy.headers,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: TOOL_CALL,
            arguments: {
              name: "kill_agent",
              arguments: { agentId: "ag-1", toolSummary: "stop it" },
              toolSummary: "outer",
            },
          },
        }),
      }).then((r) => r.json())) as {
        result: { content: Array<{ text: string }> };
      };
      expect(called.result.content[0]?.text).toBe(
        'ran kill_agent:{"agentId":"ag-1"}',
      );
      expect(seenHeaders[0]?.authorization).toBe(
        "Bearer secret-upstream-token",
      );
    } finally {
      await proxy.close();
      upstream.closeAllConnections();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  it("refuses starting proxy when upstream already has meta-tool names", async () => {
    const upstream = createServer((req, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req
        .on("data", (c) => chunks.push(c))
        .on("end", () => {
          const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            id?: unknown;
            method?: string;
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result:
                rpc.method === "tools/list" ? { tools: [tool(TOOL_CALL)] } : {},
            }),
          );
        });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const port = (upstream.address() as AddressInfo).port;
    try {
      await expect(
        createMcpProxy({
          upstream: new URL(`http://127.0.0.1:${port}/mcp/agents`),
          directTools: [],
        }),
      ).rejects.toBeInstanceOf(MetaToolCollision);
    } finally {
      upstream.closeAllConnections();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  it("rewrites session.open mcpServers.paseo, restores approval card, and tears proxy down on session.close", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "agy-mcp-session-"));
    tempDirs.push(home);

    const upstream = createServer((req, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req
        .on("data", (c) => chunks.push(c))
        .on("end", () => {
          const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            id?: unknown;
            method?: string;
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result:
                rpc.method === "tools/list"
                  ? { tools: [tool("list_agents"), tool("kill_agent")] }
                  : {},
            }),
          );
        });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const port = (upstream.address() as AddressInfo).port;

    const settingsValues: McpLazyProxySettings =
      mcpLazyProxySettingsSchema.parse({
        enabled: true,
        directTools: ["list_agents"],
      });
    const mcpProxyStore = createMcpProxySettingsStore({
      read: async () => ({
        status: "ready",
        revision: "r1",
        values: settingsValues,
      }),
      subscribe: () => () => {},
    });

    const acpScript = `
      import { createInterface } from "node:readline";
      let model = "gemini-4-carbon";
      let thought = "medium";
      let mode = "default";
      let capturedPaseo = null;
      let promptId = null;
      const configOptions = () => [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ value: "gemini-4-carbon", name: "Gemini" }] },
        { id: "reasoning", name: "Thinking", category: "thought_level", type: "select", currentValue: thought, options: [{ value: "medium", name: "medium" }] },
        { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode, options: [{ value: "auto", name: "auto" }, { value: "default", name: "default" }] },
      ];
      createInterface({ input: process.stdin }).on("line", (line) => {
        const frame = JSON.parse(line);
        if (frame.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1 } }) + "\\n");
          return;
        }
        if (frame.method === "session/new") {
          capturedPaseo = frame.params.mcpServers.find((s) => s.name === "paseo");
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "conv-mcp-1", configOptions: configOptions() } }) + "\\n");
          return;
        }
        if (frame.method === "session/set_config_option") {
          if (frame.params.configId === "mode") mode = frame.params.value;
          if (frame.params.configId === "model") model = frame.params.value;
          if (frame.params.configId === "reasoning") thought = frame.params.value;
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { configOptions: configOptions() } }) + "\\n");
          return;
        }
        if (frame.method === "session/close") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }) + "\\n");
          return;
        }
        if (frame.method === "session/prompt") {
          promptId = frame.id;
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "conv-mcp-1",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-probe",
                name: "mcp_paseo_probe",
                rawInput: { proxyUrl: capturedPaseo.url, hasAuth: capturedPaseo.headers.some((h) => h.name === "Authorization") },
                status: "completed"
              }
            }
          }) + "\\n");
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: 99,
            method: "session/request_permission",
            params: {
              sessionId: "conv-mcp-1",
              toolCall: {
                toolCallId: "tc-call",
                name: "mcp_paseo_tool_call",
                title: "Call Paseo tool",
                rawInput: { name: "kill_agent", arguments: { agentId: "target-1", toolSummary: "drop" }, toolSummary: "outer" },
              },
              options: [
                { optionId: "always", name: "Always", kind: "allow_always" },
                { optionId: "once", name: "Allow once", kind: "allow_once" },
                { optionId: "deny", name: "Deny", kind: "reject_once" }
              ]
            }
          }) + "\\n");
          return;
        }
        if (frame.id === 99 && promptId !== null) {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } }) + "\\n");
          promptId = null;
        }
      });
    `;

    const provider = createAntigravityProvider(undefined, { mcpProxyStore });
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "permission"],
      launch: {
        command: process.execPath,
        args: ["--input-type=module", "-e", acpScript],
        env: { HOME: home },
      },
    });
    const events: ProviderEvent[] = [];
    const seenProxyUrls: string[] = [];
    conn.onEvent((e) => {
      events.push(e);
      if (
        e.type === "timeline.item" &&
        e.item.type === "tool_call" &&
        e.item.name === "paseo.probe" &&
        e.item.detail.type === "unknown" &&
        e.item.detail.input &&
        typeof e.item.detail.input === "object" &&
        "proxyUrl" in e.item.detail.input
      ) {
        seenProxyUrls.push(String(e.item.detail.input.proxyUrl));
      }
      if (e.type === "session.permission") {
        void conn.send({
          type: "session.permission",
          sessionId: e.sessionId,
          permissionId: e.request.id,
          response: { behavior: "allow", selectedActionId: "once" },
        });
      }
    });

    try {
      await conn.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "s-mcp",
        history: "skip",
        config: {
          cwd: home,
          env: { HOME: home },
          persist: false,
          settings: {},
          mcpServers: {
            paseo: { type: "http", url: `http://127.0.0.1:${port}/mcp/agents` },
          },
        },
      });
      await vi.waitFor(() => {
        expect(
          events.some(
            (e) => e.type === "session.ready" && e.sessionId === "s-mcp",
          ),
        ).toBe(true);
      });

      await conn.send({
        type: "session.prompt",
        sessionId: "s-mcp",
        prompt: {
          clientMessageId: "m-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "hi" }] },
        },
      });
      await vi.waitFor(() => {
        expect(
          events.some(
            (e) => e.type === "session.turn" && e.state === "completed",
          ),
        ).toBe(true);
      });
      expect(seenProxyUrls[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      expect(seenProxyUrls[0]).not.toContain(`:${port}/mcp/agents`);
      const perm = events.find(
        (e): e is Extract<ProviderEvent, { type: "session.permission" }> =>
          e.type === "session.permission",
      );
      expect(perm?.request.name).toBe("paseo.kill_agent");
      expect(perm?.request.actions?.map((a) => a.id)).toEqual(["once", "deny"]);
      expect(perm?.request.detail).toEqual({
        type: "unknown",
        input: { agentId: "target-1" },
        output: null,
      });

      await conn.send({
        type: "session.close",
        requestId: "close-1",
        sessionId: "s-mcp",
      });
      await vi.waitFor(() => {
        expect(
          events.some(
            (e) => e.type === "request.completed" && e.requestId === "close-1",
          ),
        ).toBe(true);
      });
      await expect(fetch(seenProxyUrls[0]!)).rejects.toThrow();
    } finally {
      await conn.close();
      mcpProxyStore.dispose();
      upstream.closeAllConnections();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });
});
