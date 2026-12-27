import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { afterEach, describe, expect, it } from "vitest";
import {
  boardDetail,
  isBoardTool,
} from "../providers/antigravity-provider/server/internal/board-tools.js";
import { createAutoCompactor } from "../providers/antigravity-provider/server/internal/auto-compact.js";
import {
  PromptSanitizer,
  sanitizeChatHistoryText,
} from "../providers/antigravity-provider/server/internal/prompt-sanitize.js";
import {
  configuredProviders,
  isOwnedProviderId,
} from "../providers/antigravity-provider/server/internal/provider-config.js";
import {
  normalizeSessionCwd,
  normalizeSessionCwds,
} from "../providers/antigravity-provider/server/internal/session-cwd.js";
import { SessionRegistry } from "../providers/antigravity-provider/server/internal/session-registry.js";
import { NativeToolCards } from "../providers/antigravity-provider/server/internal/subagent-definitions.js";
import { readSwarmBoardState } from "../providers/antigravity-provider/server/internal/swarm-state.js";
import {
  createSwarmWatchHandler,
  decodeNativeSessionId,
} from "../providers/antigravity-provider/server/internal/swarm-subscription.js";
import { buildToolDetail } from "../providers/antigravity-provider/server/internal/timeline.js";
import { createTitleSyncer } from "../providers/antigravity-provider/server/internal/title-sync.js";
import { ToolResultMapper } from "../providers/antigravity-provider/server/internal/tool-results.js";
import { Watch } from "../providers/antigravity-provider/server/internal/watch.js";
import {
  quoteWindowsArg,
  windowsCommandLine,
} from "../providers/antigravity-provider/server/internal/windows-job.js";
import { createAntigravityProvider } from "../providers/antigravity-provider/server/provider.js";
import { AntigravityUsage } from "../providers/antigravity-provider/server/usage.js";
import type { SwarmWatchEvent } from "../providers/antigravity-provider/shared/swarm.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("PromptSanitizer", () => {
  it("neutralizes slash commands inside <chat-history-summary> while keeping paths, URLs, and outer commands intact", () => {
    const input = [
      "/swarm start real command",
      "<chat-history-summary>",
      "User ran /swarm and /compact on /home/user/compact and visited https://example.com/plan",
      "</chat-history-summary>",
    ].join("\n");
    const sanitized = sanitizeChatHistoryText(input);
    expect(sanitized).toContain("/swarm start real command");
    expect(sanitized).toContain("\uFF0Fswarm and \uFF0Fcompact");
    expect(sanitized).toContain("/home/user/compact");
    expect(sanitized).toContain("https://example.com/plan");
  });

  it("learns dynamic commands from available_commands_update per session", () => {
    const sanitizer = new PromptSanitizer();
    sanitizer.observeInbound({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "custom-deploy" }],
        },
      },
    } as unknown as AcpStreamMessage);

    const frame = sanitizer.sanitizeOutbound({
      jsonrpc: "2.0",
      id: 1,
      method: "session/prompt",
      params: {
        sessionId: "s1",
        prompt: [
          {
            type: "text",
            text: "<chat-history-summary>Ran /custom-deploy</chat-history-summary>",
          },
        ],
      },
    });
    const prompt = (frame.params as { prompt: Array<{ text: string }> }).prompt;
    expect(prompt[0]!.text).toBe(
      "<chat-history-summary>Ran \uFF0Fcustom-deploy</chat-history-summary>",
    );
  });
});

