import os from "node:os";
import { stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { execCommand } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderCatalog,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderSessionSummary,
  type ProviderRegistration,
  type ProviderStatus,
} from "@getpaseo/plugin/server/provider";
import { STALL_RECOVERY_DEFAULTS } from "../shared/settings.js";
import { AcpClient } from "./internal/acp-client.js";
import {
  AntigravityError,
  formatDiagnostic,
  providerError,
  logDiagnostic,
} from "./internal/diagnostics.js";
import {
  MODE_METADATA_FINGERPRINT,
  catalogFromModelOutput,
  fallbackCatalog,
  validateSelection,
} from "./internal/catalog.js";
import {
  createMcpProxy,
  MetaToolCollision,
  paseoUpstream,
  type McpProxy,
} from "./internal/mcp-proxy.js";
import { ambiguousServer } from "./internal/mcp-tools.js";
import {
  Recovery,
  type RecoveryConfig,
  type RecoveryOptions,
} from "./internal/recovery.js";
import { DEFAULT_PROVIDER_ID } from "./internal/provider-config.js";
import { normalizeSessionCwds } from "./internal/session-cwd.js";
import type { SessionRegistry } from "./internal/session-registry.js";
import type {
  McpProxySettingsStore,
  RecoverySettingsStore,
} from "./internal/settings-store.js";
import { Session, parsePersistenceConversationId } from "./internal/session.js";
import { resolveAntigravityAppDataDir } from "./internal/subagent-transcript.js";
import { readTranscriptSummary } from "./internal/transcript-history.js";
import { defaults, type Limits, type Watch } from "./internal/watch.js";
import {
  prepareWindowsHelper,
  WindowsHelperError,
} from "./internal/windows-job.js";
import type { AntigravityUsage } from "./usage.js";

export interface AntigravityProviderOptions {
  id?: string;
  label?: string;
  description?: string;
  requiresConfiguration?: boolean;
  settingsStore?: RecoverySettingsStore;
  mcpProxyStore?: McpProxySettingsStore;
  sessionRegistry?: SessionRegistry;
  limits?: Limits;
  recovery?: RecoveryOptions;
  stallMsFromSeconds?: (seconds: number) => number;
  createMcpProxy?: typeof createMcpProxy;
  prepareHelper?: () => Promise<unknown>;
  closeTimeoutMs?: number;
}

// Paseo 0.14's SDK only exposes description; the host patch preserves both previews.
interface AntigravitySessionSummary extends ProviderSessionSummary {
  firstPromptPreview?: string;
  lastPromptPreview?: string;
}

type ExtendedProviderRegistration = ProviderRegistration & {
  catalogRefresh?: "background" | "on_demand";
  requiresConfiguration?: boolean;
  docsUrl?: string;
  installation?: {
    installUrl?: string;
    updateUrl?: string;
    inspect?(context: {
      launch?: ProviderLaunch & { resolved?: boolean };
      signal: AbortSignal;
    }): Promise<
      { status: "installed"; version?: string } | { status: "not_installed" }
    >;
  };
};

const MIN_AGY_VERSION = [1, 5, 1] as const;
const MIN_AGY_VERSION_LABEL = "1.5.1";
const VERSION_CACHE_LIMIT = 32;
const agyVersionCache = new Map<string, string | undefined>();
const agyVersionInFlight = new Map<string, Promise<string | undefined>>();
const sshSessionVariables = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"];

function parseSemverTriplet(
  version: string,
): readonly [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (actual[index]! !== minimum[index]!) {
      return actual[index]! > minimum[index]!;
    }
  }
  return true;
}

