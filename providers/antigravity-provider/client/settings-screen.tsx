import {
  type PluginSurfaceProps,
  type SettingsState,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  AUTO_COMPACT_DEFAULTS,
  DEFAULT_THRESHOLD_TOKENS,
  DIRECT_TOOLS_MAX,
  MAX_CONTINUATIONS_MAX,
  MAX_CONTINUATIONS_MIN,
  MCP_LAZY_PROXY_DEFAULTS,
  STALL_RECOVERY_DEFAULTS,
  STALL_TIMEOUT_SECONDS_MAX,
  STALL_TIMEOUT_SECONDS_MIN,
  autoCompactSettings,
  type AutoCompactSettings,
  type LocalActivitySettings,
  type McpLazyProxySettings,
  type ParseIntResult,
  type StallRecoverySettings,
  type TitleSyncSettings,
  type autoCompactSettingsSchema,
  type localActivitySettingsSchema,
  type mcpLazyProxySettingsSchema,
  type stallRecoverySettingsSchema,
  type titleSyncSettingsSchema,
  type usageQuotaSettingsSchema,
  formatTokensCompact,
  localActivitySettings,
  mcpLazyProxySettings,
  parseDirectTools,
  parseMaxContinuations,
  parseStallTimeoutSeconds,
  parseThresholdInput,
  stallRecoverySettings,
  titleSyncSettings,
  usageQuotaSettings,
} from "../shared/settings.js";
import { messages } from "./messages.js";

function SaveErrorBanner({
  theme,
  layout,
  locale,
  title,
  error,
  reloadLabel,
  disabled,
  onReload,
}: {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  locale: string;
  title: string;
  error: string;
  reloadLabel: string;
  disabled: boolean;
  onReload(): void;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        borderRadius: 10,
        padding: layout.compact ? 12 : 14,
        gap: 6,
      }}
    >
      <Text
        accessibilityLanguage={locale}
        style={{
          color: theme.colors.statusDanger,
          fontSize: 13,
          fontWeight: "600",
        }}
      >
        {title}
      </Text>
      <Text
        accessibilityLanguage={locale}
        style={{ color: theme.colors.foreground, fontSize: 13 }}
      >
        {error}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={onReload}
        style={{
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          paddingHorizontal: 14,
          paddingVertical: 9,
          borderRadius: 8,
          alignItems: "center",
          justifyContent: "center",
          opacity: disabled ? 0.5 : 1,
        }}
      >
        <Text
          accessibilityLanguage={locale}
          style={{
            color: theme.colors.foreground,
            fontSize: 13,
            fontWeight: "500",
          }}
        >
          {reloadLabel}
        </Text>
      </Pressable>
    </View>
  );
}

interface UsageQuotaSectionProps extends PluginSurfaceProps {
  settings: SettingsState<typeof usageQuotaSettingsSchema>;
}

