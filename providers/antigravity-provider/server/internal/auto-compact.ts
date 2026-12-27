import type {
  PluginHookAgent,
  PluginHookContext,
  PluginLifecycleEvents,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { isOwnedProviderId } from "../../shared/provider-id.js";
import { buildCompactCommand } from "../../shared/settings.js";
import type { AutoCompactSettingsStore } from "./settings-store.js";
import { extractAgySessionId } from "./title-sync.js";

type TurnEndedEvent = PluginLifecycleEvents["agent.turn_ended"];
type TurnAfterHookServer = Pick<PluginServerContext, "on"> & {
  addHook?: (
    name: "agent.turn.after",
    handler: (
      payload: TurnEndedEvent,
      context: PluginHookContext,
    ) => Promise<void> | void,
  ) => () => void;
};

interface CooldownRecord {
  lastCompactSentAt?: number;
  lastCompactTurnId?: string | null;
}

function turnStartedWithCompact(
  entries: ReadonlyArray<{ item?: unknown }>,
): boolean {
  for (const entry of entries) {
    const item = entry.item as
      { type?: unknown; text?: unknown; content?: unknown } | undefined;
    if (!item || item.type !== "user_message") continue;
    const text =
      typeof item.text === "string"
        ? item.text
        : typeof item.content === "string"
          ? item.content
          : "";
    if (/^\s*\/compact(?:\s|$)/i.test(text)) {
      return true;
    }
  }
  return false;
}

export interface AutoCompactDeps {
  settingsStore: Pick<AutoCompactSettingsStore, "get" | "ready">;
  now?: () => number;
}

/**
 * Sends a native `/compact` command after a completed idle Antigravity turn
 * when the reported context window token usage crosses the configured threshold.
 */
export function createAutoCompactor(deps: AutoCompactDeps) {
  const inFlight = new Set<string>();
  const cooldowns = new Map<string, CooldownRecord>();
  const now = deps.now ?? (() => Date.now());
  let disposed = false;

  async function onTurnAfter(
    event: TurnEndedEvent,
    context: PluginHookContext,
  ): Promise<void> {
    if (disposed || !context?.paseo) return;
    const agentMeta = event.agent as PluginHookAgent & { background?: boolean };
    if (!isOwnedProviderId(agentMeta.provider)) return;
    const isBackground =
      agentMeta.background ?? agentMeta.parentAgentId !== null;
    if (isBackground || event.outcome.kind !== "completed") return;

    await deps.settingsStore.ready();
    if (disposed) return;
    const settings = deps.settingsStore.get();
    if (!settings.enabled) return;

    const agent = context.paseo.agents.ref(agentMeta.id);
    const refreshed = await agent.refresh();
    const snap = refreshed?.agent;
    if (!snap || snap.status !== "idle") return;

    const agySessionId = extractAgySessionId(snap.runtimeInfo?.sessionId);
    const cooldownKey = agySessionId ?? agentMeta.id;
    const prevCooldown = cooldowns.get(cooldownKey);
    if (inFlight.has(cooldownKey)) return;
    if (event.turnId && prevCooldown?.lastCompactTurnId === event.turnId) {
      return;
    }

    const usedTokens = snap.lastUsage?.contextWindowUsedTokens ?? 0;
    if (usedTokens < settings.thresholdTokens) return;

    if (
      prevCooldown?.lastCompactSentAt &&
      now() - prevCooldown.lastCompactSentAt < settings.cooldownMs
    ) {
      return;
    }

    // Never compact immediately after a turn whose user message was already /compact.
    try {
      const refetchOpts = {
        direction: "tail" as const,
        limit: 1,
        wholeTurns: true,
      } as Parameters<typeof agent.timeline.refetch>[0];
      const page = await agent.timeline.refetch(refetchOpts);
      const turnEntries = event.turnId
        ? page.entries.filter(
            (entry) => (entry as { turnId?: unknown }).turnId === event.turnId,
          )
        : page.entries;
      if (turnStartedWithCompact(turnEntries)) return;
    } catch {
      // Ignore transient timeline read failures and verify cooldown again before send.
    }

    const latestCooldown = cooldowns.get(cooldownKey);
    if (
      disposed ||
      inFlight.has(cooldownKey) ||
      (event.turnId && latestCooldown?.lastCompactTurnId === event.turnId) ||
      (latestCooldown?.lastCompactSentAt &&
        now() - latestCooldown.lastCompactSentAt < settings.cooldownMs)
    ) {
      return;
    }

    const compactText = buildCompactCommand(settings.endOfTurnPrompt);
    inFlight.add(cooldownKey);
    try {
      await agent.send(compactText, {
        activeTurnBehavior: "queue",
      } as unknown as Parameters<typeof agent.send>[1]);
      cooldowns.set(cooldownKey, {
        lastCompactSentAt: now(),
        lastCompactTurnId: event.turnId,
      });
    } finally {
      inFlight.delete(cooldownKey);
    }
  }

  return {
    onTurnAfter,
    dispose() {
      disposed = true;
      inFlight.clear();
      cooldowns.clear();
    },
  };
}

export function registerAutoCompact(
  server: TurnAfterHookServer,
  settingsStore: Pick<AutoCompactSettingsStore, "get" | "ready">,
): () => void {
  const compactor = createAutoCompactor({ settingsStore });
  const run = async (event: TurnEndedEvent, context: PluginHookContext) => {
    await compactor.onTurnAfter(event, context).catch((error: unknown) => {
      console.error(
        `[antigravity] auto-compact failed for ${event.agent.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };
  const removeHook =
    typeof server.addHook === "function"
      ? server.addHook("agent.turn.after", run)
      : server.on("agent.turn_ended", run);
  return () => {
    removeHook();
    compactor.dispose();
  };
}
