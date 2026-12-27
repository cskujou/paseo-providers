import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerAutoCompact } from "./server/internal/auto-compact.js";
import {
  configuredProviders,
  CUSTOM_PREFIX,
  DEFAULT_PROVIDER_ID,
} from "./server/internal/provider-config.js";
import { SessionRegistry } from "./server/internal/session-registry.js";
import {
  createAutoCompactSettingsStore,
  createLocalActivitySettingsStore,
  createMcpProxySettingsStore,
  createRecoverySettingsStore,
  createTitleSyncSettingsStore,
  createUsageSettingsStore,
} from "./server/internal/settings-store.js";
import {
  createSwarmWatchHandler,
  type PluginSubscriptionContext,
} from "./server/internal/swarm-subscription.js";
import { registerTitleSync } from "./server/internal/title-sync.js";
import { createAntigravityProvider } from "./server/provider.js";
import { AntigravityUsage } from "./server/usage.js";
import {
  autoCompactSettings,
  localActivitySettings,
  mcpLazyProxySettings,
  stallRecoverySettings,
  titleSyncSettings,
  usageQuotaSettings,
} from "./shared/settings.js";
import {
  swarmWatch,
  type PluginSubscriptionContract,
  type SwarmWatchEvent,
} from "./shared/swarm.js";

type SubscriptionServerHandle = (
  contract: PluginSubscriptionContract,
  handler: (
    input: { agentId: string },
    context: PluginSubscriptionContext<SwarmWatchEvent>,
  ) => Promise<void>,
) => (() => void) | void;

export default function contribute(
  server: Pick<
    PluginServerContext,
    "registerProvider" | "registerUsageSource"
  > &
    Partial<Pick<PluginServerContext, "registerSettings" | "on">> & {
      addHook?: unknown;
      handle?: SubscriptionServerHandle;
    },
) {
  const hasSettings = typeof server.registerSettings === "function";
  const usageSettingsStore = hasSettings
    ? createUsageSettingsStore(server.registerSettings!(usageQuotaSettings))
    : undefined;
  const recoveryStore = hasSettings
    ? createRecoverySettingsStore(
        server.registerSettings!(stallRecoverySettings),
      )
    : undefined;
  const mcpProxyStore = hasSettings
    ? createMcpProxySettingsStore(
        server.registerSettings!(mcpLazyProxySettings),
      )
    : undefined;
  const autoCompactStore = hasSettings
    ? createAutoCompactSettingsStore(
        server.registerSettings!(autoCompactSettings),
      )
    : undefined;
  const titleSyncStore = hasSettings
    ? createTitleSyncSettingsStore(server.registerSettings!(titleSyncSettings))
    : undefined;
  const localActivityStore = hasSettings
    ? createLocalActivitySettingsStore(
        server.registerSettings!(localActivitySettings),
      )
    : undefined;

  const sessionRegistry = new SessionRegistry();
  const usages: AntigravityUsage[] = [];

  for (const [id, configuredLabel] of configuredProviders()) {
    const custom = id !== DEFAULT_PROVIDER_ID;
    const label =
      configuredLabel ??
      (custom
        ? `Antigravity (${id.slice(CUSTOM_PREFIX.length)})`
        : "Antigravity");
    const usage = new AntigravityUsage({ settingsStore: usageSettingsStore });
    usages.push(usage);
    server.registerUsageSource(usage.registration({ id, label }));
    server.registerProvider(
      createAntigravityProvider(usage, {
        id,
        label,
        ...(custom
          ? {
              description:
                "Additional Antigravity provider configured in Paseo config.json.",
              requiresConfiguration: true,
            }
          : {}),
        settingsStore: recoveryStore,
        mcpProxyStore,
        sessionRegistry,
      }),
    );
  }

  const removeSwarmWatch =
    typeof server.handle === "function"
      ? server.handle(
          swarmWatch,
          createSwarmWatchHandler({
            registry: sessionRegistry,
            isEnabled: () => localActivityStore?.get().enabled ?? false,
            onEnabledChange: localActivityStore
              ? (listener) => localActivityStore.onChange(() => listener())
              : undefined,
          }),
        )
      : undefined;

  const hasHooks =
    typeof server.addHook === "function" || typeof server.on === "function";
  const removeTitleSync = hasHooks
    ? registerTitleSync(
        server as unknown as PluginServerContext,
        titleSyncStore,
      )
    : undefined;
  const removeAutoCompact =
    hasHooks && autoCompactStore
      ? registerAutoCompact(
          server as unknown as PluginServerContext,
          autoCompactStore,
        )
      : undefined;

  return async () => {
    removeSwarmWatch?.();
    removeTitleSync?.();
    removeAutoCompact?.();
    sessionRegistry.clear();
    recoveryStore?.dispose();
    mcpProxyStore?.dispose();
    localActivityStore?.dispose();
    usageSettingsStore?.dispose();
    autoCompactStore?.dispose();
    titleSyncStore?.dispose();
    await Promise.allSettled(usages.map((usage) => usage.close()));
  };
}