function UsageQuotaSection({
  theme,
  layout,
  settings,
}: UsageQuotaSectionProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();

  const footerStyle = useMemo(
    () => ({
      color: theme.colors.foregroundMuted,
      fontSize: 12,
      lineHeight: 18,
    }),
    [theme.colors.foregroundMuted],
  );

  if (settings.status === "loading") {
    return (
      <SettingsSection title={t("usageSectionTitle")}>
        <Loading />
      </SettingsSection>
    );
  }

  if (settings.status === "error") {
    return (
      <SettingsSection title={t("usageSectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("loadErrorTitle")}
            hint={settings.error}
            actionLabel={t("reloadButton")}
            disabled={settings.saving}
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    const handleResetDefaults = async () => {
      const ok = await settings.reset();
      if (ok) {
        toast.show(t("resetDefaultsToast"), { variant: "success" });
      }
    };
    return (
      <View style={{ gap: layout.compact ? 12 : 16 }}>
        <SettingsSection title={t("usageSectionTitle")}>
          <SettingsCard>
            <SettingsAction
              label={t("invalidTitle")}
              hint={`${t("invalidHint")} (${settings.error})`}
              actionLabel={t("resetDefaultsButton")}
              disabled={settings.saving}
              onPress={() => void handleResetDefaults()}
            />
            <SettingsAction
              label={t("reloadSavedLabel")}
              hint={t("reloadSavedHint")}
              actionLabel={t("reloadButton")}
              disabled={settings.saving}
              onPress={() => void settings.reload()}
            />
          </SettingsCard>
        </SettingsSection>
        {settings.saveError ? (
          <SaveErrorBanner
            theme={theme}
            layout={layout}
            locale={locale}
            title={t("resetErrorTitle")}
            error={settings.saveError}
            reloadLabel={t("reloadButton")}
            disabled={settings.saving}
            onReload={() => void settings.reload()}
          />
        ) : null}
      </View>
    );
  }

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    const ok = await settings.save({ enabled: nextEnabled }, settings.revision);
    if (ok) {
      toast.show(
        nextEnabled ? t("usageEnabledToast") : t("usageDisabledToast"),
        {
          variant: "success",
        },
      );
    }
  };

  return (
    <View style={{ gap: layout.compact ? 12 : 16 }}>
      <SettingsSection title={t("usageSectionTitle")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("usageEnableLabel")}
            hint={t("usageEnableHint")}
            value={settings.values.enabled}
            disabled={settings.saving}
            onValueChange={(next) => void handleToggleEnabled(next)}
          />
        </SettingsCard>
      </SettingsSection>

      {settings.saveError ? (
        <SaveErrorBanner
          theme={theme}
          layout={layout}
          locale={locale}
          title={t("saveErrorTitle")}
          error={settings.saveError}
          reloadLabel={t("reloadButton")}
          disabled={settings.saving}
          onReload={() => void settings.reload()}
        />
      ) : null}

      <Text accessibilityLanguage={locale} style={footerStyle}>
        {t("usageFooterNote")}
      </Text>
    </View>
  );
}

interface ReadyViewProps extends PluginSurfaceProps {
  values: StallRecoverySettings;
  revision: string;
  saving: boolean;
  saveError: string | null;
  save(values: StallRecoverySettings, revision: string): Promise<boolean>;
  reload(): Promise<void>;
}

function ReadySettingsView({
  theme,
  layout,
  values,
  revision,
  saving,
  saveError,
  save,
  reload,
}: ReadyViewProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();

  const timeoutRef = useRef<SettingsInputHandle>(null);
  const retriesRef = useRef<SettingsInputHandle>(null);

  const [timeoutDraft, setTimeoutDraft] = useState(() =>
    String(values.stallTimeoutSeconds),
  );
  const [retriesDraft, setRetriesDraft] = useState(() =>
    String(values.maxContinuations),
  );
  const [draftRevision, setDraftRevision] = useState(revision);
  const [reloadSyncTick, setReloadSyncTick] = useState(0);

  const forceSyncRef = useRef(false);
  const prevSavedRef = useRef({
    enabled: values.enabled,
    stallTimeoutSeconds: values.stallTimeoutSeconds,
    maxContinuations: values.maxContinuations,
  });

  useEffect(() => {
    const prev = prevSavedRef.current;
    const prevTimeoutStr = String(prev.stallTimeoutSeconds);
    const prevRetriesStr = String(prev.maxContinuations);
    const nextTimeoutStr = String(values.stallTimeoutSeconds);
    const nextRetriesStr = String(values.maxContinuations);
    const wasClean =
      timeoutDraft.trim() === prevTimeoutStr &&
      retriesDraft.trim() === prevRetriesStr;
    const justEnabled = !prev.enabled && values.enabled;
    const forceSync = forceSyncRef.current;

    if (forceSync || wasClean || justEnabled) {
      forceSyncRef.current = false;
      setTimeoutDraft(nextTimeoutStr);
      setRetriesDraft(nextRetriesStr);
      setDraftRevision(revision);
      timeoutRef.current?.replaceText(nextTimeoutStr);
      retriesRef.current?.replaceText(nextRetriesStr);
    }

    prevSavedRef.current = {
      enabled: values.enabled,
      stallTimeoutSeconds: values.stallTimeoutSeconds,
      maxContinuations: values.maxContinuations,
    };
  }, [
    values.enabled,
    values.stallTimeoutSeconds,
    values.maxContinuations,
    revision,
    timeoutDraft,
    retriesDraft,
    reloadSyncTick,
  ]);

  const formatValidationError = (
    result: ParseIntResult,
    min: number,
    max: number,
  ): string | null => {
    if (result.ok) return null;
    if (result.reason === "required") return t("errRequired");
    if (result.reason === "integer") return t("errInteger");
    return t("errRange", { min, max });
  };

  const timeoutParsed = useMemo(
    () => parseStallTimeoutSeconds(timeoutDraft),
    [timeoutDraft],
  );
  const retriesParsed = useMemo(
    () => parseMaxContinuations(retriesDraft),
    [retriesDraft],
  );

  const timeoutError = formatValidationError(
    timeoutParsed,
    STALL_TIMEOUT_SECONDS_MIN,
    STALL_TIMEOUT_SECONDS_MAX,
  );
  const retriesError = formatValidationError(
    retriesParsed,
    MAX_CONTINUATIONS_MIN,
    MAX_CONTINUATIONS_MAX,
  );

  const hasParamChanges =
    !timeoutParsed.ok ||
    !retriesParsed.ok ||
    timeoutParsed.value !== values.stallTimeoutSeconds ||
    retriesParsed.value !== values.maxContinuations;

  const canSaveParams =
    !saving && hasParamChanges && timeoutParsed.ok && retriesParsed.ok;
  const isDefaultParams =
    values.stallTimeoutSeconds ===
      STALL_RECOVERY_DEFAULTS.stallTimeoutSeconds &&
    values.maxContinuations === STALL_RECOVERY_DEFAULTS.maxContinuations &&
    !hasParamChanges;

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    const ok = await save({ ...values, enabled: nextEnabled }, revision);
    if (ok) {
      toast.show(nextEnabled ? t("enabledToast") : t("disabledToast"), {
        variant: "success",
      });
    }
  };

  const handleSaveParams = async () => {
    if (!timeoutParsed.ok || !retriesParsed.ok) return;
    const nextValues: StallRecoverySettings = {
      enabled: values.enabled,
      stallTimeoutSeconds: timeoutParsed.value,
      maxContinuations: retriesParsed.value,
    };
    const ok = await save(nextValues, draftRevision);
    if (ok) {
      forceSyncRef.current = true;
      setReloadSyncTick((n) => n + 1);
      toast.show(t("savedToast"), { variant: "success" });
    }
  };

  const handleResetParams = async () => {
    const nextValues: StallRecoverySettings = {
      enabled: values.enabled,
      stallTimeoutSeconds: STALL_RECOVERY_DEFAULTS.stallTimeoutSeconds,
      maxContinuations: STALL_RECOVERY_DEFAULTS.maxContinuations,
    };
    const ok = await save(nextValues, revision);
    if (ok) {
      forceSyncRef.current = true;
      setReloadSyncTick((n) => n + 1);
      toast.show(t("resetToast"), { variant: "info" });
    }
  };

  const handleReload = async () => {
    forceSyncRef.current = true;
    await reload();
    setReloadSyncTick((n) => n + 1);
  };

  const styles = useMemo(
    () => ({
      root: {
        gap: layout.compact ? 12 : 16,
      },
      actionsRow: {
        flexDirection: (layout.compact ? "column" : "row") as "column" | "row",
        gap: 8,
        marginTop: 8,
      },
      primaryButton: {
        backgroundColor: canSaveParams
          ? theme.colors.accent
          : theme.colors.surface2,
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 8,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      primaryButtonText: {
        color: canSaveParams
          ? theme.colors.accentForeground
          : theme.colors.foregroundMuted,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      secondaryButton: {
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 8,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        opacity: saving || isDefaultParams ? 0.5 : 1,
      },
      secondaryButtonText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "500" as const,
      },
      footerText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 18,
      },
    }),
    [theme, layout.compact, canSaveParams, saving, isDefaultParams],
  );

  return (
    <View style={styles.root}>
      <SettingsSection title={t("sectionTitle")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("enableLabel")}
            hint={t("enableHint")}
            value={values.enabled}
            disabled={saving}
            onValueChange={(next) => void handleToggleEnabled(next)}
          />
          {values.enabled ? (
            <SettingsInput
              ref={timeoutRef}
              label={t("timeoutLabel")}
              hint={t("timeoutHint", {
                min: STALL_TIMEOUT_SECONDS_MIN,
                max: STALL_TIMEOUT_SECONDS_MAX,
                defaultValue: STALL_RECOVERY_DEFAULTS.stallTimeoutSeconds,
              })}
              initialValue={String(values.stallTimeoutSeconds)}
              placeholder={String(STALL_RECOVERY_DEFAULTS.stallTimeoutSeconds)}
              error={timeoutError}
              disabled={saving}
              onChangeText={setTimeoutDraft}
            />
          ) : null}
          {values.enabled ? (
            <SettingsInput
              ref={retriesRef}
              label={t("retriesLabel")}
              hint={t("retriesHint", {
                min: MAX_CONTINUATIONS_MIN,
                max: MAX_CONTINUATIONS_MAX,
                defaultValue: STALL_RECOVERY_DEFAULTS.maxContinuations,
              })}
              initialValue={String(values.maxContinuations)}
              placeholder={String(STALL_RECOVERY_DEFAULTS.maxContinuations)}
              error={retriesError}
              disabled={saving}
              onChangeText={setRetriesDraft}
            />
          ) : null}
          {values.enabled ? (
            <SettingsRow label={t("actionsLabel")} hint={t("actionsHint")}>
              <View style={styles.actionsRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !canSaveParams }}
                  disabled={!canSaveParams}
                  onPress={() => void handleSaveParams()}
                  style={styles.primaryButton}
                >
                  <Text
                    accessibilityLanguage={locale}
                    style={styles.primaryButtonText}
                  >
                    {saving ? t("savingButton") : t("saveButton")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: saving || isDefaultParams }}
                  disabled={saving || isDefaultParams}
                  onPress={() => void handleResetParams()}
                  style={styles.secondaryButton}
                >
                  <Text
                    accessibilityLanguage={locale}
                    style={styles.secondaryButtonText}
                  >
                    {t("resetParamsButton")}
                  </Text>
                </Pressable>
              </View>
            </SettingsRow>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {saveError ? (
        <SaveErrorBanner
          theme={theme}
          layout={layout}
          locale={locale}
          title={t("saveErrorTitle")}
          error={saveError}
          reloadLabel={t("reloadButton")}
          disabled={saving}
          onReload={() => void handleReload()}
        />
      ) : null}

      <Text accessibilityLanguage={locale} style={styles.footerText}>
        {t("footerNote")}
      </Text>
    </View>
  );
}

interface StallRecoverySectionProps extends PluginSurfaceProps {
  settings: SettingsState<typeof stallRecoverySettingsSchema>;
}

function StallRecoverySection({
  settings,
  ...props
}: StallRecoverySectionProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();

  if (settings.status === "loading") {
    return (
      <SettingsSection title={t("sectionTitle")}>
        <Loading />
      </SettingsSection>
    );
  }

  if (settings.status === "error") {
    return (
      <SettingsSection title={t("sectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("loadErrorTitle")}
            hint={settings.error}
            actionLabel={t("reloadButton")}
            disabled={settings.saving}
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    const handleResetDefaults = async () => {
      const ok = await settings.reset();
      if (ok) {
        toast.show(t("resetDefaultsToast"), { variant: "success" });
      }
    };
    return (
      <View style={{ gap: props.layout.compact ? 12 : 16 }}>
        <SettingsSection title={t("sectionTitle")}>
          <SettingsCard>
            <SettingsAction
              label={t("invalidTitle")}
              hint={`${t("invalidHint")} (${settings.error})`}
              actionLabel={t("resetDefaultsButton")}
              disabled={settings.saving}
              onPress={() => void handleResetDefaults()}
            />
            <SettingsAction
              label={t("reloadSavedLabel")}
              hint={t("reloadSavedHint")}
              actionLabel={t("reloadButton")}
              disabled={settings.saving}
              onPress={() => void settings.reload()}
            />
          </SettingsCard>
        </SettingsSection>
        {settings.saveError ? (
          <SaveErrorBanner
            theme={props.theme}
            layout={props.layout}
            locale={locale}
            title={t("resetErrorTitle")}
            error={settings.saveError}
            reloadLabel={t("reloadButton")}
            disabled={settings.saving}
            onReload={() => void settings.reload()}
          />
        ) : null}
      </View>
    );
  }

  return (
    <ReadySettingsView
      {...props}
      values={settings.values}
      revision={settings.revision}
      saving={settings.saving}
      saveError={settings.saveError}
      save={settings.save}
      reload={settings.reload}
    />
  );
}

interface McpProxyReadyViewProps extends PluginSurfaceProps {
  values: McpLazyProxySettings;
  revision: string;
  saving: boolean;
  saveError: string | null;
  save(values: McpLazyProxySettings, revision: string): Promise<boolean>;
  reload(): Promise<void>;
}

const listText = (names: readonly string[]) => names.join(", ");

function McpProxyReadyView({
  theme,
  layout,
  values,
  revision,
  saving,
  saveError,
  save,
  reload,
}: McpProxyReadyViewProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const inputRef = useRef<SettingsInputHandle>(null);
  const savedText = listText(values.directTools);
  const [draft, setDraft] = useState(savedText);
  // A dirty draft keeps the revision it started from, so the host reports a conflict
  // instead of overwriting another client's change.
  const [draftRevision, setDraftRevision] = useState(revision);
  const [syncTick, setSyncTick] = useState(0);
  const forceSyncRef = useRef(false);
  const prevSavedRef = useRef(savedText);
  const prevEnabledRef = useRef(values.enabled);

  const parsed = useMemo(() => parseDirectTools(draft), [draft]);

  useEffect(() => {
    // Follow the saved list unless the user is in the middle of an edit. The input is
    // remounted with the saved list when the proxy is switched back on, so a draft left
    // from before must not stay behind it.
    const clean = parsed.ok && listText(parsed.value) === prevSavedRef.current;
    const justEnabled = !prevEnabledRef.current && values.enabled;
    prevEnabledRef.current = values.enabled;
    if (forceSyncRef.current || clean || justEnabled) {
      forceSyncRef.current = false;
      setDraft(savedText);
      setDraftRevision(revision);
      inputRef.current?.replaceText(savedText);
    }
    prevSavedRef.current = savedText;
  }, [savedText, revision, syncTick, values.enabled]);

  const error = parsed.ok
    ? null
    : parsed.reason === "name"
      ? t("mcpErrName", { name: parsed.name })
      : t("mcpErrCount", { max: DIRECT_TOOLS_MAX });
  const hasChanges = !parsed.ok || listText(parsed.value) !== savedText;
  const canSave = !saving && parsed.ok && hasChanges;
  const isDefault =
    !hasChanges && savedText === listText(MCP_LAZY_PROXY_DEFAULTS.directTools);

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    const ok = await save({ ...values, enabled: nextEnabled }, revision);
    if (ok) {
      toast.show(nextEnabled ? t("mcpEnabledToast") : t("mcpDisabledToast"), {
        variant: "success",
      });
    }
  };

  const saveList = async (
    directTools: string[],
    from: string,
    message: string,
    variant: "success" | "info",
  ) => {
    const ok = await save({ enabled: values.enabled, directTools }, from);
    if (ok) {
      forceSyncRef.current = true;
      setSyncTick((n) => n + 1);
      toast.show(message, { variant });
    }
  };

  const handleReload = async () => {
    forceSyncRef.current = true;
    await reload();
    setSyncTick((n) => n + 1);
  };

  const button = (primary: boolean, disabled: boolean) => ({
    backgroundColor:
      primary && !disabled
        ? theme.colors.accent
        : primary
          ? theme.colors.surface2
          : theme.colors.surface1,
    borderWidth: primary ? 0 : 1,
    borderColor: theme.colors.border,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 8,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    opacity: !primary && disabled ? 0.5 : 1,
  });

  return (
    <View style={{ gap: layout.compact ? 12 : 16 }}>
      <SettingsSection title={t("mcpSectionTitle")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("mcpEnableLabel")}
            hint={t("mcpEnableHint")}
            value={values.enabled}
            disabled={saving}
            onValueChange={(next) => void handleToggleEnabled(next)}
          />
          {values.enabled ? (
            <SettingsInput
              ref={inputRef}
              label={t("mcpDirectLabel")}
              hint={t("mcpDirectHint", { max: DIRECT_TOOLS_MAX })}
              initialValue={savedText}
              placeholder={listText(MCP_LAZY_PROXY_DEFAULTS.directTools)}
              error={error}
              disabled={saving}
              onChangeText={setDraft}
            />
          ) : null}
          {values.enabled ? (
            <SettingsRow
              label={t("mcpActionsLabel")}
              hint={t("mcpActionsHint")}
            >
              <View
                style={{
                  flexDirection: layout.compact ? "column" : "row",
                  gap: 8,
                  marginTop: 8,
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !canSave }}
                  disabled={!canSave}
                  onPress={() => {
                    if (parsed.ok)
                      void saveList(
                        parsed.value,
                        draftRevision,
                        t("mcpSavedToast"),
                        "success",
                      );
                  }}
                  style={button(true, !canSave)}
                >
                  <Text
                    accessibilityLanguage={locale}
                    style={{
                      color: canSave
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted,
                      fontSize: 13,
                      fontWeight: "600",
                    }}
                  >
                    {saving ? t("savingButton") : t("saveButton")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: saving || isDefault }}
                  disabled={saving || isDefault}
                  onPress={() =>
                    void saveList(
                      [...MCP_LAZY_PROXY_DEFAULTS.directTools],
                      revision,
                      t("mcpResetToast"),
                      "info",
                    )
                  }
                  style={button(false, saving || isDefault)}
                >
                  <Text
                    accessibilityLanguage={locale}
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 13,
                      fontWeight: "500",
                    }}
                  >
                    {t("mcpResetButton")}
                  </Text>
                </Pressable>
              </View>
            </SettingsRow>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {saveError ? (
        <SaveErrorBanner
          theme={theme}
          layout={layout}
          locale={locale}
          title={t("saveErrorTitle")}
          error={saveError}
          reloadLabel={t("reloadButton")}
          disabled={saving}
          onReload={() => void handleReload()}
        />
      ) : null}

      <Text
        accessibilityLanguage={locale}
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 18,
        }}
      >
        {t("mcpFooterNote")}
      </Text>
    </View>
  );
}

