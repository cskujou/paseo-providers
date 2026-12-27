import type { PluginHookContext } from "@getpaseo/plugin/server";
import { isOwnedProviderId } from "../../shared/provider-id.js";
import type { SwarmWatchEvent } from "../../shared/swarm.js";
import type { SessionRegistry } from "./session-registry.js";
import { isSafeSessionId } from "./subagent-transcript.js";
import { readSwarmBoardState, type SwarmStateCache } from "./swarm-state.js";

export { isOwnedProviderId };

export interface PluginSubscriptionContext<Event> {
  readonly signal: AbortSignal;
  readonly paseo: PluginHookContext["paseo"];
  push(event: Event): Promise<void> | void;
}

const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_FOREIGN_POLL_INTERVAL_MS = 10_000;
const DEFAULT_TARGET_REFRESH_INTERVAL_MS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractSessionIdFromPersistenceObject(
  value: unknown,
): string | undefined {
  if (!isRecord(value)) return undefined;
  const data = value.data;
  if (!isRecord(data)) return undefined;
  const sessionId =
    typeof data.sessionId === "string"
      ? data.sessionId
      : typeof data.conversationId === "string"
        ? data.conversationId
        : undefined;
  if (typeof sessionId !== "string" || !isSafeSessionId(sessionId))
    return undefined;
  return sessionId;
}

export function decodeNativeSessionId(agent: unknown): string | undefined {
  if (!isRecord(agent)) return undefined;
  const persistence = agent.persistence;
  if (!isRecord(persistence)) return undefined;

  const metadata = persistence.metadata;
  if (isRecord(metadata)) {
    const raw = metadata.pluginProviderPersistence;
    const decoded = extractSessionIdFromPersistenceObject(raw);
    if (decoded) return decoded;
  }

  const sessionId = persistence.sessionId;
  if (typeof sessionId === "string" && sessionId.startsWith("plugin:")) {
    try {
      const parsed: unknown = JSON.parse(sessionId.slice("plugin:".length));
      return extractSessionIdFromPersistenceObject(parsed);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function waitForNextPoll(
  ms: number | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onDone = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onDone);
      resolve();
    };
    const timer = ms === undefined ? undefined : setTimeout(onDone, ms);
    timer?.unref?.();
    signal.addEventListener("abort", onDone, { once: true });
  });
}

