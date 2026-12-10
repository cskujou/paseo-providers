import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAutoCompactor } from "../providers/antigravity-provider/server/internal/auto-compact.js";
import {
  createAutoCompactSettingsStore,
  createRecoverySettingsStore,
  createTitleSyncSettingsStore,
  createUsageSettingsStore,
} from "../providers/antigravity-provider/server/internal/settings-store.js";
import { acpToolToTimelineItem } from "../providers/antigravity-provider/server/internal/timeline.js";
import {
  createTitleSyncer,
  provisionalTitle,
  readAgyTitle,
} from "../providers/antigravity-provider/server/internal/title-sync.js";
import { Watch } from "../providers/antigravity-provider/server/internal/watch.js";
import { createAntigravityProvider } from "../providers/antigravity-provider/server/provider.js";
import { AntigravityUsage } from "../providers/antigravity-provider/server/usage.js";
import {
  autoCompactSettingsSchema,
  stallRecoverySettingsSchema,
  titleSyncSettingsSchema,
  usageQuotaSettingsSchema,
} from "../providers/antigravity-provider/shared/settings.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("P0-1: native CLI quota JSON collector & settings gating", () => {
  it("parses official -p /usage --output-format json groups and honors settings toggles", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "agy-usage-json-"));
    tempDirs.push(home);
    let enabled = true;
    let listener:
      | ((state: {
          status: "ready";
          revision: string;
          values: { enabled: boolean };
        }) => void)
      | undefined;
    const settingsStore = createUsageSettingsStore({
      read: async () => ({
        status: "ready",
        revision: "r1",
        values: usageQuotaSettingsSchema.parse({ enabled }),
      }),
      subscribe: (cb) => {
        listener = cb;
        return () => {};
      },
    });
    const scriptPath = path.join(home, "quota-json.mjs");
    writeFileSync(
      scriptPath,
      `
      process.stdout.write(JSON.stringify({
        conversation_id: "",
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.75, reset_time: "2026-12-09T20:00:00Z" },
                  { id: "gemini-wk", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9, reset_time: "2026-12-16T15:00:00Z" }
                ]
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  { id: "claude-disabled", name: "Weekly Limit Remaining", window: "weekly", disabled: true }
                ]
              }
            ]
          }
        }
      }));
    `,
    );
    const usage = new AntigravityUsage({ settingsStore });
    usage.remember({
      command: process.execPath,
      args: [scriptPath],
      env: { HOME: home },
    });
    try {
      const report = await usage.registration().fetch({ home });
      expect(report.status).toBe("available");
      if (report.status !== "available") throw new Error("Expected available");
      expect(
        report.windows.map((w) => [w.id, w.shortLabel, w.remainingPct]),
      ).toEqual([
        ["gemini-5h", "Gemini 5h", 75],
        ["gemini-wk", "Gemini wk", 90],
        ["claude-disabled", "Claude and GPT wk", null],
      ]);
      enabled = false;
      listener?.({
        status: "ready",
        revision: "r2",
        values: { enabled: false },
      });
      expect(await usage.registration().discover({ kind: "global" })).toEqual(
        [],
      );
      expect(await usage.registration().fetch({ home })).toMatchObject({
        status: "unavailable",
        problem: { kind: "no_quota" },
      });
    } finally {
      await usage.close();
      settingsStore.dispose();
    }
  });

  it("classifies GEMINI_API_KEY, eligibility errors, and rejects custom ACP data directory launches", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "agy-usage-errs-"));
    tempDirs.push(home);
    const apiKeyScript = path.join(home, "api-key.mjs");
    writeFileSync(
      apiKeyScript,
      `process.stdout.write(JSON.stringify({ status: "ERROR", error: "Quota unavailable when using GEMINI_API_KEY" }));`,
    );
    const locationScript = path.join(home, "location.mjs");
    writeFileSync(
      locationScript,
      `process.stdout.write(JSON.stringify({ status: "ERROR", response: "This feature is not currently available in your location." }));`,
    );
    const usage = new AntigravityUsage();
    try {
      usage.remember({
        command: process.execPath,
        args: [apiKeyScript],
        env: { HOME: home },
      });
      expect(await usage.registration().fetch({ home })).toMatchObject({
        status: "unavailable",
        problem: { kind: "no_quota" },
      });

      usage.remember({
        command: process.execPath,
        args: [locationScript],
        env: { HOME: home },
      });
      expect(await usage.registration().fetch({ home })).toMatchObject({
        status: "error",
        error: expect.stringContaining("eligibility check"),
      });

      usage.remember({
        command: process.execPath,
        args: ["--app-data-dir=/tmp/custom-agy", "acp"],
        env: { HOME: home },
      });
      expect(await usage.registration().fetch({ home })).toMatchObject({
        status: "error",
        error: expect.stringContaining("custom ACP data directories"),
      });
    } finally {
      await usage.close();
    }
  });
});

