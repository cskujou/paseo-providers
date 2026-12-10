const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Inspect known output shapes transiently; retain neither output nor task IDs. */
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
  kind: "command" | "async" | "unknown";
  turnId?: string;
  releasable?: boolean;
}

/** Live evidence only. A completed launcher is NOT a completed job. Ordinary
 * callback-based jobs protect their turn; daemons/cron protect the transport.
 */
export class BackgroundTasks {
  private pending = new Map<string, Guard>();
  // Retain identities, never payloads, to prevent late launcher echoes from
  // resurrecting a scope already released at a safe turn boundary/process exit.
  private released = new Set<string>();
  get size() {
    return this.pending.size;
  }
  has(id: string) {
    return this.pending.has(id);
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
      if (guard.scope !== "turn") continue;
      if (guard.releasable) this.release(id);
      // Autonomous live work without an SDK turn is protected through the next
      // turn, not mistaken for historical work or silently discarded.
      else guard.turnId ??= turnId;
    }
  }
  private release(id: string) {
    this.pending.delete(id);
    this.released.add(id);
  }
  observe(
    id: string,
    name: string | undefined,
    update: Record<string, unknown>,
    turnId?: string,
    toolKind?: string,
  ) {
    if (this.released.has(id)) return;
    const input = record(update.rawInput),
      old = this.pending.get(id);
    // Only shell/command tools (or unnamed non-file/search tools) can launch a
    // background task via output prose. File reads/edits/MCP outputs may quote
    // literal strings such as "Tool is running as a background task" or "task id:".
    const canEmitBackgroundText =
      name === "run_command" ||
      (name === undefined &&
        (toolKind === undefined ||
          toolKind === "execute" ||
          toolKind === "other"));
    const backgroundText =
      canEmitBackgroundText &&
      texts(update).some((text) =>
        /Tool is running as a background task|\btask\s+id\s*:/i.test(text),
      );
    const persistent =
      (canEmitBackgroundText && input.IsDaemon === true) ||
      (name === "schedule" &&
        typeof input.CronExpression === "string" &&
        input.CronExpression.trim().length > 0);
    const nextKind =
      old?.kind === "async"
        ? "async"
        : old?.kind === "command" || name === "run_command"
          ? "command"
          : name === "invoke_subagent" || name === "schedule"
            ? "async"
            : "unknown";
    // Name evidence may arrive in a frame without background text or exit data.
    if (old) old.kind = nextKind;
    const exit = record(update.rawOutput).exit_code;
    if (
      old &&
      (old.scope === "transport" || nextKind === "command") &&
      !backgroundText &&
      typeof exit === "number" &&
      Number.isFinite(exit) &&
      (update.status === "completed" || update.status === "failed")
    ) {
      this.release(id);
      return;
    }
    if (
      persistent ||
      backgroundText ||
      name === "invoke_subagent" ||
      name === "schedule"
    ) {
      // Partial updates never downgrade a persistent guard or change its owner.
      this.pending.set(id, {
        scope: persistent || old?.scope === "transport" ? "transport" : "turn",
        kind: nextKind,
        turnId: old?.turnId ?? turnId,
        releasable: old?.releasable,
      });
    }
  }
}