describe("NativeToolCards, board tools, and ToolResultMapper", () => {
  it("redacts define_subagent SystemPrompt while preserving MCP define_subagent tools", () => {
    const cards = new NativeToolCards();
    const nativeFrame = cards.map({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-def",
          name: "define_subagent",
          status: "completed",
          rawInput: {
            Name: "reviewer",
            Description: "Reviews PRs",
            SystemPrompt: "SECRET PROMPT",
          },
          rawOutput: "echoed SECRET PROMPT",
        },
      },
    } as unknown as AcpStreamMessage) as unknown as {
      params: { update: { rawInput: unknown; rawOutput: unknown } };
    };

    expect(nativeFrame.params.update.rawInput).toEqual({
      Name: "reviewer",
      Description: "Reviews PRs",
    });
    expect(nativeFrame.params.update.rawOutput).toBeNull();

    // MCP tool named define_subagent must NOT be redacted as native.
    const mcpFrame = cards.map({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-mcp",
          name: "mcp_custom_define_subagent",
          status: "completed",
          rawInput: { SystemPrompt: "keep-mcp-arg" },
        },
      },
    } as unknown as AcpStreamMessage) as unknown as {
      params: { update: { rawInput: unknown } };
    };
    expect(mcpFrame.params.update.rawInput).toEqual({
      SystemPrompt: "keep-mcp-arg",
    });
  });

  it("formats Swarm board tools cleanly and redacts private message text", () => {
    expect(isBoardTool("post_message")).toBe(true);
    expect(isBoardTool("read_file")).toBe(false);
    expect(
      boardDetail("post_message", {
        channel: "general",
        text: "private body redacted",
      }),
    ).toEqual({
      type: "plain_text",
      icon: "bot",
      label: "Post message",
      text: "Channel: general",
    });
    expect(
      buildToolDetail({
        toolCallId: "tc-b",
        name: "swarm",
        title: "swarm",
        kind: "other",
        status: "completed",
        rawInput: { action: "add", name: "worker-1", brief: "SECRET BRIEF" },
        rawOutput: { members: [{ name: "worker-1" }] },
        locations: [],
      }),
    ).toEqual({
      type: "plain_text",
      icon: "bot",
      label: "Swarm: add worker-1",
      text: "Action: add\nName: worker-1\nMembers: 1",
    });
  });

  it("maps ACP content text blocks to rawOutput without overwriting native rawOutput", () => {
    const mapper = new ToolResultMapper();
    const synthesized = mapper.map({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          content: [
            { type: "content", content: { type: "text", text: "line 1" } },
            { type: "content", content: { type: "text", text: "line 2" } },
          ],
        },
      },
    } as unknown as AcpStreamMessage) as unknown as {
      params: { update: { rawOutput: unknown } };
    };
    expect(synthesized.params.update.rawOutput).toBe("line 1\nline 2");

    // Native rawOutput wins and sticks
    const native = mapper.map({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-2",
          rawOutput: { native: true },
          content: [
            { type: "content", content: { type: "text", text: "ignored" } },
          ],
        },
      },
    } as unknown as AcpStreamMessage) as unknown as {
      params: { update: { rawOutput: unknown } };
    };
    expect(native.params.update.rawOutput).toEqual({ native: true });
  });
});

describe("normalizeSessionCwds and Windows Job helpers", () => {
  it("normalizes file:// URIs and percent-encoded paths while rejecting traversal", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "agy-cwd-"));
    dirs.push(base);
    const spaced = path.join(base, "my project");
    await mkdir(spaced);

    expect(normalizeSessionCwd(`file://${encodeURI(spaced)}`)).toBe(spaced);
    expect(normalizeSessionCwd(encodeURI(spaced))).toBe(spaced);
    expect(normalizeSessionCwd("/tmp/%2e%2e/etc")).toBe("/tmp/%2e%2e/etc");

    const list = normalizeSessionCwds([
      { sessionId: "1", cwd: `file://${encodeURI(spaced)}` },
    ]);
    expect(list[0]!.cwd).toBe(spaced);
  });

  it("quotes Windows arguments and rejects invalid NUL/newline injection", () => {
    expect(quoteWindowsArg("simple")).toBe("simple");
    expect(quoteWindowsArg('hello "world"')).toBe('"hello \\"world\\""');
    expect(
      windowsCommandLine("C:\\bin\\agy.exe", ["acp", "--flag", "a b"]),
    ).toBe('C:\\bin\\agy.exe acp --flag "a b"');
    expect(
      windowsCommandLine(
        "C:\\bin\\agy.cmd",
        ["acp", "%PATH%"],
        "C:\\Windows\\System32\\cmd.exe",
      ),
    ).toContain("%%cd:~,%PATH%%cd:~,%");
    expect(() => windowsCommandLine("agy.exe", ["bad\0arg"])).toThrow();
  });
});

describe("Watch blocked-turn notice", () => {
  it("emits blockedTurn after blockedNotice when run_command stays quiet after assistant text", () => {
    const watch = new Watch({
      startup: 5_000,
      cancel: 5_000,
      stall: 60_000,
      blockedNotice: 1_000,
    });
    watch.startTurn("turn-1", 0);
    watch.observe(
      "out",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "session/prompt",
        params: { sessionId: "s1", prompt: [{ type: "text", text: "run it" }] },
      } as unknown as AcpStreamMessage,
      10,
    );
    watch.observe(
      "in",
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-1",
            name: "run_command",
            kind: "execute",
            status: "in_progress",
            rawInput: { CommandLine: "read -p name" },
          },
        },
      } as unknown as AcpStreamMessage,
      20,
    );
    // Assistant text arrives after tool started (e.g. explaining the waiting command)
    watch.observe(
      "in",
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: "Waiting on command..." },
          },
        },
      } as unknown as AcpStreamMessage,
      30,
    );

    expect(watch.check(500).blockedTurn).toBeUndefined();
    expect(watch.check(1_100).blockedTurn).toBe("turn-1");
    // Reported once until deferred
    expect(watch.check(1_200).blockedTurn).toBeUndefined();
    watch.deferBlockedNotice("turn-1");
    expect(watch.check(1_300).blockedTurn).toBe("turn-1");
  });
});

