import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const USAGE_QUOTA_DEFAULTS = {
  enabled: true,
} as const;

export const usageQuotaSettingsSchema = z.object({
  enabled: z.boolean().default(USAGE_QUOTA_DEFAULTS.enabled),
});

export type UsageQuotaSettings = z.output<typeof usageQuotaSettingsSchema>;

export const usageQuotaSettings = defineSettings({
  id: "usage-quota",
  scope: "host",
  version: 1,
  schema: usageQuotaSettingsSchema,
});

export const STALL_RECOVERY_DEFAULTS = {
  enabled: false,
  stallTimeoutSeconds: 300,
  maxContinuations: 3,
} as const;

export const STALL_TIMEOUT_SECONDS_MIN = 10;
export const STALL_TIMEOUT_SECONDS_MAX = 3600;
export const MAX_CONTINUATIONS_MIN = 0;
export const MAX_CONTINUATIONS_MAX = 10;

export const stallRecoverySettingsSchema = z.object({
  enabled: z.boolean().default(STALL_RECOVERY_DEFAULTS.enabled),
  stallTimeoutSeconds: z
    .number()
    .int()
    .min(STALL_TIMEOUT_SECONDS_MIN)
    .max(STALL_TIMEOUT_SECONDS_MAX)
    .default(STALL_RECOVERY_DEFAULTS.stallTimeoutSeconds),
  maxContinuations: z
    .number()
    .int()
    .min(MAX_CONTINUATIONS_MIN)
    .max(MAX_CONTINUATIONS_MAX)
    .default(STALL_RECOVERY_DEFAULTS.maxContinuations),
});

export type StallRecoverySettings = z.output<
  typeof stallRecoverySettingsSchema
>;

export const stallRecoverySettings = defineSettings({
  id: "stall-recovery",
  scope: "host",
  version: 1,
  schema: stallRecoverySettingsSchema,
});

// Paseo's own orchestration tools only. A tool contributed by another plugin is never
// assumed here; users add those themselves. Names missing from a session are skipped.
export const MCP_LAZY_PROXY_DEFAULTS = {
  enabled: false,
  directTools: [
    "rename_workspace",
    "create_agent",
    "send_agent_prompt",
    "get_agent_status",
    "list_profiles",
    "get_agent_activity",
    "list_agents",
    "create_workspace",
  ],
} as const;

export const DIRECT_TOOLS_MAX = 32;
// Must match the tool names `tool_call` accepts (`TOOL_NAME` in server/mcp-tools.ts),
// so any tool reachable through the proxy can also be listed directly.
export const DIRECT_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/u;

export const mcpLazyProxySettingsSchema = z.object({
  enabled: z.boolean().default(MCP_LAZY_PROXY_DEFAULTS.enabled),
  directTools: z
    .array(z.string().regex(DIRECT_TOOL_NAME))
    .max(DIRECT_TOOLS_MAX)
    .default([...MCP_LAZY_PROXY_DEFAULTS.directTools]),
});

export type McpLazyProxySettings = z.output<typeof mcpLazyProxySettingsSchema>;

export const mcpLazyProxySettings = defineSettings({
  id: "mcp-lazy-proxy",
  scope: "host",
  version: 1,
  schema: mcpLazyProxySettingsSchema,
});

export type ParseDirectToolsResult =
  | { ok: true; value: string[] }
  | { ok: false; reason: "name"; name: string }
  | { ok: false; reason: "count" };

/** Names separated by commas or whitespace. Duplicates collapse; order is kept. */
export function parseDirectTools(raw: string): ParseDirectToolsResult {
  const names = [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
  const invalid = names.find((name) => !DIRECT_TOOL_NAME.test(name));
  if (invalid !== undefined)
    return { ok: false, reason: "name", name: invalid };
  if (names.length > DIRECT_TOOLS_MAX) return { ok: false, reason: "count" };
  return { ok: true, value: names };
}

export type ParseIntResult =
  | { ok: true; value: number }
  | { ok: false; reason: "required" | "integer" | "range" };

export function parseStrictInt(
  raw: string,
  min: number,
  max: number,
): ParseIntResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "required" };
  if (!/^-?\d+$/.test(trimmed)) return { ok: false, reason: "integer" };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { ok: false, reason: "range" };
  }
  return { ok: true, value };
}

export function parseStallTimeoutSeconds(raw: string): ParseIntResult {
  return parseStrictInt(
    raw,
    STALL_TIMEOUT_SECONDS_MIN,
    STALL_TIMEOUT_SECONDS_MAX,
  );
}