describe("P0-2: official 0.18.2 metadata, status checks, command kind and tool mapping", () => {
  it("maps MCP tools, strips toolSummary, and preserves exitCode & read offsets", () => {
    const mcp = acpToolToTimelineItem(
      {
        toolCallId: "c1",
        name: "mcp_paseo_create_agent",
        title: "mcp_paseo_create_agent",
        status: "completed",
        rawInput: { title: "Worker", toolSummary: "Spawn" },
        rawOutput: { id: "a1" },
        locations: [],
      },
      ["paseo"],
    );
    expect(mcp.name).toBe("paseo.create_agent");
    expect(mcp.detail).toEqual({
      type: "unknown",
      input: { title: "Worker" },
      output: { id: "a1" },
    });

    const shell = acpToolToTimelineItem({
      toolCallId: "c2",
      name: "run_command",
      title: "Run",
      kind: "execute",
      status: "completed",
      rawInput: { CommandLine: "npm test" },
      rawOutput: { output: "passed", exit_code: 0 },
      locations: [],
    });
    expect(shell.detail).toEqual({
      type: "shell",
      command: "npm test",
      cwd: undefined,
      output: "passed",
      exitCode: 0,
    });

    const read = acpToolToTimelineItem({
      toolCallId: "c3",
      name: "read_file",
      title: "Read",
      kind: "read",
      status: "completed",
      rawInput: { Path: "/tmp/a.txt", StartLine: 10, EndLine: 25 },
      rawOutput: "line10",
      locations: [],
    });
    expect(read.detail).toEqual({
      type: "read",
      filePath: "/tmp/a.txt",
      content: "line10",
      offset: 10,
      limit: 16,
    });
  });

  it("enforces MIN_AGY_VERSION 1.5.1, reports SSH sign-in diagnostics, exposes docsUrl/installation, and classifies command kind", async () => {
    const provider = createAntigravityProvider() as ReturnType<
      typeof createAntigravityProvider
    > & {
      docsUrl?: string;
      installation?: { installUrl?: string };
    };
    expect(provider.docsUrl).toContain("antigravity");
    expect(provider.installation?.installUrl).toContain("antigravity");

    const verDir = mkdtempSync(path.join(os.tmpdir(), "agy-ver-"));
    tempDirs.push(verDir);
    const oldVerScript = path.join(verDir, "old.mjs");
    writeFileSync(oldVerScript, `console.log("1.5.0");`);
    const okVerScript = path.join(verDir, "ok.mjs");
    writeFileSync(okVerScript, `console.log("1.5.27");`);

    const tooOld = await provider.status!({
      launch: {
        command: process.execPath,
        args: [oldVerScript],
        env: { SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 22" },
      },
    });
    expect(tooOld.available).toBe(false);
    expect(tooOld.diagnostic).toContain("older than 1.5.1");
    expect(tooOld.diagnostic).toContain("SSH session: yes (SSH_CONNECTION)");

    const okStatus = await provider.status!({
      launch: {
        command: process.execPath,
        args: [okVerScript],
        env: {},
      },
    });
    expect(okStatus).toEqual({
      available: true,
      diagnostic: "SSH session: no\nSign-in: can differ from agy over SSH",
    });

    const home = mkdtempSync(path.join(os.tmpdir(), "agy-cmd-kind-"));
    tempDirs.push(home);
    const acpScript = `
      import { createInterface } from "node:readline";
      const configOptions = [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-carbon", options: [{ value: "gemini-4-carbon", name: "Gemini" }] },
        { id: "reasoning", name: "Thinking", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "medium", name: "medium" }] },
        { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "auto", name: "auto" }, { value: "default", name: "default" }] },
      ];
      createInterface({ input: process.stdin }).on("line", (line) => {
        const f = JSON.parse(line);
        if (f.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1 } }) + "\\n");
        } else if (f.method === "session/new") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { sessionId: "c1", configOptions } }) + "\\n");
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "c1",
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [
                  { name: "compact", description: "Compact conversation" },
                  { name: "my-custom-skill", description: "Custom skill" }
                ]
              }
            }
          }) + "\\n");
        } else if (f.method === "session/set_config_option") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { configOptions } }) + "\\n");
        }
      });
    `;
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["session.persistence"],
      launch: {
        command: process.execPath,
        args: ["--input-type=module", "-e", acpScript],
        env: { HOME: home },
      },
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));
    try {
      await conn.send({
        type: "session.open",
        requestId: "o1",
        sessionId: "s-cmd",
        history: "skip",
        config: {
          cwd: home,
          env: { HOME: home },
          persist: false,
          settings: {},
          mcpServers: {},
        },
      });
      await vi.waitFor(() => {
        expect(
          events.some(
            (e) => e.type === "session.commands" && e.commands.length === 2,
          ),
        ).toBe(true);
      });
      const cmdEvent = events.find(
        (e): e is Extract<ProviderEvent, { type: "session.commands" }> =>
          e.type === "session.commands",
      );
      expect(cmdEvent?.commands).toEqual([
        {
          name: "compact",
          description: "Compact conversation",
          argumentHint: undefined,
          kind: "command",
        },
        {
          name: "my-custom-skill",
          description: "Custom skill",
          argumentHint: undefined,
          kind: "skill",
        },
      ]);
    } finally {
      await conn.close();
    }
  });
});

