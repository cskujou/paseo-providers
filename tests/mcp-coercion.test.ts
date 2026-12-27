import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMcpProxy,
  type CoercionEvent,
  type McpProxy,
} from "../providers/antigravity-provider/server/internal/mcp-proxy.js";
import {
  buildCoercionRules,
  coerceToolArguments,
  TOOL_CALL,
} from "../providers/antigravity-provider/server/internal/mcp-tools.js";
import { MetaToolCalls } from "../providers/antigravity-provider/server/internal/meta-tool-calls.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

describe("MCP schema argument coercion", () => {
  it("coerces stringified objects, arrays, nested containers, and union branches while leaving strings intact", () => {
    const rules = buildCoercionRules([
      {
        name: "sample_tool",
        inputSchema: {
          type: "object",
          properties: {
            tags: { type: "array", items: { type: "string" } },
            filter: {
              type: "object",
              properties: {
                nestedList: { type: "array", items: { type: "string" } },
                meta: { type: "object" },
              },
            },
            note: { type: "string" },
            nullableOrObj: { anyOf: [{ type: "null" }, { type: "object" }] },
          },
        },
      },
    ]);

    const result = coerceToolArguments(rules, "sample_tool", {
      tags: '["alpha","beta"]',
      filter: '{"nestedList":"[\\"x\\",\\"y\\"]","meta":"{\\"ok\\":true}"}',
      note: '{"keep":"as string"}',
      nullableOrObj: '{"mode":"strict"}',
    });

    expect(result.changed).toBe(true);
    expect(result.arguments).toEqual({
      tags: ["alpha", "beta"],
      filter: { nestedList: ["x", "y"], meta: { ok: true } },
      note: '{"keep":"as string"}',
      nullableOrObj: { mode: "strict" },
    });
    expect(result.paths).toEqual(
      expect.arrayContaining([
        "tags",
        "filter",
        "filter.nestedList",
        "filter.meta",
        "nullableOrObj",
      ]),
    );
    expect(result.paths).not.toContain("note");
  });

  it("leaves invalid or non-matching strings untouched so upstream validation catches them", () => {
    const rules = buildCoercionRules([
      {
        name: "sample_tool",
        inputSchema: {
          type: "object",
          properties: {
            tags: { type: "array", items: { type: "string" } },
            config: { type: "object" },
          },
        },
      },
    ]);
    const result = coerceToolArguments(rules, "sample_tool", {
      tags: "not-json",
      config: '["array-not-object"]',
    });
    expect(result.changed).toBe(false);
    expect(result.arguments).toEqual({
      tags: "not-json",
      config: '["array-not-object"]',
    });
  });

  it("coerces live arguments on both direct and tool_call routes through createMcpProxy and MetaToolCalls", async () => {
    const receivedCalls: Array<{ name: string; arguments: unknown }> = [];
    const upstreamTools = [
      {
        name: "create_agent",
        description: "Create an agent",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string" },
            labels: { type: "array", items: { type: "string" } },
            options: { type: "object" },
          },
        },
      },
      {
        name: "create_schedule",
        description: "Create a recurring schedule",
        inputSchema: {
          type: "object",
          properties: {
            cron: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            payload: { type: "object" },
          },
        },
      },
    ];

    const upstream = createServer(
      async (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: unknown;
          method?: string;
          params?: { name?: string; arguments?: unknown };
        };
        res.setHeader("content-type", "application/json");
        if (body.method === "tools/list") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { tools: upstreamTools },
            }),
          );
          return;
        }
        if (body.method === "tools/call") {
          receivedCalls.push({
            name: String(body.params?.name),
            arguments: body.params?.arguments,
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: "ok" }] },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
      },
    );
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.close(() => resolve());
        }),
    );
    const { port } = upstream.address() as AddressInfo;

    const coercedEvents: CoercionEvent[] = [];
    const proxy: McpProxy = await createMcpProxy({
      upstream: new URL(`http://127.0.0.1:${port}/mcp/agents`),
      directTools: ["create_agent"],
      onCoerced: (event) => coercedEvents.push(event),
    });
    cleanups.push(() => proxy.close());

    const post = async (payload: unknown) => {
      const response = await fetch(proxy.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...proxy.headers,
        },
        body: JSON.stringify(payload),
      });
      return response.json();
    };

    // 1. Direct route coercion
    await post({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_agent",
        arguments: {
          name: "worker",
          labels: '["fast","ci"]',
          options: '{"retries":2}',
        },
      },
    });

    // 2. Meta tool_call route coercion (including JSON-stringified arguments wrapper)
    await post({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: TOOL_CALL,
        arguments: {
          name: "create_schedule",
          arguments:
            '{"cron":"*/5 * * * *","tags":"[\\"ops\\"]","payload":"{\\"dry\\":false}"}',
        },
      },
    });

    expect(receivedCalls).toEqual([
      {
        name: "create_agent",
        arguments: {
          name: "worker",
          labels: ["fast", "ci"],
          options: { retries: 2 },
        },
      },
      {
        name: "create_schedule",
        arguments: {
          cron: "*/5 * * * *",
          tags: ["ops"],
          payload: { dry: false },
        },
      },
    ]);
    expect(coercedEvents).toEqual([
      {
        tool: "create_agent",
        route: "direct",
        count: 2,
        paths: ["labels", "options"],
      },
      {
        tool: "create_schedule",
        route: "meta",
        count: 2,
        paths: ["tags", "payload"],
      },
    ]);

    // 3. MetaToolCalls live coercion on agy >= 1.5.26 call_mcp_tool double-wrapper
    const mapper = new MetaToolCalls(["paseo"]);
    const mapped = mapper.map(
      {
        jsonrpc: "2.0",
        id: 99,
        method: "session/request_permission",
        params: {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc-1",
            name: "call_mcp_tool",
            rawInput: {
              ServerName: "paseo",
              ToolName: TOOL_CALL,
              Arguments: {
                name: "create_schedule",
                arguments: {
                  cron: "0 * * * *",
                  tags: '["nightly"]',
                  payload: '{"env":"prod"}',
                },
              },
            },
          },
          options: [
            { optionId: "once", name: "Allow once", kind: "allow_once" },
            { optionId: "always", name: "Always", kind: "allow_always" },
          ],
        },
      } as unknown as AcpStreamMessage,
      () => true,
      proxy.coerce,
    ) as unknown as {
      params: {
        toolCall: { name: string; rawInput: Record<string, unknown> };
        options: Array<{ kind: string }>;
      };
    };

    expect(mapped.params.toolCall.name).toBe("call_mcp_tool");
    expect(mapped.params.toolCall.rawInput).toEqual({
      ServerName: "paseo",
      ToolName: "create_schedule",
      Arguments: {
        cron: "0 * * * *",
        tags: ["nightly"],
        payload: { env: "prod" },
      },
    });
    // Lasting allow_always option stripped for meta tool_call!
    expect(mapped.params.options.map((o) => o.kind)).toEqual(["allow_once"]);

    // 4. Legacy mcp_paseo_tool_call path unwraps directly to mcp_paseo_<target>
    const legacyMapped = mapper.map(
      {
        jsonrpc: "2.0",
        id: 100,
        method: "session/request_permission",
        params: {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc-2",
            name: `mcp_paseo_${TOOL_CALL}`,
            rawInput: {
              name: "create_schedule",
              arguments: {
                cron: "0 * * * *",
                tags: '["daily"]',
              },
            },
          },
          options: [
            { optionId: "once", name: "Allow once", kind: "allow_once" },
            { optionId: "always", name: "Always", kind: "allow_always" },
          ],
        },
      } as unknown as AcpStreamMessage,
      () => true,
      proxy.coerce,
    ) as unknown as {
      params: {
        toolCall: { name: string; rawInput: Record<string, unknown> };
        options: Array<{ kind: string }>;
      };
    };
    expect(legacyMapped.params.toolCall.name).toBe("mcp_paseo_create_schedule");
    expect(legacyMapped.params.toolCall.rawInput).toEqual({
      cron: "0 * * * *",
      tags: ["daily"],
    });
    expect(legacyMapped.params.options.map((o) => o.kind)).toEqual([
      "allow_once",
    ]);
  });
});
