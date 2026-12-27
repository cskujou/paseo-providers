import { isBoardTool, type BoardTool } from "./board-tools.js";

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function texts(update: Record<string, unknown>): string[] {
  const output = update.rawOutput,
    fields = record(output);
  const result = [output, fields.output, fields.text, fields.content].filter(
    (v): v is string => typeof v === "string",
  );
  if (Array.isArray(update.content))
    for (const entry of update.content) {
      const block = record(entry),
        content = record(block.content);
      if (
        block.type === "content" &&
        content.type === "text" &&
        typeof content.text === "string"
      )
        result.push(content.text);
    }
  return result;
}

interface Guard {
  scope: "turn" | "transport";
  turnId?: string;
  releasable?: boolean;
}

/**
 * Tracks observed live background tasks without retaining payload strings.
 * Distinguishes turn-scoped async tasks from transport-scoped persistent daemons/crons,
 * and ignores Swarm board read/post prose so quoted text never locks out recovery.
 */
export class BackgroundTasks {
  private pending = new Map<string, Guard>();
  private boardTools = new Map<string, BoardTool>();
  private released = new Set<string>();

  get size() {
    return this.pending.size;
  }

  has(id: string) {
    return this.pending.has(id);
  }

  isPersistent(id: string) {
    return this.pending.get(id)?.scope === "transport";
  }

  counts(): { total: number; turn: number; transport: number } {
    let turn = 0,
      transport = 0;
    for (const guard of this.pending.values()) {
      if (guard.scope === "turn") turn++;
      else transport++;
    }
    return { total: this.pending.size, turn, transport };
  }

  endTurn(turnId: string) {
    for (const guard of this.pending.values())
      if (guard.scope === "turn" && guard.turnId === turnId)
        guard.releasable = true;
  }

  startTurn(turnId: string) {
    for (const [id, guard] of this.pending) {
      if (
        guard.scope === "turn" &&
        guard.releasable &&
        guard.turnId !== turnId
      ) {
        this.pending.delete(id);
        this.released.add(id);
      }
    }
  }

  observe(
    id: string,
    name: string | undefined,
    update: Record<string, unknown>,
    terminal: boolean,
    turnId?: string,
    toolKind?: string,
  ) {
    if (this.released.has(id)) return;
    if (update.mcp) name = "mcp";
    name ??=
      this.boardTools.get(id) ??
      (isBoardTool(update.title) ? update.title : undefined);
    if (isBoardTool(name)) this.boardTools.set(id, name);
    if (name === "read_board" || name === "post_message") return;
    const input = record(update.rawInput),
      old = this.pending.get(id);
    const kind =
      toolKind ?? (typeof update.kind === "string" ? update.kind : undefined);
    const canEmitBackgroundText =
      name === "run_command" ||
      kind === "execute" ||
      (!name && (!kind || kind === "other"));
    const backgroundText =
      canEmitBackgroundText &&
      texts(update).some((text) =>
        /Tool is running as a background task|\btask\s+id\s*:/i.test(text),
      );
    const persistent =
      input.IsDaemon === true ||
      (name === "schedule" &&
        typeof input.CronExpression === "string" &&
        input.CronExpression.trim().length > 0);
    const isAsyncLaunch =
      name === "invoke_subagent" ||
      name === "schedule" ||
      name === "swarm_wait" ||
      (name === "swarm" && input.action === "add");
    const rawOutput = record(update.rawOutput);
    const hasExit =
      typeof rawOutput.exit_code === "number" &&
      Number.isFinite(rawOutput.exit_code);
    if (
      terminal &&
      hasExit &&
      !backgroundText &&
      old &&
      (old.scope === "transport" ||
        name === "run_command" ||
        kind === "execute")
    ) {
      this.pending.delete(id);
      this.released.add(id);
      return;
    }
    if (persistent || backgroundText || isAsyncLaunch) {
      const scope =
        persistent || old?.scope === "transport" ? "transport" : "turn";
      this.pending.set(id, {
        scope,
        turnId: old?.turnId ?? turnId,
        releasable: old?.releasable,
      });
    }
  }
}
