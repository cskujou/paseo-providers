import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import {
  CUSTOM_PREFIX,
  DEFAULT_PROVIDER_ID,
  isOwnedProviderId,
} from "../../shared/provider-id.js";

export { CUSTOM_PREFIX, DEFAULT_PROVIDER_ID, isOwnedProviderId };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Paseo snapshots registrations synchronously on startup. Its settings API is
// async and cannot supply IDs and labels in time. Leave launch resolution to the host.
export function configuredProviders(
  home = process.env.PASEO_HOME ?? "~/.paseo",
): Map<string, string | undefined> {
  // Always register the main provider first, even without a usable config.
  const providers = new Map<string, string | undefined>([
    [DEFAULT_PROVIDER_ID, undefined],
  ]);
  const directory =
    home === "~" || home.startsWith("~/")
      ? join(homedir(), home.slice(2))
      : resolve(home);
  let config: unknown;
  try {
    const raw = readFileSync(resolve(directory, "config.json"), "utf8");
    config = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (error) {
    // JSON errors may include excerpts containing credentials.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(
        "Antigravity: cannot read Paseo configuration; only the main provider is registered.",
      );
    }
    return providers;
  }
  if (
    !record(config) ||
    !record(config.agents) ||
    !record(config.agents.providers)
  ) {
    return providers;
  }
  const entries = config.agents.providers;
  for (const id of Object.keys(entries).filter(isOwnedProviderId).sort()) {
    const entry = entries[id];
    if (
      !record(entry) ||
      Object.hasOwn(entry, "extends") ||
      entry.enabled === false
    ) {
      continue;
    }
    providers.set(
      id,
      typeof entry.label === "string"
        ? entry.label.trim() || undefined
        : undefined,
    );
  }
  return providers;
}