describe("Multi-account clone providers and usage isolation", () => {
  it("discovers antigravity-<name> clones from config.json and isolates catalog keys and usage", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    dirs.push(paseoHome);
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({
        agents: {
          providers: {
            antigravity: { label: "Personal AGY" },
            "antigravity-work": { label: "Work AGY" },
            "antigravity-disabled": { label: "Off", enabled: false },
            "antigravity-extended": { extends: "antigravity" },
            "other-provider": { label: "Other" },
          },
        },
      }),
    );

    const found = configuredProviders(paseoHome);
    expect([...found.entries()]).toEqual([
      ["antigravity", "Personal AGY"],
      ["antigravity-work", "Work AGY"],
    ]);

    expect(isOwnedProviderId("antigravity")).toBe(true);
    expect(isOwnedProviderId("antigravity-work")).toBe(true);
    expect(isOwnedProviderId("antigravity-2nd-team")).toBe(true);
    expect(isOwnedProviderId("antigravity-Work")).toBe(false);
    expect(isOwnedProviderId("codex")).toBe(false);

    // Catalog cache keys are isolated per provider ID
    const mainProvider = createAntigravityProvider(undefined, {
      id: "antigravity",
    });
    const workProvider = createAntigravityProvider(undefined, {
      id: "antigravity-work",
      label: "Work AGY",
    });
    const launch = { command: "agy", args: [], env: { HOME: paseoHome } };
    expect(
      await mainProvider.getCatalogCacheKey!({ scope: "global", launch }),
    ).not.toBe(
      await workProvider.getCatalogCacheKey!({ scope: "global", launch }),
    );

    // Usage discovery skips clone providers on global scope, matches on session scope,
    // and refuses custom --app-data-dir without touching default account.
    const workUsage = new AntigravityUsage();
    try {
      const reg = workUsage.registration({
        id: "antigravity-work",
        label: "Work AGY",
      });
      expect(await reg.discover({ kind: "global" })).toEqual([]);
      expect(
        await reg.discover({
          kind: "session",
          provider: "antigravity",
          env: { HOME: paseoHome },
        }),
      ).toEqual([]);

      const customAppDir = path.join(paseoHome, "work-agy");
      await mkdir(customAppDir, { recursive: true });
      const accounts = await reg.discover({
        kind: "session",
        provider: "antigravity-work",
        env: { HOME: paseoHome, ANTIGRAVITY_HOME: customAppDir },
      });
      expect(accounts).toHaveLength(1);
      expect(accounts[0]!.input).toEqual({
        home: paseoHome,
        antigravityHome: customAppDir,
      });

      workUsage.remember({
        command: "agy",
        args: ["--app-data-dir", "/tmp/other"],
        env: { HOME: paseoHome },
      });
      expect(await reg.fetch({ home: paseoHome })).toMatchObject({
        status: "error",
        error: expect.stringContaining("custom ACP data directories"),
      });
    } finally {
      await workUsage.close();
    }
  });

  it("supports clone provider IDs in auto-compact and title-sync", async () => {
    const sent: string[] = [];
    const compactor = createAutoCompactor({
      settingsStore: {
        get: () => ({
          enabled: true,
          thresholdTokens: 100_000,
          cooldownMs: 60_000,
          endOfTurnPrompt: "",
        }),
        ready: async () => ({
          enabled: true,
          thresholdTokens: 100_000,
          cooldownMs: 60_000,
          endOfTurnPrompt: "",
        }),
      },
    });
    const fakeAgentHandle = {
      refresh: async () => ({
        agent: {
          id: "agent-work",
          title: "",
          status: "idle",
          workspaceId: null,
          runtimeInfo: { sessionId: "native-work-1" },
          lastUsage: { contextWindowUsedTokens: 150_000 },
        },
      }),
      timeline: {
        refetch: async () => ({ entries: [], hasNewer: false }),
      },
      send: async (text: string) => {
        sent.push(text);
      },
    };
    const fakePaseo = {
      agents: { ref: () => fakeAgentHandle },
      workspaces: {
        ref: () => ({ refresh: async () => null, setTitle: async () => {} }),
      },
    };

    await compactor.onTurnAfter(
      {
        agent: {
          id: "agent-work",
          provider: "antigravity-work",
          parentAgentId: null,
        } as never,
        turnId: "t1",
        outcome: { kind: "completed" },
      } as never,
      { paseo: fakePaseo } as never,
    );
    expect(sent).toEqual(["/compact"]);

    const renamed: Array<[string, string]> = [];
    const syncer = createTitleSyncer({
      readTitle: (sid) => (sid === "native-work-1" ? "Work Summary" : null),
      rename: async (agentId, title) => {
        renamed.push([agentId, title]);
        return true;
      },
      retryDelaysMs: [0],
    });
    const ok = await syncer.sync(
      {
        id: "agent-work",
        provider: "antigravity-work",
        parentAgentId: null,
      },
      fakePaseo as never,
    );
    expect(ok).toBe(true);
    expect(renamed).toEqual([["agent-work", "Work Summary"]]);
  });
});