interface McpProxySectionProps extends PluginSurfaceProps {
  settings: SettingsState<typeof mcpLazyProxySettingsSchema>;
}

function McpProxySection({ settings, ...props }: McpProxySectionProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();

  if (settings.status === "loading") {
    return (
      <SettingsSection title={t("mcpSectionTitle")}>
        <Loading />
      </SettingsSection>
    );
  }

  if (settings.status === "error") {
    return (
      <SettingsSection title={t("mcpSectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("loadErrorTitle")}
            hint={settings.error}
            actionLabel={t("reloadButton")}
            disabled={settings.saving}
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    const handleResetDefaults = async () => {
      const ok = await settings.reset();
      if (ok) {
        toast.show(t("resetDefaultsToast"), { variant: "success" });
      }
    };
    return (
      <View style={{ gap: props.layout.compact ? 12 : 16 }}>
        <SettingsSection title={t("mcpSectionTitle")}>
          <SettingsCard>
            <SettingsAction
              label={t("invalidTitle")}
              hint={`${t("invalidHint")} (${settings.error})`}
              actionLabel={t("resetDefaultsButton")}
              disabled={settings.saving}
              onPress={() => void handleResetDefaults()}
            />
            <SettingsAction
              label={t("reloadSavedLabel")}
              hint={t("reloadSavedHint")}
              actionLabel={t("reloadButton")}
              disabled={settings.saving}
              onPress={() => void settings.reload()}
            />
          </SettingsCard>
        </SettingsSection>
        {settings.saveError ? (
          <SaveErrorBanner
            theme={props.theme}
            layout={props.layout}
            locale={locale}
            title={t("resetErrorTitle")}
            error={settings.saveError}
            reloadLabel={t("reloadButton")}
            disabled={settings.saving}
            onReload={() => void settings.reload()}
          />
        ) : null}
      </View>
    );
  }

  return (
    <McpProxyReadyView
      {...props}
      values={settings.values}
      revision={settings.revision}
      saving={settings.saving}
      saveError={settings.saveError}
      save={settings.save}
      reload={settings.reload}
    />
  );
}

function AutoCompactSection({
  theme,
  layout,
  settings,
}: PluginSurfaceProps & {
  settings: SettingsState<typeof autoCompactSettingsSchema>;
}) {
  const { t } = useTranslation(messages);

  if (settings.status === "loading") {
    return (
      <SettingsSection title={t("compactSectionTitle")}>
        <Loading />
      </SettingsSection>
    );
  }
  if (settings.status === "error") {
    return (
      <SettingsSection title={t("compactSectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("loadErrorTitle")}
            hint={settings.error}
            actionLabel={t("reloadButton")}
            disabled={settings.saving}
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (settings.status === "invalid") {
    return (
      <SettingsSection title={t("compactSectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("invalidTitle")}
            hint={`${t("invalidHint")} (${settings.error})`}
            actionLabel={t("resetDefaultsButton")}
            disabled={settings.saving}
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <AutoCompactReadyView
      theme={theme}
      layout={layout}
      values={settings.values}
      revision={settings.revision}
      saving={settings.saving}
      saveError={settings.saveError}
      save={settings.save}
      reload={settings.reload}
    />
  );
}

function AutoCompactReadyView({
  theme,
  layout,
  values,
  revision,
  saving,
  saveError,
  save,
  reload,
}: {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  values: AutoCompactSettings;
  revision: string;
  saving: boolean;
  saveError: string | null;
  save(values: AutoCompactSettings, revision: string): Promise<boolean>;
  reload(): Promise<void>;
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const inputRef = useRef<SettingsInputHandle>(null);
  const savedText = String(values.thresholdTokens);
  const [draft, setDraft] = useState(savedText);
  const [draftRevision, setDraftRevision] = useState(revision);

  useEffect(() => {
    setDraft(savedText);
    setDraftRevision(revision);
    inputRef.current?.replaceText(savedText);
  }, [savedText, revision, values.enabled]);

  const parsed = useMemo(() => parseThresholdInput(draft), [draft]);
  const error =
    "tokens" in parsed
      ? null
      : parsed.errorCode === "out_of_range"
        ? t("compactErrRange")
        : t("compactErrFormat");
  const canSave =
    !saving && "tokens" in parsed && parsed.tokens !== values.thresholdTokens;
  const isDefault = values.thresholdTokens === DEFAULT_THRESHOLD_TOKENS;

  const buttonStyle = (primary: boolean, disabled: boolean) => ({
    backgroundColor:
      primary && !disabled
        ? theme.colors.accent
        : primary
          ? theme.colors.surface2
          : theme.colors.surface1,
    borderWidth: primary ? 0 : 1,
    borderColor: theme.colors.border,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 8,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    opacity: !primary && disabled ? 0.5 : 1,
  });

  return (
    <View style={{ gap: layout.compact ? 12 : 16 }}>
      <SettingsSection title={t("compactSectionTitle")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("compactEnableLabel")}
            hint={t("compactEnableHint")}
            value={values.enabled}
            disabled={saving}
            onValueChange={(enabled) => {
              void save({ ...values, enabled }, revision).then((ok) => {
                if (ok) {
                  toast.show(
                    enabled
                      ? t("compactEnabledToast", {
                          threshold: formatTokensCompact(
                            values.thresholdTokens,
                          ),
                        })
                      : t("compactDisabledToast"),
                    { variant: "success" },
                  );
                }
              });
            }}
          />
          {values.enabled ? (
            <SettingsInput
              ref={inputRef}
              label={t("compactThresholdLabel")}
              hint={t("compactThresholdHint")}
              initialValue={savedText}
              placeholder={String(DEFAULT_THRESHOLD_TOKENS)}
              error={error}
              disabled={saving}
              onChangeText={setDraft}
            />
          ) : null}
          {values.enabled ? (
            <SettingsRow label={t("actionsLabel")} hint={t("actionsHint")}>
              <View
                style={{
                  flexDirection: layout.compact ? "column" : "row",
                  gap: 8,
                  marginTop: 8,
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !canSave }}
                  disabled={!canSave}
                  onPress={() => {
                    if ("tokens" in parsed) {
                      void save(
                        { ...values, thresholdTokens: parsed.tokens },
                        draftRevision,
                      ).then((ok) => {
                        if (ok) {
                          toast.show(
                            t("compactSavedToast", {
                              threshold: formatTokensCompact(parsed.tokens),
                            }),
                            { variant: "success" },
                          );
                        }
                      });
                    }
                  }}
                  style={buttonStyle(true, !canSave)}
                >
                  <Text
                    accessibilityLanguage={locale}
                    style={{
                      color: canSave
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted,
                      fontSize: 13,
                      fontWeight: "600",
                    }}
                  >
                    {saving ? t("savingButton") : t("compactSaveButton")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: saving || isDefault }}
                  disabled={saving || isDefault}
                  onPress={() => {
                    void save(
                      {
                        ...values,
                        thresholdTokens: AUTO_COMPACT_DEFAULTS.thresholdTokens,
                      },
                      revision,
                    ).then((ok) => {
                      if (ok)
                        toast.show(t("compactResetToast"), { variant: "info" });
                    });
                  }}
                  style={buttonStyle(false, saving || isDefault)}
                >
                  <Text
                    accessibilityLanguage={locale}
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 13,
                      fontWeight: "500",
                    }}
                  >
                    {t("compactResetButton")}
                  </Text>
                </Pressable>
              </View>
            </SettingsRow>
          ) : null}
        </SettingsCard>
      </SettingsSection>
      {saveError ? (
        <SaveErrorBanner
          theme={theme}
          layout={layout}
          locale={locale}
          title={t("saveErrorTitle")}
          error={saveError}
          reloadLabel={t("reloadButton")}
          disabled={saving}
          onReload={() => void reload()}
        />
      ) : null}
      <Text
        accessibilityLanguage={locale}
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 18,
        }}
      >
        {t("compactFooterNote")}
      </Text>
    </View>
  );
}

function TitleSyncSection({
  theme,
  layout,
  settings,
}: PluginSurfaceProps & {
  settings: SettingsState<typeof titleSyncSettingsSchema>;
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();

  if (settings.status === "loading") {
    return (
      <SettingsSection title={t("titleSyncSectionTitle")}>
        <Loading />
      </SettingsSection>
    );
  }
  if (settings.status === "error") {
    return (
      <SettingsSection title={t("titleSyncSectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("loadErrorTitle")}
            hint={settings.error}
            actionLabel={t("reloadButton")}
            disabled={settings.saving}
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (settings.status === "invalid") {
    return (
      <SettingsSection title={t("titleSyncSectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("invalidTitle")}
            hint={`${t("invalidHint")} (${settings.error})`}
            actionLabel={t("resetDefaultsButton")}
            disabled={settings.saving}
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <View style={{ gap: layout.compact ? 12 : 16 }}>
      <SettingsSection title={t("titleSyncSectionTitle")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("titleSyncEnableLabel")}
            hint={t("titleSyncEnableHint")}
            value={settings.values.enabled}
            disabled={settings.saving}
            onValueChange={(nextEnabled: TitleSyncSettings["enabled"]) => {
              void settings
                .save({ enabled: nextEnabled }, settings.revision)
                .then((ok) => {
                  if (ok) {
                    toast.show(
                      nextEnabled
                        ? t("titleSyncEnabledToast")
                        : t("titleSyncDisabledToast"),
                      { variant: "success" },
                    );
                  }
                });
            }}
          />
        </SettingsCard>
      </SettingsSection>
      {settings.saveError ? (
        <SaveErrorBanner
          theme={theme}
          layout={layout}
          locale={locale}
          title={t("saveErrorTitle")}
          error={settings.saveError}
          reloadLabel={t("reloadButton")}
          disabled={settings.saving}
          onReload={() => void settings.reload()}
        />
      ) : null}
      <Text
        accessibilityLanguage={locale}
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 18,
        }}
      >
        {t("titleSyncFooterNote")}
      </Text>
    </View>
  );
}

function LocalActivitySection({
  theme,
  layout,
  settings,
}: PluginSurfaceProps & {
  settings: SettingsState<typeof localActivitySettingsSchema>;
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();

  if (settings.status === "loading") {
    return (
      <SettingsSection title={t("localActivitySectionTitle")}>
        <Loading />
      </SettingsSection>
    );
  }
  if (settings.status === "error") {
    return (
      <SettingsSection title={t("localActivitySectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("loadErrorTitle")}
            hint={settings.error}
            actionLabel={t("reloadButton")}
            disabled={settings.saving}
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (settings.status === "invalid") {
    return (
      <SettingsSection title={t("localActivitySectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("invalidTitle")}
            hint={`${t("invalidHint")} (${settings.error})`}
            actionLabel={t("resetDefaultsButton")}
            disabled={settings.saving}
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <View style={{ gap: layout.compact ? 12 : 16 }}>
      <SettingsSection title={t("localActivitySectionTitle")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("localActivityEnableLabel")}
            hint={t("localActivityEnableHint")}
            value={settings.values.enabled}
            disabled={settings.saving}
            onValueChange={(nextEnabled: LocalActivitySettings["enabled"]) => {
              void settings
                .save({ enabled: nextEnabled }, settings.revision)
                .then((ok) => {
                  if (ok) {
                    toast.show(
                      nextEnabled
                        ? t("localActivityEnabledToast")
                        : t("localActivityDisabledToast"),
                      { variant: "success" },
                    );
                  }
                });
            }}
          />
        </SettingsCard>
      </SettingsSection>
      {settings.saveError ? (
        <SaveErrorBanner
          theme={theme}
          layout={layout}
          locale={locale}
          title={t("saveErrorTitle")}
          error={settings.saveError}
          reloadLabel={t("reloadButton")}
          disabled={settings.saving}
          onReload={() => void settings.reload()}
        />
      ) : null}
      <Text
        accessibilityLanguage={locale}
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 18,
        }}
      >
        {t("localActivityFooterNote")}
      </Text>
    </View>
  );
}

export function PluginSettingsScreen(props: PluginSurfaceProps) {
  const usageSettings = useSettings(usageQuotaSettings);
  const recoverySettings = useSettings(stallRecoverySettings);
  const mcpProxySettings = useSettings(mcpLazyProxySettings);
  const localActivity = useSettings(localActivitySettings);
  const compactSettings = useSettings(autoCompactSettings);
  const titleSync = useSettings(titleSyncSettings);

  if (
    usageSettings.status === "loading" &&
    recoverySettings.status === "loading" &&
    mcpProxySettings.status === "loading" &&
    localActivity.status === "loading" &&
    compactSettings.status === "loading" &&
    titleSync.status === "loading"
  ) {
    return <Loading />;
  }

  return (
    <View style={{ gap: props.layout.compact ? 16 : 24 }}>
      <UsageQuotaSection {...props} settings={usageSettings} />
      <StallRecoverySection {...props} settings={recoverySettings} />
      <McpProxySection {...props} settings={mcpProxySettings} />
      <LocalActivitySection {...props} settings={localActivity} />
      <AutoCompactSection {...props} settings={compactSettings} />
      <TitleSyncSection {...props} settings={titleSync} />
    </View>
  );
}

export const StallRecoverySettingsScreen = PluginSettingsScreen;
