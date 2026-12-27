import { describe, expect, it } from "vitest";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { WireSteer } from "../providers/antigravity-provider/server/internal/wire-steer.js";
import { MetaToolCalls } from "../providers/antigravity-provider/server/internal/meta-tool-calls.js";

describe("WireSteer", () => {
  it("hands off ownership across consecutive native wire steers and settles back to corePromptId", async () => {
    const handoffs: Array<[string, string | number, string | number]> = [];
    const steer = new WireSteer((sid, from, to) => {
      handoffs.push([sid, from, to]);
      return true;
    });

    steer.observeOutbound({
      jsonrpc: "2.0",
      id: 7,
      method: "session/prompt",
      params: { sessionId: "s1", prompt: [{ type: "text", text: "first" }] },
    });
    expect(steer.canSteer("s1")).toBe(true);

    // First steer
    const s1 = steer.begin("s1", [{ type: "text", text: "steer 1" }]);
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    expect(steer.canSteer("s1")).toBe(false);

    // Predecessor resolves with end_turn -> swallowed, handoff recorded, receipt succeeds
    const pred1 = steer.inbound({
      jsonrpc: "2.0",
      id: 7,
      result: { stopReason: "end_turn" },
    } as AcpStreamMessage);
    expect(pred1.swallow).toBe(true);
    expect(await s1.promise).toEqual({ ok: true, wireId: s1.wireId });
    expect(steer.canSteer("s1")).toBe(true);

    // Second chained steer
    const s2 = steer.begin("s1", [{ type: "text", text: "steer 2" }]);
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;

    const pred2 = steer.inbound({
      jsonrpc: "2.0",
      id: s1.wireId,
      result: { stopReason: "end_turn" },
    } as AcpStreamMessage);
    expect(pred2.swallow).toBe(true);
    expect(await s2.promise).toEqual({ ok: true, wireId: s2.wireId });

    // Final owner settles back to original corePromptId (7)
    const final = steer.inbound({
      jsonrpc: "2.0",
      id: s2.wireId,
      result: { stopReason: "end_turn" },
    } as AcpStreamMessage);
    expect(final.swallow).toBe(false);
    expect(final.settleCore?.corePromptId).toBe(7);
    expect(handoffs).toEqual([
      ["s1", 7, s1.wireId],
      ["s1", s1.wireId, s2.wireId],
    ]);
  });

  it("buffers out-of-order early steer completion until predecessor hands off", async () => {
    const steer = new WireSteer(() => true);
    steer.observeOutbound({
      jsonrpc: "2.0",
      id: 11,
      method: "session/prompt",
      params: { sessionId: "s1", prompt: [] },
    });
    const started = steer.begin("s1", [{ type: "text", text: "fast" }]);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const early = steer.inbound({
      jsonrpc: "2.0",
      id: started.wireId,
      result: { stopReason: "end_turn" },
    } as AcpStreamMessage);
    expect(early.swallow).toBe(true);

    const handoff = steer.inbound({
      jsonrpc: "2.0",
      id: 11,
      result: { stopReason: "end_turn" },
    } as AcpStreamMessage);
    expect(handoff.swallow).toBe(true);
    expect(handoff.followUp?.settleCore?.corePromptId).toBe(11);
    expect(await started.promise).toEqual({ ok: true, wireId: started.wireId });
  });

  it("fails only the steer receipt on RPC rejection and leaves predecessor running", async () => {
    const steer = new WireSteer(() => true);
    steer.observeOutbound({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: "s1", prompt: [] },
    });
    const started = steer.begin("s1", [{ type: "text", text: "bad" }]);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const rejected = steer.inbound({
      jsonrpc: "2.0",
      id: started.wireId,
      error: { code: -32000, message: "denied" },
    } as AcpStreamMessage);
    expect(rejected.swallow).toBe(true);
    expect(await started.promise).toEqual({
      ok: false,
      error: "Steer prompt rejected (code -32000).",
    });

    // Original predecessor still settles cleanly
    const finished = steer.inbound({
      jsonrpc: "2.0",
      id: 3,
      result: { stopReason: "end_turn" },
    } as AcpStreamMessage);
    expect(finished.swallow).toBe(false);
    expect(finished.settleCore?.corePromptId).toBe(3);
  });

  it("retains and drains an in-flight steer if the predecessor is canceled", async () => {
    const steer = new WireSteer(() => true);
    steer.observeOutbound({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId: "s1", prompt: [] },
    });
    const started = steer.begin("s1", [{ type: "text", text: "race" }]);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const canceled = steer.inbound({
      jsonrpc: "2.0",
      id: 4,
      result: { stopReason: "cancelled" },
    } as AcpStreamMessage);
    expect(canceled.swallow).toBe(false);
    expect(canceled.settleCore?.corePromptId).toBe(4);
    expect(canceled.retain).toEqual({
      sessionId: "s1",
      predecessorId: 4,
      wireId: started.wireId,
    });
    expect(await started.promise).toEqual({
      ok: false,
      error: "Active prompt was cancelled during steer.",
    });

    const lateDrained = steer.inbound({
      jsonrpc: "2.0",
      id: started.wireId,
      result: { stopReason: "cancelled" },
    } as AcpStreamMessage);
    expect(lateDrained.swallow).toBe(true);
    expect(lateDrained.watchFrame).toBeDefined();
    expect(steer.draining).toBe(false);
  });

  it("times out steer receipt first, then fails transport if ownership stays unconfirmed", async () => {
    const steer = new WireSteer(() => true);
    steer.observeOutbound({
      jsonrpc: "2.0",
      id: 9,
      method: "session/prompt",
      params: { sessionId: "s1", prompt: [] },
    });
    const started = steer.begin("s1", [{ type: "text", text: "slow" }], 100);
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const t0 = Date.now();
    expect(steer.check(t0 + 150)).toBeUndefined();
    expect(await started.promise).toEqual({
      ok: false,
      error: "Steer prompt timed out.",
    });
    expect(steer.check(t0 + 150 + 5_001)).toContain(
      "could not confirm steer ownership",
    );
  });
});