async function untilAborted<T>(
  signal: AbortSignal,
  task: Promise<T>,
): Promise<T | undefined> {
  let cancel!: () => void;
  const aborted = new Promise<undefined>((resolve) => {
    cancel = () => resolve(undefined);
  });
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    return await Promise.race([task, aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

interface ResolvedSwarmTarget {
  nativeSessionId: string;
  appDataDir: string;
}

type TargetResolution =
  | { kind: "target"; target: ResolvedSwarmTarget }
  | { kind: "foreign" }
  | { kind: "missing" }
  | { kind: "error" };

export interface SwarmWatchHandlerDeps {
  registry: SessionRegistry;
  isEnabled: () => boolean;
  onEnabledChange?: (listener: () => void) => () => void;
  pollIntervalMs?: number;
  idlePollMaxMs?: number;
  foreignPollIntervalMs?: number;
  targetRefreshIntervalMs?: number;
  readState?: typeof readSwarmBoardState;
}

export function createSwarmWatchHandler(deps: SwarmWatchHandlerDeps) {
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const idleMax = Math.max(
    pollIntervalMs,
    deps.idlePollMaxMs ?? Math.min(3_000, pollIntervalMs * 6),
  );
  const foreignPollIntervalMs =
    deps.foreignPollIntervalMs ?? DEFAULT_FOREIGN_POLL_INTERVAL_MS;
  const targetRefreshIntervalMs =
    deps.targetRefreshIntervalMs ?? DEFAULT_TARGET_REFRESH_INTERVAL_MS;
  const readState = deps.readState ?? readSwarmBoardState;

  return async (
    input: { agentId: string },
    context: PluginSubscriptionContext<SwarmWatchEvent>,
  ): Promise<void> => {
    let generation = 0;
    let controller = new AbortController();
    let signal = AbortSignal.any([context.signal, controller.signal]);
    let watching = AbortSignal.any([signal, deps.registry.revisionSignal]);
    let target: ResolvedSwarmTarget | null = null;
    let lastResolvedAt = 0;
    let revision = deps.registry.revision;
    let cache: SwarmStateCache = {};
    let hasSnapshot = false;
    let lastSerialized: string | undefined;
    let delay = pollIntervalMs;
    const nextDelay = (idle: boolean) => {
      delay = idle ? Math.min(idleMax, delay * 2) : pollIntervalMs;
      return delay;
    };
    const reset = () => {
      delay = pollIntervalMs;
      target = null;
      lastResolvedAt = 0;
      cache = {};
      hasSnapshot = false;
      lastSerialized = undefined;
    };
    const unsubscribe = deps.onEnabledChange?.(() => {
      generation++;
      controller.abort();
      reset();
      controller = new AbortController();
      signal = AbortSignal.any([context.signal, controller.signal]);
      watching = AbortSignal.any([signal, deps.registry.revisionSignal]);
    });

    const pushIfChanged = async (
      event: SwarmWatchEvent,
      current: () => boolean,
    ): Promise<boolean> => {
      if (!current()) return false;
      const serialized = JSON.stringify(event);
      if (serialized === lastSerialized) return true;
      try {
        await context.push(event);
        if (!current()) return false;
        lastSerialized = serialized;
        return true;
      } catch {
        return false;
      }
    };

    const resolveTarget = async (): Promise<TargetResolution> => {
      let refreshed: unknown;
      try {
        refreshed = await context.paseo.agents.ref(input.agentId).refresh();
      } catch {
        return { kind: "error" };
      }
      const agent =
        isRecord(refreshed) && isRecord(refreshed.agent)
          ? refreshed.agent
          : refreshed;
      if (!isRecord(agent)) return { kind: "missing" };
      const providerId = agent.provider;
      if (typeof providerId !== "string") return { kind: "missing" };
      if (!isOwnedProviderId(providerId)) return { kind: "foreign" };

      const runtimeInfo = isRecord(agent.runtimeInfo)
        ? agent.runtimeInfo
        : undefined;
      const runtimeSessionId =
        typeof runtimeInfo?.sessionId === "string"
          ? runtimeInfo.sessionId
          : undefined;
      if (runtimeSessionId) {
        const entry = deps.registry.get(runtimeSessionId);
        if (entry) {
          if (
            entry.providerId !== providerId ||
            entry.observable === false ||
            !isSafeSessionId(entry.nativeSessionId)
          ) {
            return { kind: "missing" };
          }
          return {
            kind: "target",
            target: {
              nativeSessionId: entry.nativeSessionId,
              appDataDir: entry.appDataDir,
            },
          };
        }
      }

      const nativeSessionId = decodeNativeSessionId(agent);
      if (!nativeSessionId || !isSafeSessionId(nativeSessionId))
        return { kind: "missing" };

      const appDataDir = deps.registry.persistenceDir(
        providerId,
        nativeSessionId,
      );
      if (!appDataDir) return { kind: "missing" };
      return { kind: "target", target: { nativeSessionId, appDataDir } };
    };

    try {
      while (!context.signal.aborted) {
        const gen = generation;
        const rev = deps.registry.revision;
        const enabled = deps.isEnabled();
        if (rev !== revision) {
          reset();
          revision = rev;
          watching = AbortSignal.any([signal, deps.registry.revisionSignal]);
        }
        const activeSignal = enabled ? watching : signal;
        const current = () =>
          gen === generation &&
          !activeSignal.aborted &&
          rev === deps.registry.revision &&
          enabled === deps.isEnabled();
        if (!enabled && target) reset();
        const previous = lastSerialized;
        if (!enabled) {
          const delivered = await pushIfChanged(
            { status: "disabled" },
            current,
          );
          if (!current()) continue;
          const interval =
            delivered && deps.onEnabledChange
              ? undefined
              : nextDelay(delivered && previous === lastSerialized);
          await waitForNextPoll(interval, activeSignal);
          continue;
        }

        if (!target || Date.now() - lastResolvedAt >= targetRefreshIntervalMs) {
          const resolved = await untilAborted(activeSignal, resolveTarget());
          if (!resolved || !current()) continue;
          lastResolvedAt = Date.now();
          if (resolved.kind === "target") {
            if (
              target?.appDataDir !== resolved.target.appDataDir ||
              target.nativeSessionId !== resolved.target.nativeSessionId
            ) {
              cache = {};
              hasSnapshot = false;
            }
            target = resolved.target;
          } else if (resolved.kind !== "error" || !target) {
            target = null;
            cache = {};
            hasSnapshot = false;
            await pushIfChanged({ status: "inactive" }, current);
            if (!current()) continue;
            const interval = nextDelay(previous === lastSerialized);
            await waitForNextPoll(
              resolved.kind === "foreign" ? foreignPollIntervalMs : interval,
              activeSignal,
            );
            continue;
          }
        }

        if (!current()) continue;
        const staged: SwarmStateCache = cache.children
          ? { ...cache, children: new Map(cache.children) }
          : { ...cache };
        let snapshot;
        try {
          snapshot = await untilAborted(
            activeSignal,
            readState(target.appDataDir, target.nativeSessionId, {
              strict: true,
              signal: activeSignal,
              isEnabled: current,
              cache: staged,
            }),
          );
        } catch (error) {
          snapshot =
            (error as NodeJS.ErrnoException)?.code === "ENOENT"
              ? null
              : undefined;
        }
        if (!current()) continue;
        if (snapshot !== undefined) cache = staged;
        if (snapshot !== undefined || !hasSnapshot) {
          hasSnapshot = !!snapshot;
          await pushIfChanged(
            snapshot ? { status: "active", snapshot } : { status: "inactive" },
            current,
          );
        }
        if (!current()) continue;
        const idle =
          snapshot !== undefined &&
          !snapshot?.members.some((m) => m.phase === "working") &&
          !snapshot?.subagents.some((s) => s.status === "running");
        await waitForNextPoll(
          nextDelay(idle && previous === lastSerialized),
          activeSignal,
        );
      }
    } finally {
      unsubscribe?.();
      controller.abort();
    }
  };
}