export function parseMaxContinuations(raw: string): ParseIntResult {
  return parseStrictInt(raw, MAX_CONTINUATIONS_MIN, MAX_CONTINUATIONS_MAX);
}

export const TITLE_SYNC_DEFAULTS = {
  enabled: true,
} as const;

export const titleSyncSettingsSchema = z.object({
  enabled: z.boolean().default(TITLE_SYNC_DEFAULTS.enabled),
});

export type TitleSyncSettings = z.output<typeof titleSyncSettingsSchema>;

export const titleSyncSettings = defineSettings({
  id: "title-sync",
  scope: "host",
  version: 1,
  schema: titleSyncSettingsSchema,
});

export const LOCAL_ACTIVITY_DEFAULTS = {
  enabled: false,
} as const;

export const localActivitySettingsSchema = z.object({
  enabled: z.boolean().default(LOCAL_ACTIVITY_DEFAULTS.enabled),
});

export type LocalActivitySettings = z.output<
  typeof localActivitySettingsSchema
>;

export const localActivitySettings = defineSettings({
  id: "local-activity",
  scope: "host",
  version: 1,
  schema: localActivitySettingsSchema,
});

export const MIN_THRESHOLD_TOKENS = 50_000;
export const MAX_THRESHOLD_TOKENS = 1_000_000;
export const DEFAULT_THRESHOLD_TOKENS = 272_000;
export const AGY_CONTEXT_WINDOW_TOKENS = 1_048_576;

export const THRESHOLD_PRESETS = [
  { id: "128k", tokens: 128_000, shortLabel: "128K" },
  { id: "200k", tokens: 200_000, shortLabel: "200K" },
  { id: "250k", tokens: 250_000, shortLabel: "250K" },
  { id: "272k", tokens: 272_000, shortLabel: "272K" },
  { id: "400k", tokens: 400_000, shortLabel: "400K" },
  { id: "512k", tokens: 512_000, shortLabel: "512K" },
] as const;

export const AUTO_COMPACT_DEFAULTS = {
  enabled: false,
  thresholdTokens: DEFAULT_THRESHOLD_TOKENS,
  cooldownMs: 90_000,
  endOfTurnPrompt: "",
} as const;

export const autoCompactSettingsSchema = z.object({
  enabled: z.boolean().default(AUTO_COMPACT_DEFAULTS.enabled),
  thresholdTokens: z
    .number()
    .int()
    .min(MIN_THRESHOLD_TOKENS)
    .max(MAX_THRESHOLD_TOKENS)
    .default(AUTO_COMPACT_DEFAULTS.thresholdTokens),
  cooldownMs: z
    .number()
    .int()
    .min(10_000)
    .max(600_000)
    .default(AUTO_COMPACT_DEFAULTS.cooldownMs),
  endOfTurnPrompt: z.string().default(AUTO_COMPACT_DEFAULTS.endOfTurnPrompt),
});

export type AutoCompactSettings = z.output<typeof autoCompactSettingsSchema>;

export const autoCompactSettings = defineSettings({
  id: "auto-compact",
  scope: "host",
  version: 1,
  schema: autoCompactSettingsSchema,
});

export function buildCompactCommand(prompt: string, fallback = ""): string {
  const chosen = prompt.trim() || fallback.trim();
  if (!chosen) return "/compact";
  const body = chosen.replace(/^(?:\/compact(?=\s|$)\s*)+/i, "").trim();
  return body ? `/compact ${body}` : "/compact";
}

export function formatTokensCompact(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  const k = tokens / 1_000;
  return `${Number.isInteger(k) ? k : k.toFixed(1).replace(/\.0$/, "")}K`;
}

export type ThresholdParseErrorCode =
  "empty" | "invalid_format" | "out_of_range";

export function parseThresholdInput(
  raw: string,
): { tokens: number } | { errorCode: ThresholdParseErrorCode } {
  const cleaned = raw
    .trim()
    .replace(/[,\s_]/g, "")
    .toLowerCase();
  if (!cleaned) {
    return { errorCode: "empty" };
  }
  const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(cleaned);
  if (!match) {
    return { errorCode: "invalid_format" };
  }
  const num = Number(match[1]);
  const unit = match[2];
  const multiplier = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
  const tokens = Math.round(num * multiplier);
  if (
    !Number.isFinite(tokens) ||
    tokens < MIN_THRESHOLD_TOKENS ||
    tokens > MAX_THRESHOLD_TOKENS
  ) {
    return { errorCode: "out_of_range" };
  }
  return { tokens };
}