describe("Swarm board state and live subscription", () => {
  it("reads swarm.json, members.json, plan.json, board.jsonl, and watches enabled -> active transitions", async () => {
    const appDataDir = await mkdtemp(path.join(os.tmpdir(), "agy-swarm-"));
    dirs.push(appDataDir);
    const nativeSessionId = "11111111-2222-3333-4444-555555555555";
    const swarmDir = path.join(
      appDataDir,
      "brain",
      nativeSessionId,
      ".system_generated",
      "swarm",
    );
    await mkdir(swarmDir, { recursive: true });
    await writeFile(
      path.join(swarmDir, "swarm.json"),
      JSON.stringify({
        swarm_id: "sw-1",
        backend: "native",
        created_at: "2026-01-01T00:00:00.000Z",
      }),
    );
    await writeFile(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Refactor Auth",
        members: {
          coordinator: {
            conversation_id: nativeSessionId,
            role: "coordinator",
            phase: "waiting",
          },
          "worker-1": {
            conversation_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            role: "worker",
            model: "gemini-3.1-pro",
            phase: "working",
            last_read_seq: 1,
          },
        },
      }),
    );
    await writeFile(
      path.join(swarmDir, "plan.json"),
      JSON.stringify({
        goal: { title: "Ship OAuth2", line: "Replace legacy cookie tokens" },
        tasks: { "worker-1": "Implement token refresh" },
        threads: [
          {
            id: "t1",
            title: "Backend",
            goal: "Refresh flow",
            tasks: ["worker-1"],
          },
        ],
      }),
    );
    await writeFile(
      path.join(swarmDir, "board.jsonl"),
      JSON.stringify({
        seq: 1,
        agent: "coordinator",
        text: "@worker-1 start token refresh",
        time: "2026-01-01T00:01:00.000Z",
      }) + "\n",
    );

    const snapshot = await readSwarmBoardState(appDataDir, nativeSessionId);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.title).toBe("Refactor Auth");
    expect(snapshot!.members).toHaveLength(2);
    expect(snapshot!.members.find((m) => m.name === "worker-1")).toMatchObject({
      phase: "working",
      task: "Implement token refresh",
    });
    expect(snapshot!.board).toHaveLength(1);

    // decodeNativeSessionId supports both sessionId and conversationId persistence keys
    expect(
      decodeNativeSessionId({
        persistence: {
          metadata: {
            pluginProviderPersistence: {
              version: 1,
              data: { conversationId: nativeSessionId },
            },
          },
        },
      }),
    ).toBe(nativeSessionId);

    // createSwarmWatchHandler streams disabled -> active
    const registry = new SessionRegistry();
    registry.setDefaultAppDataDir("antigravity", appDataDir);
    registry.register("paseo-sess-1", {
      cwd: appDataDir,
      providerId: "antigravity",
      nativeSessionId,
      appDataDir,
    });

    let enabled = false;
    const listeners = new Set<() => void>();
    const handler = createSwarmWatchHandler({
      registry,
      isEnabled: () => enabled,
      onEnabledChange: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      pollIntervalMs: 20,
    });

    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const activeReached = Promise.withResolvers<void>();
    const disabledReached = Promise.withResolvers<void>();

    const run = handler(
      { agentId: "agent-1" },
      {
        signal: controller.signal,
        paseo: {
          agents: {
            ref: () => ({
              refresh: async () => ({
                agent: {
                  id: "agent-1",
                  provider: "antigravity",
                  runtimeInfo: { sessionId: "paseo-sess-1" },
                },
              }),
            }),
          },
        } as never,
        push(event) {
          events.push(event);
          if (event.status === "disabled") disabledReached.resolve();
          if (event.status === "active") activeReached.resolve();
        },
      },
    );

    await disabledReached.promise;
    enabled = true;
    for (const fn of listeners) fn();
    await activeReached.promise;
    controller.abort();
    await run;

    expect(events[0]).toEqual({ status: "disabled" });
    expect(events.at(-1)).toMatchObject({
      status: "active",
      snapshot: {
        title: "Refactor Auth",
        totalBoardCount: 1,
      },
    });
  });
});
