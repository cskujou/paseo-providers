import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ProviderEvent,
  ProviderLaunch,
} from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { AcpFormElicitation } from "../providers/antigravity-provider/server/internal/elicitation.js";
import { createAntigravityProvider } from "../providers/antigravity-provider/server/provider.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function scriptLaunch(
  script: string,
  env: Record<string, string> = {},
): ProviderLaunch {
  return {
    command: process.execPath,
    args: ["--input-type=module", "-e", script],
    env,
  };
}

describe("AcpFormElicitation", () => {
  it("parses single-select with _other pairing and maps both standard and custom answers", () => {
    const elicitation = AcpFormElicitation.parse({
      mode: "form",
      message: "Choose a deployment target",
      requestedSchema: {
        type: "object",
        required: ["target"],
        properties: {
          target: {
            type: "string",
            title: "Target",
            description: "Where should we deploy?",
            oneOf: [
              { const: "staging", title: "Staging", description: "Pre-prod" },
              { const: "prod", title: "Production" },
              { const: "other", title: "Other" },
            ],
            default: "staging",
          },
          target_other: {
            type: "string",
            description: "Enter a custom target",
          },
        },
      },
    });

    expect(elicitation).not.toBeNull();
    const questions = (
      elicitation!.request.input as {
        questions: Array<Record<string, unknown>>;
      }
    ).questions;
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({
      id: "target",
      header: "Target",
      question: "Where should we deploy?",
      multiSelect: false,
      allowOther: true,
      isOther: true,
      allowEmpty: true,
      placeholder: "Enter a custom target",
    });

    // Standard choice
    expect(
      elicitation!.respond({
        behavior: "allow",
        updatedInput: { answers: { Target: "Production" } },
      }),
    ).toEqual({
      action: "accept",
      content: { target: "prod" },
    });

    // Custom _other choice
    expect(
      elicitation!.respond({
        behavior: "allow",
        updatedInput: { answers: { Target: "canary-eu" } },
      }),
    ).toEqual({
      action: "accept",
      content: { target: "other", target_other: "canary-eu" },
    });

    // Empty falls back to default
    expect(
      elicitation!.respond({
        behavior: "allow",
        updatedInput: { answers: { Target: "" } },
      }),
    ).toEqual({
      action: "accept",
      content: { target: "staging" },
    });

    // Deny declines
    expect(elicitation!.respond({ behavior: "deny" })).toEqual({
      action: "decline",
    });
  });

  it("parses multi-select, boolean, and text fields accurately", () => {
    const elicitation = AcpFormElicitation.parse({
      mode: "form",
      requestedSchema: {
        type: "object",
        required: ["checks", "confirm"],
        properties: {
          checks: {
            type: "array",
            title: "Checks",
            minItems: 1,
            items: {
              anyOf: [
                { const: "lint", title: "Lint" },
                { const: "test", title: "Tests" },
                { const: "other", title: "Other" },
              ],
            },
          },
          checks_other: { type: "string" },
          confirm: { type: "boolean", title: "Proceed", default: true },
          notes: { type: "string", title: "Notes" },
        },
      },
    });

    expect(elicitation).not.toBeNull();
    expect(
      elicitation!.respond({
        behavior: "allow",
        updatedInput: {
          answers: {
            Checks: "Lint, Tests, custom-check",
            Proceed: "No",
            Notes: "Ship after green CI",
          },
        },
      }),
    ).toEqual({
      action: "accept",
      content: {
        checks: ["lint", "test", "other"],
        checks_other: "custom-check",
        confirm: false,
        notes: "Ship after green CI",
      },
    });
  });

  it("returns null for unsupported elicitation modes or schemas", () => {
    expect(
      AcpFormElicitation.parse({
        mode: "url",
        url: "https://example.com",
      }),
    ).toBeNull();
    expect(
      AcpFormElicitation.parse({
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: {
            count: { type: "number" },
          },
        },
      }),
    ).toBeNull();
  });
});