describe("P0-3 & P1-1: sleep rebase, Watch stop check & live SSE stall auto-recovery", () => {
  it("rebases quiet and cancel clocks after wall-clock sleep jumps without false stall or timeout", () => {
    const watch = new Watch({ startup: 1000, cancel: 500, stall: 800 }, () => ({
      enabled: true,
      stallMs: 800,
    }));
    watch.startTurn("t1", 1000);
    watch.observe(
      "out",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "session/prompt",
        params: { sessionId: "n1", prompt: [{ type: "text", text: "go" }] },
      },
      1000,
    );
    watch.resume(20_000, 1000);
    expect(watch.check(20_100)).toEqual({});
    expect(watch.check(20_850)).toEqual({ stall: "t1" });
    watch.dispose();
  });

  it("auto-cancels silent streams past threshold and continues with deduplicated prompt", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "agy-stall-rec-"));
    tempDirs.push(home);
    const settingsStore = createRecoverySettingsStore({
      read: async () => ({
        status: "ready",
        revision: "r1",
        values: stallRecoverySettingsSchema.parse({
          enabled: true,
          stallTimeoutSeconds: 10,
          maxContinuations: 2,
        }),
      }),
      subscribe: () => () => {},
    });
    const acpScript = `
      import { createInterface } from "node:readline";
      let promptId = null;
      const configOptions = [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-carbon", options: [{ value: "gemini-4-carbon", name: "Gemini" }] },
        { id: "reasoning", name: "Thinking", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "medium", name: "medium" }] },
        { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "auto", name: "auto" }, { value: "default", name: "default" }] },
      ];
      createInterface({ input: process.stdin }).on("line", (line) => {
        const f = JSON.parse(line);
        if (f.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: 1 } }) + "\\n");
        } else if (f.method === "session/new" || f.method === "session/load" || f.method === "session/resume") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { sessionId: "conv-stall", configOptions } }) + "\\n");
        } else if (f.method === "session/set_config_option") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { configOptions } }) + "\\n");
        } else if (f.method === "session/close") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: {} }) + "\\n");
        } else if (f.method === "session/prompt") {
          promptId = f.id;
          const text = JSON.stringify(f.params.prompt);
          if (text.includes("[System Auto-Recovery]")) {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: "conv-stall", update: { sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Recovered OK" } } }
            }) + "\\n");
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { stopReason: "end_turn" } }) + "\\n");
          }
        } else if (f.method === "session/cancel" && promptId !== null) {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } }) + "\\n");
          promptId = null;
        }
      });
    `;

    const provider = createAntigravityProvider(undefined, {
      settingsStore,
      limits: { startup: 5000, cancel: 2000, stall: 60 },
      recovery: { backoffBaseMs: 20 },
      stallMsFromSeconds: () => 60,
    });
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
      launch: {
        command: process.execPath,
        args: ["--input-type=module", "-e", acpScript],
        env: { HOME: home },
      },
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));
    try {
      await conn.send({
        type: "session.open",
        requestId: "open-r",
        sessionId: "s-rec",
        history: "skip",
        config: {
          cwd: home,
          env: { HOME: home },
          persist: false,
          settings: {},
          mcpServers: {},
        },
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === "session.ready")).toBe(true);
      });
      await conn.send({
        type: "session.prompt",
        sessionId: "s-rec",
        prompt: {
          clientMessageId: "user-msg-1",
          delivery: "auto",
          input: {
            type: "message",
            content: [{ type: "text", text: "Do long task" }],
          },
        },
      });
      await vi.waitFor(
        () => {
          expect(
            events.some(
              (e) =>
                e.type === "timeline.item" &&
                e.item.type === "assistant_message" &&
                e.item.text.includes("Recovered OK"),
            ),
          ).toBe(true);
          expect(
            events.some(
              (e) => e.type === "session.turn" && e.state === "completed",
            ),
          ).toBe(true);
        },
        { timeout: 5000 },
      );
      expect(
        events.some(
          (e) =>
            e.type === "session.notice" &&
            e.notice.id === "antigravity-recovery-continuing",
        ),
      ).toBe(true);
    } finally {
      await conn.close();
      settingsStore.dispose();
    }
  });
});

