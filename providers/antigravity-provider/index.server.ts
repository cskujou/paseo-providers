import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerAutoCompact } from "./server/internal/auto-compact.js";
import {
  createAutoCompactSettingsStore,
  createMcpProxySettingsStore,
  createRecoverySettingsStore,
  createTitleSyncSettingsStore,
  createUsageSettingsStore,
} from "./server/internal/settings-store.js";
import { registerTitleSync } from "./server/internal/title-sync.js";
import { createAntigravityProvider } from "./server/provider.js";
import { AntigravityUsage } from "./server/usage.js";
import {
  autoCompactSettings,
  mcpLazyProxySettings,
  stallRecoverySettings,
  titleSyncSettings,
  usageQuotaSettings,
} from "./shared/settings.js";

export default function contribute(
  server: Pick<
    PluginServerContext,
    "registerProvider" | "registerUsageSource"
  > &
    Partial<Pick<PluginServerContext, "registerSettings" | "on">> & {
      addHook?: unknown;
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

  const usage = new AntigravityUsage({ settingsStore: usageSettingsStore });
  server.registerUsageSource(usage.registration());
  server.registerProvider(
    createAntigravityProvider(usage, {
      settingsStore: recoveryStore,
      mcpProxyStore,
    }),
  );

  const hasHooks =
    typeof server.addHook === "function" || typeof server.on === "function";
  const removeTitleSync = hasHooks
    ? registerTitleSync(server as PluginServerContext, titleSyncStore)
    : undefined;
  const removeAutoCompact =
    hasHooks && autoCompactStore
      ? registerAutoCompact(server as PluginServerContext, autoCompactStore)
      : undefined;

  return async () => {
    removeTitleSync?.();
    removeAutoCompact?.();
    recoveryStore?.dispose();
    mcpProxyStore?.dispose();
    usageSettingsStore?.dispose();
    autoCompactStore?.dispose();
    titleSyncStore?.dispose();
    await usage.close();
  };
}