describe("Native ACP elicitation over Session", () => {
  it("never auto-approves in full-access mode, deduplicates ask_question, and sends accept/cancel responses", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "agy-elicit-"));
    dirs.push(cwd);

    const mockAcp = String.raw`
      import { createInterface } from 'node:readline';
      const pending = new Map();
      const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
      let promptId = null;
      createInterface({ input: process.stdin }).on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          return;
        }
        if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'elicit-session-1',
              models: { currentModelId: 'gemini-4-carbon', availableModels: [{ modelId: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] },
              modes: {
                currentModeId: 'default',
                availableModes: [
                  { id: 'auto', name: 'Auto' },
                  { id: 'default', name: 'Default' },
                ],
              },
            },
          });
          return;
        }
        if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
          return;
        }
        if (msg.method === 'session/prompt') {
          promptId = msg.id;
          const text = msg.params.prompt[0]?.text ?? '';
          if (text === 'ask-with-elicitation') {
            // Emit native elicitation FIRST for tc-ask-1, followed by ask_question tool_call with same toolCallId.
            send({
              jsonrpc: '2.0',
              id: 'elicit-1',
              method: 'session/elicitation',
              params: {
                sessionId: 'elicit-session-1',
                toolCallId: 'tc-ask-1',
                mode: 'form',
                message: 'Pick database',
                requestedSchema: {
                  type: 'object',
                  required: ['db'],
                  properties: {
                    db: {
                      type: 'string',
                      title: 'Database',
                      oneOf: [
                        { const: 'pg', title: 'PostgreSQL' },
                        { const: 'other', title: 'Other' },
                      ],
                    },
                    db_other: { type: 'string' },
                  },
                },
              },
            });
            pending.set('elicit-1', (result) => {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'elicit-session-1',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    messageId: 'm1',
                    content: { type: 'text', text: 'RESULT:' + JSON.stringify(result) },
                  },
                },
              });
              send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
            });
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'elicit-session-1',
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'tc-ask-1',
                  name: 'ask_question',
                  title: 'ask_question',
                  status: 'in_progress',
                  rawInput: { questions: [{ question: 'Pick database', options: ['PostgreSQL'], is_multi_select: false }] },
                },
              },
            });
            return;
          }
          if (text === 'elicit-cancel') {
            send({
              jsonrpc: '2.0',
              id: 'elicit-2',
              method: 'session/elicitation',
              params: {
                sessionId: 'elicit-session-1',
                mode: 'form',
                requestedSchema: {
                  type: 'object',
                  required: ['ok'],
                  properties: { ok: { type: 'boolean', title: 'Confirm' } },
                },
              },
            });
            pending.set('elicit-2', (result) => {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'elicit-session-1',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    messageId: 'm2',
                    content: { type: 'text', text: 'CANCELLED:' + JSON.stringify(result) },
                  },
                },
              });
              send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
            });
            return;
          }
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        if (!msg.method && msg.id && pending.has(msg.id)) {
          const resolve = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg.result);
        }
      });
    `;

    const provider = createAntigravityProvider();
    const connection = await provider.connect({
      versions: [1],
      capabilities: [
        "prompt.message",
        "session.can_stop_runtime",
        "session.configure",
        "session.persistence",
        "permission",
      ],
      launch: scriptLaunch(mockAcp, { HOME: cwd }),
    });

    const events: ProviderEvent[] = [];
    const waiters: Array<(event: ProviderEvent) => void> = [];
    const unsubscribe = connection.onEvent((event) => {
      events.push(event);
      for (const fn of waiters.slice()) fn(event);
    });
    const waitFor = <T extends ProviderEvent>(
      predicate: (event: ProviderEvent) => event is T,
    ) =>
      new Promise<T>((resolve) => {
        const existing = events.find(predicate);
        if (existing) return resolve(existing);
        const listener = (event: ProviderEvent) => {
          if (predicate(event)) {
            waiters.splice(waiters.indexOf(listener), 1);
            resolve(event);
          }
        };
        waiters.push(listener);
      });

    try {
      await connection.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "s1",
        history: "skip",
        config: {
          cwd,
          env: {},
          mode: "full-access",
          model: "gemini-4-carbon",
          mcpServers: {},
          settings: {},
          persist: true,
        },
      });
      await waitFor(
        (e): e is Extract<ProviderEvent, { type: "session.ready" }> =>
          e.type === "session.ready" && e.requestId === "open-1",
      );

      // Start prompt in full-access mode: elicitation must still prompt the user!
      await connection.send({
        type: "session.prompt",
        sessionId: "s1",
        prompt: {
          clientMessageId: "c1",
          delivery: "auto",
          input: {
            type: "message",
            content: [{ type: "text", text: "ask-with-elicitation" }],
          },
        },
      });

      const permEvent = await waitFor(
        (e): e is Extract<ProviderEvent, { type: "session.permission" }> =>
          e.type === "session.permission",
      );
      expect(permEvent.request.id).toMatch(/^elicitation:tc-ask-1:/);
      expect(permEvent.request.kind).toBe("question");

      // While elicitation is pending, can_stop_runtime must be false.
      await connection.send({
        type: "session.can_stop_runtime",
        requestId: "stop-check-1",
        sessionId: "s1",
      });
      const canStop = await waitFor(
        (
          e,
        ): e is Extract<ProviderEvent, { type: "session.can_stop_runtime" }> =>
          e.type === "session.can_stop_runtime" &&
          e.requestId === "stop-check-1",
      );
      expect(canStop.canStop).toBe(false);

      // Answer with custom _other text
      await connection.send({
        type: "session.permission",
        sessionId: "s1",
        permissionId: permEvent.request.id,
        response: {
          behavior: "allow",
          updatedInput: { answers: { Database: "SQLite" } },
        },
      });

      await waitFor(
        (e): e is Extract<ProviderEvent, { type: "session.turn" }> =>
          e.type === "session.turn" && e.state === "completed",
      );

      // Verify ONLY one permission card was emitted (fallback ask_question was deduplicated!).
      const allPermissions = events.filter(
        (e) => e.type === "session.permission",
      );
      expect(allPermissions).toHaveLength(1);

      const assistantTexts = events
        .filter(
          (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
            e.type === "timeline.item" && e.item.type === "assistant_message",
        )
        .map((e) => (e.item.type === "assistant_message" ? e.item.text : ""));
      expect(assistantTexts.at(-1)).toBe(
        'RESULT:{"action":"accept","content":{"db":"other","db_other":"SQLite"}}',
      );

      // Now test interrupt() cancelling an active elicitation with { action: "cancel" }
      const beforeInterruptPerms = events.filter(
        (e) => e.type === "session.permission",
      ).length;
      await connection.send({
        type: "session.prompt",
        sessionId: "s1",
        prompt: {
          clientMessageId: "c2",
          delivery: "auto",
          input: {
            type: "message",
            content: [{ type: "text", text: "elicit-cancel" }],
          },
        },
      });
      const secondPerm = await waitFor(
        (e): e is Extract<ProviderEvent, { type: "session.permission" }> =>
          e.type === "session.permission" &&
          e.request.id !== permEvent.request.id,
      );
      expect(events.filter((e) => e.type === "session.permission").length).toBe(
        beforeInterruptPerms + 1,
      );
      await connection.send({
        type: "session.interrupt",
        requestId: "int-1",
        sessionId: "s1",
      });
      await waitFor(
        (
          e,
        ): e is Extract<
          ProviderEvent,
          { type: "session.permission_resolved" }
        > =>
          e.type === "session.permission_resolved" &&
          e.permissionId === secondPerm.request.id,
      );
      await waitFor(
        (e): e is Extract<ProviderEvent, { type: "session.turn" }> =>
          e.type === "session.turn" && e.state === "canceled",
      );
    } finally {
      unsubscribe();
      await connection.close();
    }
  });
});