describe("P1-3: title sync & proactive auto-compact", () => {
  it("reads SQLite summaries and replaces only provisional titles when enabled", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "agy-title-sync-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL)",
    );
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)",
    ).run("agy-uuid-1", "  Antigravity\n  Title Sync  ");
    db.close();
    expect(readAgyTitle("agy-uuid-1", dbPath)).toBe("Antigravity Title Sync");

    const prompt =
      "A long initial prompt that Paseo truncates to 60 characters at most";
    const prov = provisionalTitle(prompt)!;
    let currentTitle: string | null = prov;
    let renamed: string | null = null;
    let wsTitle: string | null = prov;
    const settingsStore = createTitleSyncSettingsStore({
      read: async () => ({
        status: "ready",
        revision: "r1",
        values: titleSyncSettingsSchema.parse({ enabled: true }),
      }),
      subscribe: () => () => {},
    });
    const fakeApi = {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: {
              title: currentTitle,
              workspaceId: "w1",
              runtimeInfo: {
                sessionId:
                  'plugin:{"version":1,"data":{"sessionId":"agy-uuid-1"}}',
              },
            },
          }),
          timeline: {
            refetch: async () => ({
              entries: [{ item: { type: "user_message", text: prompt } }],
              hasNewer: false,
              endCursor: null,
            }),
          },
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ name: wsTitle }),
          setTitle: async (t: string) => {
            wsTitle = t;
            return { title: t };
          },
        }),
      },
    } as unknown as PaseoApi;

    try {
      const syncer = createTitleSyncer({
        settingsStore,
        retryDelaysMs: [0],
        readTitle: (id) => readAgyTitle(id, dbPath),
        rename: async (_id, t) => {
          renamed = t;
          currentTitle = t;
          return true;
        },
      });
      expect(
        await syncer.sync(
          { id: "a1", provider: "antigravity", parentAgentId: null },
          fakeApi,
        ),
      ).toBe(true);
      expect(renamed).toBe("Antigravity Title Sync");
      expect(wsTitle).toBe("Antigravity Title Sync");

      // User-renamed title is preserved untouched.
      currentTitle = "User Custom Title";
      expect(
        await syncer.sync(
          { id: "a2", provider: "antigravity", parentAgentId: null },
          fakeApi,
        ),
      ).toBe(false);
    } finally {
      settingsStore.dispose();
    }
  });

  it("triggers end-of-turn /compact when threshold crossed, respecting /compact loop guard and cooldown", async () => {
    const sent: string[] = [];
    let currentTime = 1_000_000;
    let firstMessage = "Refactor this module";
    let currentTurnId = "t1";
    let usedTokens = 300_000;

    const settingsStore = createAutoCompactSettingsStore({
      read: async () => ({
        status: "ready",
        revision: "r1",
        values: autoCompactSettingsSchema.parse({
          enabled: true,
          thresholdTokens: 272_000,
          cooldownMs: 60_000,
          endOfTurnPrompt: "Keep key paths.",
        }),
      }),
      subscribe: () => () => {},
    });
    const compactor = createAutoCompactor({
      settingsStore,
      now: () => currentTime,
    });
    const context = {
      signal: new AbortController().signal,
      paseo: {
        agents: {
          ref: () => ({
            refresh: async () => ({
              agent: {
                status: "idle",
                runtimeInfo: {
                  sessionId:
                    'plugin:{"version":1,"data":{"sessionId":"conv-compact-1"}}',
                },
                lastUsage: { contextWindowUsedTokens: usedTokens },
              },
            }),
            timeline: {
              refetch: async () => ({
                entries: [
                  {
                    turnId: currentTurnId,
                    item: { type: "user_message", text: firstMessage },
                  },
                ],
              }),
            },
            send: async (text: string) => {
              sent.push(text);
            },
          }),
        },
      },
    } as unknown as PluginHookContext;

    try {
      await compactor.onTurnAfter(
        {
          agent: {
            id: "a1",
            workspaceId: "w1",
            parentAgentId: null,
            provider: "antigravity",
            cwd: "/tmp",
            title: null,
          },
          turnId: "t1",
          outcome: { kind: "completed" },
          timeline: [],
        },
        context,
      );
      expect(sent).toEqual(["/compact Keep key paths."]);

      // Within cooldown -> skipped.
      currentTime += 10_000;
      currentTurnId = "t2";
      await compactor.onTurnAfter(
        {
          agent: {
            id: "a1",
            workspaceId: "w1",
            parentAgentId: null,
            provider: "antigravity",
            cwd: "/tmp",
            title: null,
          },
          turnId: "t2",
          outcome: { kind: "completed" },
          timeline: [],
        },
        context,
      );
      expect(sent).toHaveLength(1);

      // Turn whose prompt was already /compact -> skipped even after cooldown.
      currentTime += 100_000;
      currentTurnId = "t3";
      firstMessage = "/compact";
      await compactor.onTurnAfter(
        {
          agent: {
            id: "a1",
            workspaceId: "w1",
            parentAgentId: null,
            provider: "antigravity",
            cwd: "/tmp",
            title: null,
          },
          turnId: "t3",
          outcome: { kind: "completed" },
          timeline: [],
        },
        context,
      );
      expect(sent).toHaveLength(1);
    } finally {
      compactor.dispose();
      settingsStore.dispose();
    }
  });
});