describe("MetaToolCalls call_mcp_tool double-unwrapping", () => {
  it("unwraps call_mcp_tool(paseo, tool_call) on live updates and restricts lasting permission grants", () => {
    const mapper = new MetaToolCalls();
    const callFrame = mapper.map(
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            name: "call_mcp_tool",
            title: "Run tool_call",
            status: "in_progress",
            rawInput: {
              ServerName: "paseo",
              ToolName: "tool_call",
              Arguments: {
                name: "create_agent",
                arguments: { prompt: "hello" },
              },
            },
          },
        },
      } as unknown as AcpStreamMessage,
      () => true,
    ) as unknown as {
      params: { update: Record<string, unknown> };
    };
    expect(callFrame.params.update.name).toBe("call_mcp_tool");
    expect(callFrame.params.update.title).toBe("Run create_agent");
    expect(callFrame.params.update.rawInput).toEqual({
      ServerName: "paseo",
      ToolName: "create_agent",
      Arguments: { prompt: "hello" },
    });

    // Sparse permission approval should inherit unwrapped args and strip allow_always/reject_always
    const permFrame = mapper.map(
      {
        jsonrpc: "2.0",
        id: 50,
        method: "session/request_permission",
        params: {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc-1",
            name: "call_mcp_tool",
            rawInput: null,
          },
          options: [
            { optionId: "a1", name: "Allow once", kind: "allow_once" },
            { optionId: "a2", name: "Allow always", kind: "allow_always" },
            { optionId: "r1", name: "Reject once", kind: "reject_once" },
            { optionId: "r2", name: "Reject always", kind: "reject_always" },
          ],
        },
      } as unknown as AcpStreamMessage,
      () => true,
    ) as unknown as {
      params: {
        toolCall: Record<string, unknown>;
        options: Array<{ kind: string }>;
      };
    };
    expect(permFrame.params.toolCall.rawInput).toEqual({
      ServerName: "paseo",
      ToolName: "create_agent",
      Arguments: { prompt: "hello" },
    });
    expect(permFrame.params.options.map((o) => o.kind)).toEqual([
      "allow_once",
      "reject_once",
    ]);
  });
});