async function statSignature(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

async function agyVersionCacheKey(
  launch: Pick<ProviderLaunch, "command" | "args">,
  prefix: readonly string[],
): Promise<string | null> {
  const binarySignature = await statSignature(launch.command);
  if (!binarySignature) return null;
  const scriptSignature = prefix[0] ? await statSignature(prefix[0]) : null;
  return JSON.stringify([
    launch.command,
    binarySignature,
    prefix,
    scriptSignature,
  ]);
}

async function readAgyVersion(
  launch: Pick<ProviderLaunch, "command" | "args" | "env">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const acp = launch.args.indexOf("acp");
  const prefix = acp === -1 ? launch.args : launch.args.slice(0, acp);
  const cacheKey = await agyVersionCacheKey(launch, prefix);
  if (cacheKey !== null) {
    if (agyVersionCache.has(cacheKey)) return agyVersionCache.get(cacheKey);
    const existing = agyVersionInFlight.get(cacheKey);
    if (existing) return existing;
  }
  const run = execCommand(launch.command, [...prefix, "--version"], {
    env: launch.env,
    timeout: 5000,
    maxBuffer: 8192,
    signal,
  }).then(({ stdout }) => {
    const firstLine = stdout.trim().split("\n")[0]?.trim();
    const version =
      /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? (firstLine || undefined);
    if (cacheKey !== null) {
      if (agyVersionCache.size >= VERSION_CACHE_LIMIT) agyVersionCache.clear();
      agyVersionCache.set(cacheKey, version);
    }
    return version;
  });
  if (cacheKey !== null) {
    agyVersionInFlight.set(cacheKey, run);
    try {
      return await run;
    } finally {
      if (agyVersionInFlight.get(cacheKey) === run) {
        agyVersionInFlight.delete(cacheKey);
      }
    }
  }
  return run;
}

function describeSignIn(env: Readonly<Record<string, string>>): string {
  const variable = sshSessionVariables.find((name) => env[name]);
  return variable
    ? `SSH session: yes (${variable})\nSign-in: can differ from agy outside SSH`
    : "SSH session: no\nSign-in: can differ from agy over SSH";
}

const capabilities = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.steer",
  "session.can_stop_runtime",
  "session.configure",
  "session.list",
  "session.persistence",
  "session.subsession",
  "session.revert.both",
  "session.revert.conversation",
  "session.revert.files",
  "permission",
] as const;

export function createAntigravityProvider(
  usage?: AntigravityUsage,
  providerOptions: AntigravityProviderOptions = {},
): ProviderRegistration {
  const id = providerOptions.id ?? DEFAULT_PROVIDER_ID;
  const label = providerOptions.label ?? "Antigravity";
  const prepareHelper =
    providerOptions.prepareHelper ??
    (process.platform === "win32" ? prepareWindowsHelper : undefined);
  const registration: ExtendedProviderRegistration = {
    id,
    label,
    description:
      providerOptions.description ??
      "Google Antigravity agent powered by ACP (Modes, Thinking Levels, Interactive Permissions, Rewind, Swarm & Quota)",
    ...(providerOptions.requiresConfiguration === undefined
      ? {}
      : { requiresConfiguration: providerOptions.requiresConfiguration }),
    icon: "icon.svg",
    command: ["agy"],
    catalogRefresh: "on_demand",
    docsUrl:
      "https://paseo.sh/docs/supported-providers/antigravity#troubleshooting",
    installation: {
      installUrl: "https://antigravity.google/docs/getting-started?tab=cli",
      async inspect({ launch, signal }) {
        if (!launch?.resolved) return { status: "not_installed" };
        const version = await readAgyVersion(launch, signal);
        return version
          ? { status: "installed", version }
          : { status: "installed" };
      },
    },
    async getCatalogCacheKey({ launch }) {
      if (!launch) return `${id}:agy-acp-v4:${MODE_METADATA_FINGERPRINT}`;
      usage?.remember(launch);
      const binarySignature = await statSignature(launch.command);
      const environment = Object.entries(launch.env).sort(([left], [right]) =>
        left.localeCompare(right),
      );
      return createHash("sha256")
        .update(
          JSON.stringify([
            id,
            launch.command,
            binarySignature,
            launch.args,
            environment,
            "acp-v4",
            MODE_METADATA_FINGERPRINT,
          ]),
        )
        .digest("hex");
    },
    async status({ launch }) {
      if (!launch) {
        return {
          available: false,
          diagnostic: `Install Antigravity ${MIN_AGY_VERSION_LABEL} or later and ensure \`agy\` is on PATH.`,
        };
      }
      usage?.remember(launch);
      return checkStatus(launch, prepareHelper);
    },
    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new AntigravityError(
          "Provider protocol version 1 is required",
          "UNSUPPORTED_PROTOCOL",
        );
      }
      if (!request.launch) {
        throw new AntigravityError(
          "Antigravity requires a daemon-resolved executable",
          "MISSING_LAUNCH",
        );
      }
      usage?.remember(request.launch);
      const negotiated = negotiateProviderCapabilities(
        request.capabilities,
        capabilities,
      );
      return createConnection(
        id,
        request.launch,
        negotiated,
        usage,
        providerOptions,
        prepareHelper,
      );
    },
  };
  return registration;
}

