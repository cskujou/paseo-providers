import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";

const labels = {
  swarm: "Swarm",
  post_message: "Post message",
  read_board: "Read board",
  swarm_wait: "Wait for board",
};
export type BoardTool = keyof typeof labels;
export const BOARD_TOOLS = Object.keys(labels);
export const BOARD_FAILURE = "Board operation failed.";

export function isBoardTool(name: unknown): name is BoardTool {
  return typeof name === "string" && Object.hasOwn(labels, name);
}

const actions = new Set(["add", "status", "models", "title", "kill", "model"]);
const identifier = (value: unknown): string | undefined =>
  typeof value === "string" && /^[\p{L}\p{N}_.-]{1,64}$/u.test(value)
    ? value
    : undefined;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function boardInput(name: BoardTool, input: unknown) {
  const args = record(input);
  const result: Record<string, string | number | boolean> = {};
  if (name === "swarm") {
    if (typeof args.action === "string" && actions.has(args.action))
      result.action = args.action;
    const worker = identifier(args.name);
    if (worker) result.name = worker;
  } else {
    const channel = identifier(args.channel);
    if (channel) result.channel = channel;
    if (name !== "post_message") {
      const since =
        typeof args.since === "string" && /^\d{1,16}$/.test(args.since)
          ? Number(args.since)
          : args.since;
      if (count(since)) result.since = since;
      if (name === "swarm_wait" && typeof args.mentions_only === "boolean")
        result.mentions_only = args.mentions_only;
    }
  }
  return result;
}

export function boardOutput(name: BoardTool, output: unknown) {
  if (name === "post_message") return null;
  const fields = record(output);
  const entries =
    name === "swarm"
      ? fields.members
      : Array.isArray(output)
        ? output
        : fields.messages;
  return Array.isArray(entries) ? { count: entries.length } : null;
}

export function boardDetail(
  name: BoardTool,
  input: unknown,
  output?: unknown,
  failed = false,
): ProviderToolCallDetail {
  let label = labels[name];
  const args = boardInput(name, input);
  const lines: string[] = [];
  if (args.action) lines.push(`Action: ${args.action}`);
  if (args.name) lines.push(`Name: ${args.name}`);
  if (args.action || args.name)
    label += ": " + [args.action, args.name].filter(Boolean).join(" ");
  if (args.channel) lines.push(`Channel: ${args.channel}`);
  if (args.since !== undefined) lines.push(`Since: ${args.since}`);
  if (args.mentions_only !== undefined)
    lines.push(`Mentions only: ${args.mentions_only}`);
  const total = boardOutput(name, output)?.count ?? record(output).count;
  if (name !== "post_message" && count(total))
    lines.push(`${name === "swarm" ? "Members" : "Messages"}: ${total}`);
  if (failed) lines.push(BOARD_FAILURE);
  return {
    type: "plain_text",
    icon: "bot",
    label,
    ...(lines.length ? { text: lines.join("\n") } : {}),
  };
}