async function checkStatus(
  launch: ProviderLaunch,
  prepareHelper?: () => Promise<unknown>,
): Promise<ProviderStatus> {
  const signIn = describeSignIn(launch.env);
  try {
    const version = await readAgyVersion(launch);
    if (!version || !/\b\d+\.\d+\.\d+\b/.test(version)) {
      return {
        available: false,
        diagnostic: `Antigravity CLI did not report its version. Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.\n${signIn}`,
      };
    }
    const parsed = parseSemverTriplet(version);
    if (parsed && !isVersionAtLeast(parsed, MIN_AGY_VERSION)) {
      return {
        available: false,
        diagnostic: `Antigravity CLI ${version} is older than ${MIN_AGY_VERSION_LABEL}. Update Antigravity CLI to ${MIN_AGY_VERSION_LABEL} or later (earlier versions restrict model access for ACP clients).\n${signIn}`,
      };
    }
    if (prepareHelper) {
      await prepareHelper();
    }
    return { available: true, diagnostic: signIn };
  } catch (error) {
    const message =
      error instanceof WindowsHelperError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      available: false,
      diagnostic: `${formatDiagnostic(message)}\n${signIn}`,
    };
  }
}

async function listAcpSessions(
  launch: ProviderLaunch,
  input: Extract<ProviderInput, { type: "sessions" }>,
): Promise<AntigravitySessionSummary[]> {
  const client = new AcpClient({
    launch,
    cwd: input.cwd ?? os.homedir(),
    startupTimeoutMs: 10000,
  });
  const pageSchema = z.object({
    sessions: z.array(
      z.object({
        sessionId: z.string().min(1),
        cwd: z.string(),
        title: z.string().optional(),
        description: z.string().optional(),
        updatedAt: z.string().optional(),
      }),
    ),
    nextCursor: z.string().nullable().optional(),
  });
  try {
    await client.initialize();
    const mapped: AntigravitySessionSummary[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    const query = input.query?.trim().toLowerCase();
    if (input.limit !== undefined && input.limit <= 0) return [];
    do {
      const page = pageSchema.parse(
        await client.request(
          "session/list",
          {
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(cursor ? { cursor } : {}),
          },
          15000,
        ),
      );
      const normalizedSessions = normalizeSessionCwds(page.sessions);
      for (const session of normalizedSessions) {
        const summary = await readTranscriptSummary(
          session.sessionId,
          launch.env,
        );
        const firstPromptPreview = summary.firstPromptPreview;
        const lastPromptPreview =
          summary.lastPromptPreview ??
          session.description?.trim().replace(/\s+/g, " ").slice(0, 160);
        if (
          query &&
          ![
            session.title ?? "",
            session.sessionId,
            firstPromptPreview ?? "",
            lastPromptPreview ?? "",
            session.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? "",
          ].some((value) => value.toLowerCase().includes(query))
        )
          continue;
        mapped.push({
          persistence: {
            version: 1,
            data: {
              conversationId: session.sessionId,
              sessionId: session.sessionId,
            },
          },
          cwd: session.cwd,
          title: session.title?.trim() || firstPromptPreview,
          description: lastPromptPreview,
          firstPromptPreview,
          lastPromptPreview,
          updatedAt:
            session.updatedAt && Number.isFinite(Date.parse(session.updatedAt))
              ? session.updatedAt
              : summary.updatedAt,
        });
        if (input.limit !== undefined && mapped.length >= input.limit)
          return mapped.slice(0, input.limit);
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor))
        throw new AntigravityError(
          "Antigravity repeated a session-list cursor",
          "INVALID_SESSION_PAGE",
        );
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return mapped;
  } finally {
    await client.close();
  }
}

type SessionOpenInput = Extract<ProviderInput, { type: "session.open" }>;
type ProxyStart =
  | { proxy: McpProxy; note?: undefined; upstreamOwnsNames?: undefined }
  | { proxy?: undefined; note: string; upstreamOwnsNames?: true };
interface RequestState {
  type?: ProviderInput["type"];
  sessionId?: string;
  open?: "plain" | "proxied";
  proxy?: McpProxy;
  proxyOwned?: boolean;
}

async function createConnection(
  providerId: string,
  launch: ProviderLaunch,
  negotiated: readonly string[],
  usage?: AntigravityUsage,
  providerOptions: AntigravityProviderOptions = {},
  prepareHelper?: () => Promise<unknown>,
): Promise<ProviderConnection> {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, Session>();
  const proxies = new Set<McpProxy>();
  const sessionRegistry = providerOptions.sessionRegistry;
  sessionRegistry?.setDefaultAppDataDir(
    providerId,
    resolveAntigravityAppDataDir(launch),
  );
  let windowsJobReady = false;
  if (prepareHelper) {
    await prepareHelper();
    windowsJobReady = process.platform === "win32";
  }
  const releaseProxy = (proxy: McpProxy) => {
    proxies.delete(proxy);
    return proxy.close();
  };
  const mcpProxyStore = providerOptions.mcpProxyStore;
  if (mcpProxyStore) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      mcpProxyStore.ready(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2000);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }
  const settingsStore = providerOptions.settingsStore;
  if (settingsStore) await settingsStore.ready();

  const opening = new Map<string, Promise<void>>();
  const starting = new Set<{
    controller: AbortController;
    done: Promise<ProxyStart>;
  }>();
  const requests = new Map<string, RequestState>();
  const stops = new Map<string, { watch: Watch; token: number }>();
  const replacements = new Map<string, Set<string>>();
  let currentCatalog: ProviderCatalog = fallbackCatalog();
  let catalogLoaded = false;
  let catalogInFlight: Promise<ProviderCatalog> | null = null;
  let closed = false;
  let connectionClosing: Promise<void> | undefined;

  async function refreshCatalog(cwd?: string): Promise<ProviderCatalog> {
    if (catalogInFlight) return catalogInFlight;
    const run = execCommand(launch.command, [...launch.args, "models"], {
      env: launch.env,
      cwd,
      timeout: 15000,
    }).then(({ stdout }) => {
      currentCatalog = catalogFromModelOutput(stdout);
      catalogLoaded = true;
      return currentCatalog;
    });
    catalogInFlight = run;
    try {
      return await run;
    } finally {
      if (catalogInFlight === run) {
        catalogInFlight = null;
      }
    }
  }

  const usageFallback = usage ?? { recordTier() {} };
  const stallMsFromSeconds =
    providerOptions.stallMsFromSeconds ?? ((seconds: number) => seconds * 1000);
  const getRecoveryConfig = (): RecoveryConfig => {
    if (providerOptions.recovery?.getConfig) {
      return providerOptions.recovery.getConfig();
    }
    if (settingsStore) {
      const s = settingsStore.get();
      return {
        enabled: s.enabled,
        stallMs: stallMsFromSeconds(s.stallTimeoutSeconds),
        maxContinuations: s.maxContinuations,
      };
    }
    return {
      enabled:
        providerOptions.recovery?.enabled ?? STALL_RECOVERY_DEFAULTS.enabled,
      stallMs: providerOptions.limits?.stall ?? defaults.stall!,
      maxContinuations:
        providerOptions.recovery?.maxContinuations ??
        STALL_RECOVERY_DEFAULTS.maxContinuations,
    };
  };
  const effectiveLimits: Limits = providerOptions.limits ?? defaults;

  function rawEmit(event: ProviderEvent): void {
    if (closed) return;
    for (const listener of listeners) {
      listener(event);
    }
  }

  function settleStop(
    id: string,
    phase: "acknowledged" | "rejected" | "disposed" = "acknowledged",
    succeeded = true,
  ) {
    const stop = stops.get(id);
    if (!stop) return;
    stops.delete(id);
    if (phase === "acknowledged") {
      stop.watch.acknowledgeStop(stop.token, succeeded);
    } else {
      stop.watch.settleStop(stop.token, phase);
    }
  }

  function forgetReplacement(sessionId: string, messageId: string) {
    const pending = replacements.get(sessionId);
    pending?.delete(messageId);
    if (!pending?.size) replacements.delete(sessionId);
  }

  const recovery = new Recovery(
    {
      transport: (sessionId) => {
        const s = sessions.get(sessionId);
        const watch = s?.getWatch();
        return s && watch ? { watch, usable: s.isUsable() } : undefined;
      },
      pending: (sessionId) =>
        (replacements.get(sessionId)?.size ?? 0) > 0 ||
        [...requests.values()].some((r) => r.sessionId === sessionId),
      send: (input) => dispatchSend(input, true),
      emit: rawEmit,
    },
    providerOptions.limits?.stall ?? defaults.stall!,
    {
      ...providerOptions.recovery,
      getConfig: getRecoveryConfig,
    },
  );

  const offSettings = settingsStore?.onChange(() => {
    const now = Date.now();
    for (const s of sessions.values()) s.getWatch()?.syncRecovery(now);
    recovery.onConfigChange();
  });

  function emit(event: ProviderEvent): void {
    const wireStopReason =
      "sessionId" in event
        ? sessions.get(event.sessionId)?.getWatch()?.turn?.stopReason
        : undefined;
    if (
      (event.type === "request.completed" ||
        event.type === "request.failed" ||
        event.type === "catalog" ||
        event.type === "sessions" ||
        event.type === "session.ready") &&
      typeof event.requestId === "string"
    ) {
      const settled = requests.get(event.requestId);
      if (settled?.proxy && !settled.proxyOwned) {
        void releaseProxy(settled.proxy);
      }
      requests.delete(event.requestId);
      settleStop(
        event.requestId,
        "acknowledged",
        event.type !== "request.failed",
      );
    }
    if (event.type === "session.prompt_result") {
      forgetReplacement(event.sessionId, event.clientMessageId);
    }
    if (
      event.type === "session.closed" ||
      event.type === "session.runtime_failed"
    ) {
      replacements.delete(event.sessionId);
      sessionRegistry?.unregister(event.sessionId, providerId);
    }
    if (event.type === "session.turn") {
      const watch = sessions.get(event.sessionId)?.getWatch();
      if (event.state === "started") {
        watch?.startTurn(event.turnId);
      } else if (watch?.turn?.turnId === event.turnId) {
        watch.turn.replaced ||=
          (replacements.get(event.sessionId)?.size ?? 0) > 0;
        watch.endTurn(event.turnId, event.state);
      }
    }
    if (
      event.type === "timeline.item" &&
      event.item.type === "tool_call" &&
      ["completed", "failed", "canceled"].includes(event.item.status)
    ) {
      sessions.get(event.sessionId)?.getWatch()?.finishTool(event.item.callId);
    }
    if (!recovery.event(event, wireStopReason)) {
      rawEmit(event);
    }
  }

  function mcpProxyNotice(sessionId: string, title: string) {
    emit({
      type: "session.notice",
      sessionId,
      notice: { id: "antigravity-mcp-proxy", severity: "warning", title },
    });
  }

  function mcpProxyTarget(input: ProviderInput) {
    if (input.type !== "session.open") return;
    const settings = mcpProxyStore?.get();
    const upstream = settings?.enabled
      ? paseoUpstream("paseo", input.config.mcpServers.paseo)
      : undefined;
    return settings && upstream ? { settings, upstream } : undefined;
  }

  function startMcpProxy(
    input: SessionOpenInput,
    target: NonNullable<ReturnType<typeof mcpProxyTarget>>,
  ): Promise<ProxyStart> {
    const { sessionId } = input;
    const inactive = "The Paseo MCP lazy proxy is inactive for this session: ";
    const other = ambiguousServer(Object.keys(input.config.mcpServers));
    if (other !== undefined) {
      return Promise.resolve({
        note: `${inactive}the MCP server "${other}" makes its tool names ambiguous.`,
      });
    }
    const server = input.config.mcpServers.paseo;
    const controller = new AbortController();
    const done = (providerOptions.createMcpProxy ?? createMcpProxy)({
      upstream: target.upstream,
      headers: "headers" in server ? server.headers : undefined,
      directTools: target.settings.directTools,
      signal: controller.signal,
      onExposure: (exposure) =>
        console.log(
          "[antigravity:mcp-proxy]",
          JSON.stringify({ sessionId, ...exposure }),
        ),
      onCoerced: (event) =>
        console.log(
          "[antigravity:mcp-proxy]",
          JSON.stringify({ sessionId, ...event }),
        ),
      onShadowed: (names) =>
        mcpProxyNotice(
          sessionId,
          `A Paseo tool named ${names.join(" and ")} appeared after this session started and is hidden in it. Reconnect the session to use it.`,
        ),
    }).then(
      (proxy): ProxyStart => {
        proxies.add(proxy);
        return { proxy };
      },
      (error): ProxyStart =>
        error instanceof MetaToolCollision
          ? {
              upstreamOwnsNames: true,
              note: `${inactive}a Paseo tool is already named ${error.names.join(" and ")}.`,
            }
          : {
              note: "The Paseo MCP lazy proxy could not start. This session uses the full Paseo tool list.",
            },
    );
    const entry = { controller, done };
    starting.add(entry);
    void done.then(() => starting.delete(entry));
    return done;
  }

  async function dispatch(
    input: ProviderInput,
    openExtra?: {
      metaTools?: "proxy" | "upstream";
      coerceToolArgs?: McpProxy["coerce"];
      onClose?: () => Promise<void> | void;
    },
  ): Promise<void> {
    if (input.type === "catalog") {
      const catalog = await refreshCatalog(input.cwd);
      emit({
        type: "catalog",
        requestId: input.requestId,
        catalog,
      });
      return;
    }

    if (input.type === "sessions") {
      const listed = await listAcpSessions(launch, input);
      emit({
        type: "sessions",
        requestId: input.requestId,
        sessions: listed,
      });
      return;
    }

    if (input.type === "session.open") {
      if (sessions.has(input.sessionId)) {
        throw new AntigravityError(
          "Antigravity session is already open",
          "SESSION_EXISTS",
        );
      }
      if (!catalogLoaded) {
        let shouldRefresh = false;
        try {
          const saved = parsePersistenceConversationId(input.persistence);
          validateSelection(
            {
              model:
                input.config.model ??
                saved.model ??
                (saved.conversationId
                  ? undefined
                  : currentCatalog.defaultModel),
              mode:
                input.config.mode ??
                saved.mode ??
                (saved.conversationId ? undefined : "auto"),
              thinkingOption:
                input.config.thinkingOption ?? saved.thinkingOption,
            },
            currentCatalog,
          );
        } catch (err) {
          if (!(err instanceof AntigravityError)) {
            shouldRefresh = true;
          }
        }
        if (shouldRefresh) {
          try {
            await refreshCatalog(input.config.cwd);
          } catch {
            // Fall through so Session surfaces the deterministic validation error.
          }
        }
      }
      const mergedLaunchEnv: Record<string, string> = {
        ...launch.env,
        ...input.config.env,
      };
      const sessionAppDataDir = resolveAntigravityAppDataDir({
        args: launch.args,
        env: mergedLaunchEnv,
      });
      const session = new Session({
        id: input.sessionId,
        config: input.config,
        launch,
        catalog: () => currentCatalog,
        persistence: input.persistence,
        history: input.history,
        usage: usageFallback,
        emit,
        limits: effectiveLimits,
        stallConfig: () => {
          const cfg = getRecoveryConfig();
          return { enabled: cfg.enabled, stallMs: cfg.stallMs };
        },
        onStall: (turnId) => recovery.stall(input.sessionId, turnId),
        onBlockedTurn: (turnId) => {
          const watch = sessions.get(input.sessionId)?.getWatch();
          if (!watch || watch.turn?.turnId !== turnId) return;
          const pendingControl =
            (replacements.get(input.sessionId)?.size ?? 0) > 0 ||
            [...requests.values()].some((r) => r.sessionId === input.sessionId);
          if (pendingControl) {
            watch.deferBlockedNotice(turnId);
            return;
          }
          emit({
            type: "session.notice",
            sessionId: input.sessionId,
            notice: {
              id: "antigravity-blocked-turn",
              severity: "warning",
              title:
                "Antigravity has been quiet while a command is still running — it may be waiting for input or a long command. Stop the turn if it looks stuck.",
            },
          });
        },
        metaTools: openExtra?.metaTools,
        coerceToolArgs: openExtra?.coerceToolArgs,
        useWindowsJob: windowsJobReady,
        onConversationResolved: (nativeSessionId) => {
          if (!sessionRegistry) return;
          if (sessionAppDataDir) {
            sessionRegistry.register(input.sessionId, {
              cwd: input.config.cwd,
              providerId,
              nativeSessionId,
              appDataDir: sessionAppDataDir,
            });
          } else {
            sessionRegistry.register(input.sessionId, {
              cwd: input.config.cwd,
              providerId,
              observable: false,
              nativeSessionId,
            });
          }
        },
        onClose: openExtra?.onClose,
      });
      sessions.set(input.sessionId, session);
      try {
        await session.open(input.requestId, negotiated);
      } catch (error) {
        if (sessions.get(input.sessionId) === session) {
          sessions.delete(input.sessionId);
        }
        sessionRegistry?.unregister(input.sessionId, providerId);
        await session.close();
        throw error;
      }
      return;
    }

    if (!("sessionId" in input)) {
      throw new AntigravityError(
        `Antigravity does not support ${input.type}`,
        "UNSUPPORTED_INPUT",
      );
    }

    const session = sessions.get(input.sessionId);
    if (!session) {
      throw new AntigravityError(
        "Antigravity session is not open",
        "UNKNOWN_SESSION",
      );
    }

    switch (input.type) {
      case "session.prompt":
        await session.prompt(input.prompt);
        return;
      case "session.configure":
        await session.configure(input.changes);
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.permission":
        await session.answerPermission(input.permissionId, input.response);
        return;
      case "session.revert":
        await session.revert(input.token, input.scope);
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.can_stop_runtime":
        emit({
          type: "session.can_stop_runtime",
          requestId: input.requestId,
          sessionId: input.sessionId,
          canStop: session.canStopRuntime(),
        });
        return;
      case "session.interrupt":
        await session.interrupt();
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.close":
        sessions.delete(input.sessionId);
        await session.close();
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      default:
        throw new AntigravityError(
          "Antigravity does not support this input",
          "UNSUPPORTED_INPUT",
        );
    }
  }

  function handleDispatchError(input: ProviderInput, failure: unknown): void {
    const requestId =
      "requestId" in input && typeof input.requestId === "string"
        ? input.requestId
        : undefined;
    if (requestId !== undefined) requests.delete(requestId);
    if (input.type === "session.prompt" && input.prompt.delivery !== "steer") {
      forgetReplacement(input.sessionId, input.prompt.clientMessageId);
    }
    if (requestId !== undefined) settleStop(requestId, "rejected");

    const error = providerError(failure);
    logDiagnostic(
      "provider.dispatch_failed",
      {
        inputType: input.type,
        sessionId: "sessionId" in input ? input.sessionId : undefined,
        requestId,
      },
      failure,
    );

    if (input.type === "session.prompt") {
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "failed", error },
      });
    } else if (requestId !== undefined) {
      emit({ type: "request.failed", requestId, error });
    } else if ("sessionId" in input) {
      emit({
        type: "session.runtime_failed",
        sessionId: input.sessionId,
        error,
      });
    }
  }

  async function dispatchSend(
    input: ProviderInput,
    automatic = false,
  ): Promise<void> {
    if (closed) {
      throw new AntigravityError(
        "Antigravity connection is closed",
        "CONNECTION_CLOSED",
      );
    }
    requireProviderCapabilities(negotiated, input);
    const requestId =
      "requestId" in input && typeof input.requestId === "string"
        ? input.requestId
        : undefined;
    const target = mcpProxyTarget(input);
    if (input.type === "session.open") {
      const pendingLifecycle = [...requests.values()].some(
        (r) =>
          r.sessionId === input.sessionId &&
          (r.type === "session.open" || r.type === "session.close"),
      );
      if (sessions.has(input.sessionId) || pendingLifecycle) {
        return Promise.reject(
          new AntigravityError(
            "Antigravity session is already open",
            "SESSION_EXISTS",
          ),
        );
      }
    }
    const gatedSession = "sessionId" in input ? input.sessionId : undefined;
    const gate =
      gatedSession === undefined ? undefined : opening.get(gatedSession);
    if (gate) {
      if (requestId !== undefined && requests.has(requestId)) {
        return Promise.reject(new Error("Request ID is already in use."));
      }
      const held: RequestState = { sessionId: gatedSession };
      if (requestId !== undefined) requests.set(requestId, held);
      return gate.then(() => {
        if (requestId !== undefined && requests.get(requestId) === held) {
          requests.delete(requestId);
        }
        return dispatchSend(input, automatic);
      });
    }
    if (requestId !== undefined && requests.has(requestId)) {
      return Promise.reject(new Error("Request ID is already in use."));
    }
    if (!automatic) recovery.userInput(input);
    const reservation: RequestState = {
      type: input.type,
      sessionId: "sessionId" in input ? input.sessionId : undefined,
      ...(input.type === "session.open"
        ? { open: target ? ("proxied" as const) : ("plain" as const) }
        : {}),
    };
    if (requestId !== undefined) requests.set(requestId, reservation);
    if (
      input.type === "session.interrupt" &&
      requestId !== undefined &&
      requestId.length > 0 &&
      !stops.has(requestId)
    ) {
      const watch = sessions.get(input.sessionId)?.getWatch();
      const token = watch?.requestStop(
        undefined,
        automatic ? "recovery" : "user",
      );
      if (watch && token !== undefined) {
        stops.set(requestId, { watch, token });
      }
    }
    const replacement =
      input.type === "session.prompt" && input.prompt.delivery !== "steer"
        ? { sessionId: input.sessionId, id: input.prompt.clientMessageId }
        : undefined;
    if (replacement) {
      let pending = replacements.get(replacement.sessionId);
      if (!pending) {
        pending = new Set();
        replacements.set(replacement.sessionId, pending);
      }
      pending.add(replacement.id);
    }
    if (target) {
      const open = input as SessionOpenInput;
      let admitted!: () => void;
      const waiting = new Promise<void>((resolve) => {
        admitted = resolve;
      });
      opening.set(open.sessionId, waiting);
      const admit = () => {
        if (opening.get(open.sessionId) === waiting) {
          opening.delete(open.sessionId);
        }
        admitted();
      };
      queueMicrotask(() => {
        void startMcpProxy(open, target)
          .then(async (started) => {
            if (closed) {
              admit();
              if (started.proxy) void releaseProxy(started.proxy);
              return;
            }
            let effectiveOpen = open;
            let openExtra: {
              metaTools?: "proxy" | "upstream";
              coerceToolArgs?: McpProxy["coerce"];
              onClose?: () => Promise<void> | void;
            } = {};
            if (started.proxy) {
              reservation.proxy = started.proxy;
              reservation.proxyOwned = true;
              const paseo = open.config.mcpServers.paseo;
              effectiveOpen = {
                ...open,
                config: {
                  ...open.config,
                  mcpServers: {
                    ...open.config.mcpServers,
                    paseo: {
                      ...paseo,
                      url: started.proxy.url,
                      headers: started.proxy.headers,
                    },
                  },
                },
              } as SessionOpenInput;
              openExtra = {
                metaTools: "proxy",
                coerceToolArgs: started.proxy.coerce,
                onClose: () => releaseProxy(started.proxy!),
              };
            } else if (started.upstreamOwnsNames) {
              openExtra = { metaTools: "upstream" };
            }
            try {
              const running = dispatch(effectiveOpen, openExtra);
              admit();
              await running;
              if (started.note !== undefined) {
                mcpProxyNotice(open.sessionId, started.note);
              }
            } catch (error) {
              admit();
              if (reservation.proxy && !reservation.proxyOwned) {
                void releaseProxy(reservation.proxy);
              }
              throw error;
            }
          })
          .catch((err: unknown) => {
            admit();
            handleDispatchError(input, err);
          });
      });
      return Promise.resolve();
    }
    queueMicrotask(() => {
      if (!closed) {
        void dispatch(input).catch((err: unknown) =>
          handleDispatchError(input, err),
        );
      }
    });
    return Promise.resolve();
  }

  return {
    version: 1,
    capabilities: negotiated,
    send(input) {
      return dispatchSend(input, false);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      return (connectionClosing ??= (async () => {
        closed = true;
        offSettings?.();
        recovery.close();
        for (const { controller } of starting) controller.abort();
        const stopped = Promise.all([...starting].map(({ done }) => done));
        for (const [sessionId] of sessions) {
          sessionRegistry?.unregister(sessionId, providerId);
        }
        const openSessions = [...sessions.values()];
        sessions.clear();
        const results = await Promise.allSettled(
          openSessions.map((session) => session.close()),
        );
        await stopped;
        await Promise.allSettled([...proxies].map((p) => p.close()));
        proxies.clear();
        replacements.clear();
        stops.clear();
        requests.clear();
        listeners.clear();
        const failures = results
          .filter((result) => result.status === "rejected")
          .map((result) => result.reason);
        if (failures.length) {
          throw new AggregateError(
            failures,
            "Some Antigravity sessions did not close",
          );
        }
      })());
    },
  };
}
