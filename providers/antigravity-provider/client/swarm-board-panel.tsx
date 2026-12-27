import * as PluginClient from "@getpaseo/plugin/client";
import {
  type PluginSurfaceProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import * as PluginUi from "@getpaseo/plugin/client/ui";
import { Loading } from "@getpaseo/plugin/client/ui";
import { type ComponentType, useEffect, useMemo, useState } from "react";
import {
  Pressable,
  ScrollView as RNScrollView,
  type ScrollViewProps,
  Text,
  View,
} from "react-native";
import type { ZodType, input as ZodInput } from "zod";
import {
  isKilledMember,
  type PluginSubscriptionContract,
  type SwarmMemberPhase,
  type SwarmSubagentSummary,
  type SwarmWatchEvent,
} from "../shared/swarm.js";
import { messages } from "./messages.js";

type PluginTheme = PluginSurfaceProps["theme"];
type WireInput<Value> = Value extends Uint8Array ? Uint8Array : Value;

export type SubscriptionState =
  | { status: "connecting" }
  | { status: "open" }
  | { status: "closed" }
  | { status: "error"; error: { message: string } };

export type UseSubscriptionHook = <
  InputSchema extends ZodType,
  EventSchema extends ZodType,
>(
  contract: PluginSubscriptionContract<InputSchema, EventSchema>,
  input: WireInput<ZodInput<InputSchema>>,
  onEvent: (event: unknown) => void,
) => SubscriptionState;

function readOptionalExport<T>(namespace: object, name: string): T | undefined {
  const value = (namespace as Readonly<Record<string, unknown>>)[name];
  return typeof value === "function" ? (value as T) : undefined;
}

const ScrollContainer: ComponentType<ScrollViewProps> =
  readOptionalExport<ComponentType<ScrollViewProps>>(PluginUi, "ScrollView") ??
  RNScrollView;

export interface SwarmBoardViewProps {
  theme: PluginTheme;
  layout: PluginSurfaceProps["layout"];
  event?: SwarmWatchEvent | null;
  errorMessage?: string | null;
  loading?: boolean;
}

export interface SwarmPanelInputContext {
  workspaceId: string;
  agentId?: string;
}

export interface SwarmBoardPanelOptions<
  InputSchema extends ZodType = ZodType,
  EventSchema extends ZodType = ZodType,
> {
  contract: PluginSubscriptionContract<InputSchema, EventSchema>;
  useSubscriptionHook?: UseSubscriptionHook;
  mapInput?: (
    context: SwarmPanelInputContext,
  ) => WireInput<ZodInput<InputSchema>>;
}

export interface SwarmPanelComponentProps extends PluginSurfaceProps {
  workspaceId: string;
  agentId?: string;
  params?: { readonly agentId?: string };
}

const PHASE_LABEL_KEYS = {
  working: "swarmPhaseWorking",
  waiting: "swarmPhaseWaiting",
  stopped: "swarmPhaseStopped",
  killed: "swarmPhaseKilled",
  unknown: "swarmPhaseUnknown",
} as const satisfies Record<SwarmMemberPhase, string>;

const SUBAGENT_LABEL_KEYS = {
  running: "swarmSubagentRunning",
  idle: "swarmSubagentIdle",
  closed: "swarmSubagentClosed",
} as const satisfies Record<SwarmSubagentSummary["status"], string>;

function phaseColor(theme: PluginTheme, phase: SwarmMemberPhase): string {
  switch (phase) {
    case "working":
      return theme.colors.statusSuccess;
    case "waiting":
      return theme.colors.statusWarning;
    case "killed":
      return theme.colors.statusDanger;
    case "stopped":
    case "unknown":
      return theme.colors.foregroundMuted;
  }
}

function subagentStatusColor(
  theme: PluginTheme,
  status: SwarmSubagentSummary["status"],
): string {
  switch (status) {
    case "running":
      return theme.colors.statusSuccess;
    case "idle":
      return theme.colors.statusWarning;
    case "closed":
      return theme.colors.foregroundMuted;
  }
}

export function formatBoardTime(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return trimmed;
  const date = new Date(parsed);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function clipText(raw: string, maxChars = 160): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

function StatusBadge({
  label,
  color,
  theme,
  locale,
}: {
  label: string;
  color: string;
  theme: PluginTheme;
  locale: string;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: color,
        borderRadius: 999,
        paddingHorizontal: 8,
        paddingVertical: 2,
      }}
    >
      <Text
        accessibilityLanguage={locale}
        style={{ color, fontSize: 11, fontWeight: "600" }}
      >
        {label}
      </Text>
    </View>
  );
}

function SectionHeading({
  title,
  trailing,
  theme,
  locale,
}: {
  title: string;
  trailing?: string;
  theme: PluginTheme;
  locale: string;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
      }}
    >
      <Text
        accessibilityLanguage={locale}
        style={{
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "600",
        }}
      >
        {title}
      </Text>
      {trailing ? (
        <Text
          accessibilityLanguage={locale}
          style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
        >
          {trailing}
        </Text>
      ) : null}
    </View>
  );
}

function StateCard({
  theme,
  layout,
  locale,
  title,
  hint,
  danger,
}: {
  theme: PluginTheme;
  layout: PluginSurfaceProps["layout"];
  locale: string;
  title: string;
  hint: string;
  danger?: boolean;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: danger ? theme.colors.statusDanger : theme.colors.border,
        borderRadius: 10,
        padding: layout.compact ? 12 : 14,
        gap: 6,
      }}
    >
      <Text
        accessibilityLanguage={locale}
        style={{
          color: danger ? theme.colors.statusDanger : theme.colors.foreground,
          fontSize: 13,
          fontWeight: "600",
        }}
      >
        {title}
      </Text>
      <Text
        accessibilityLanguage={locale}
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 13,
          lineHeight: 18,
        }}
      >
        {hint}
      </Text>
    </View>
  );
}

export function SwarmBoardView({
  theme,
  layout,
  event,
  errorMessage,
  loading,
}: SwarmBoardViewProps) {
  const { t, locale } = useTranslation(messages);
  const [agentFilter, setAgentFilter] = useState<string>("all");
  const [newestFirst, setNewestFirst] = useState<boolean>(true);

  const snapshot = event?.status === "active" ? event.snapshot : null;

  const filterAgents = useMemo(() => {
    if (!snapshot) return [];
    const seen = new Set<string>();
    for (const member of snapshot.members) {
      if (member.name) seen.add(member.name);
    }
    for (const post of snapshot.board) {
      if (post.agent) seen.add(post.agent);
    }
    return [...seen];
  }, [snapshot]);

  const activeFilter =
    agentFilter !== "all" && filterAgents.includes(agentFilter)
      ? agentFilter
      : "all";

  const visiblePosts = useMemo(() => {
    if (!snapshot) return [];
    const filtered =
      activeFilter === "all"
        ? snapshot.board
        : snapshot.board.filter((post) => post.agent === activeFilter);
    return [...filtered].sort((a, b) =>
      newestFirst ? b.seq - a.seq : a.seq - b.seq,
    );
  }, [snapshot, activeFilter, newestFirst]);

  if (errorMessage) {
    return (
      <StateCard
        theme={theme}
        layout={layout}
        locale={locale}
        title={t("swarmErrorTitle")}
        hint={errorMessage}
        danger
      />
    );
  }

  if (loading || !event) {
    return <Loading />;
  }

  if (event.status === "disabled") {
    return (
      <StateCard
        theme={theme}
        layout={layout}
        locale={locale}
        title={t("swarmDisabledTitle")}
        hint={t("swarmDisabledHint")}
      />
    );
  }

  if (event.status === "inactive") {
    return (
      <StateCard
        theme={theme}
        layout={layout}
        locale={locale}
        title={t("swarmInactiveTitle")}
        hint={t("swarmInactiveHint")}
      />
    );
  }

  const activeSnapshot = event.snapshot;
  const liveMembers = activeSnapshot.members.filter((m) => !isKilledMember(m));
  const workingMembers = liveMembers.filter(
    (m) => m.phase === "working",
  ).length;
  const runningSubagents = activeSnapshot.subagents.filter(
    (s) => s.status === "running",
  ).length;
  const pad = layout.compact ? 12 : 14;
  const gap = layout.compact ? 12 : 16;

  const cardStyle = {
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 10,
    padding: pad,
    gap: layout.compact ? 8 : 10,
  };

  const itemStyle = {
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 8,
    padding: layout.compact ? 10 : 12,
    gap: 6,
  };

  return (
    <ScrollContainer contentContainerStyle={{ padding: pad, gap }}>
      {/* Header */}
      <View style={cardStyle}>
        <View
          style={{
            flexDirection: layout.compact ? "column" : "row",
            alignItems: layout.compact ? "flex-start" : "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ gap: 2, flexShrink: 1 }}>
            <Text
              accessibilityLanguage={locale}
              style={{
                color: theme.colors.foreground,
                fontSize: 15,
                fontWeight: "600",
              }}
            >
              {activeSnapshot.title || t("swarmPanelTitle")}
            </Text>
            {activeSnapshot.backend ? (
              <Text
                accessibilityLanguage={locale}
                style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
              >
                {activeSnapshot.backend}
              </Text>
            ) : null}
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {activeSnapshot.members.length > 0 ? (
              <StatusBadge
                label={`${t("swarmPillLabel")} ${t("swarmPillWorking", {
                  active: workingMembers,
                  total: liveMembers.length,
                })}`}
                color={
                  workingMembers > 0
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted
                }
                theme={theme}
                locale={locale}
              />
            ) : null}
            {activeSnapshot.subagents.length > 0 ? (
              <StatusBadge
                label={`${t("swarmSubagentsPillLabel")} ${t(
                  "swarmPillWorking",
                  {
                    active: runningSubagents,
                    total: activeSnapshot.subagents.length,
                  },
                )}`}
                color={
                  runningSubagents > 0
                    ? theme.colors.statusSuccess
                    : theme.colors.foregroundMuted
                }
                theme={theme}
                locale={locale}
              />
            ) : null}
          </View>
        </View>
      </View>

      {/* Goal & Plan */}
      {activeSnapshot.plan ? (
        <View style={cardStyle}>
          <SectionHeading
            title={t("swarmGoalSection")}
            theme={theme}
            locale={locale}
          />
          <View style={{ gap: 4 }}>
            <Text
              accessibilityLanguage={locale}
              style={{
                color: theme.colors.foreground,
                fontSize: 14,
                fontWeight: "600",
              }}
            >
              {activeSnapshot.plan.goal.title}
            </Text>
            {activeSnapshot.plan.goal.line ? (
              <Text
                accessibilityLanguage={locale}
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 13,
                  lineHeight: 18,
                }}
              >
                {activeSnapshot.plan.goal.line}
              </Text>
            ) : null}
          </View>
          {activeSnapshot.plan.threads.length > 0 ? (
            <View style={{ gap: 8 }}>
              <Text
                accessibilityLanguage={locale}
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {t("swarmThreadsSection")}
              </Text>
              <View style={{ gap: 8 }}>
                {activeSnapshot.plan.threads.map((thread) => (
                  <View key={thread.id} style={itemStyle}>
                    <Text
                      accessibilityLanguage={locale}
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 13,
                        fontWeight: "600",
                      }}
                    >
                      {thread.title}
                    </Text>
                    {thread.goal ? (
                      <Text
                        accessibilityLanguage={locale}
                        style={{
                          color: theme.colors.foregroundMuted,
                          fontSize: 12,
                          lineHeight: 17,
                        }}
                      >
                        {thread.goal}
                      </Text>
                    ) : null}
                    {thread.tasks.length > 0 ? (
                      <View
                        style={{
                          flexDirection: "row",
                          flexWrap: "wrap",
                          gap: 6,
                        }}
                      >
                        {thread.tasks.map((taskKey) => {
                          const taskText =
                            activeSnapshot.plan?.tasks[taskKey] ?? taskKey;
                          return (
                            <View
                              key={taskKey}
                              style={{
                                backgroundColor: theme.colors.surface2,
                                borderRadius: 6,
                                paddingHorizontal: 8,
                                paddingVertical: 3,
                              }}
                            >
                              <Text
                                accessibilityLanguage={locale}
                                style={{
                                  color: theme.colors.foreground,
                                  fontSize: 11,
                                }}
                              >
                                {taskText}
                              </Text>
                            </View>
                          );
                        })}
                      </View>
                    ) : null}
                  </View>
                ))}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Members */}
      {activeSnapshot.members.length > 0 ? (
        <View style={cardStyle}>
          <SectionHeading
            title={t("swarmMembersSection")}
            trailing={`${workingMembers}/${liveMembers.length}`}
            theme={theme}
            locale={locale}
          />
          <View style={{ gap: 8 }}>
            {activeSnapshot.members.map((member) => {
              const metaParts: string[] = [];
              if (member.role) metaParts.push(member.role);
              if (member.model) metaParts.push(member.model);
              if (member.workspaceMode) metaParts.push(member.workspaceMode);
              if (member.lastReadSeq !== undefined)
                metaParts.push(`#${member.lastReadSeq}`);
              return (
                <View
                  key={`${member.name}:${member.conversationId}`}
                  style={{
                    ...itemStyle,
                    opacity: isKilledMember(member) ? 0.65 : 1,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <Text
                      accessibilityLanguage={locale}
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 13,
                        fontWeight: "600",
                      }}
                    >
                      {member.name}
                    </Text>
                    <StatusBadge
                      label={t(PHASE_LABEL_KEYS[member.phase])}
                      color={phaseColor(theme, member.phase)}
                      theme={theme}
                      locale={locale}
                    />
                  </View>
                  {metaParts.length > 0 ? (
                    <Text
                      accessibilityLanguage={locale}
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                      }}
                    >
                      {metaParts.join(" · ")}
                    </Text>
                  ) : null}
                  {member.task ? (
                    <Text
                      accessibilityLanguage={locale}
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 12,
                        lineHeight: 17,
                      }}
                    >
                      {member.task}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* Teamwork Subagents */}
      {activeSnapshot.subagents.length > 0 ? (
        <View style={cardStyle}>
          <SectionHeading
            title={t("swarmSubagentsSection")}
            trailing={`${runningSubagents}/${activeSnapshot.subagents.length}`}
            theme={theme}
            locale={locale}
          />
          <View style={{ gap: 8 }}>
            {activeSnapshot.subagents.map((subagent) => {
              const title =
                subagent.role || subagent.typeName || subagent.conversationId;
              return (
                <View key={subagent.conversationId} style={itemStyle}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <Text
                      accessibilityLanguage={locale}
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 13,
                        fontWeight: "600",
                      }}
                    >
                      {title}
                    </Text>
                    <StatusBadge
                      label={t(SUBAGENT_LABEL_KEYS[subagent.status])}
                      color={subagentStatusColor(theme, subagent.status)}
                      theme={theme}
                      locale={locale}
                    />
                  </View>
                  {subagent.role && subagent.typeName ? (
                    <Text
                      accessibilityLanguage={locale}
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                      }}
                    >
                      {subagent.typeName}
                    </Text>
                  ) : null}
                  {subagent.prompt ? (
                    <Text
                      accessibilityLanguage={locale}
                      numberOfLines={2}
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                        lineHeight: 17,
                      }}
                    >
                      {clipText(subagent.prompt)}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* Message Board */}
      <View style={cardStyle}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text
            accessibilityLanguage={locale}
            style={{
              color: theme.colors.foreground,
              fontSize: 13,
              fontWeight: "600",
            }}
          >
            {t("swarmBoardSection")}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setNewestFirst((prev) => !prev)}
            style={{
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 5,
            }}
          >
            <Text
              accessibilityLanguage={locale}
              style={{
                color: theme.colors.foreground,
                fontSize: 12,
                fontWeight: "500",
              }}
            >
              {newestFirst ? t("swarmNewestFirst") : t("swarmOldestFirst")}
            </Text>
          </Pressable>
        </View>

        {filterAgents.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {(["all", ...filterAgents] as const).map((agent) => {
              const selected = activeFilter === agent;
              return (
                <Pressable
                  key={agent}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setAgentFilter(agent)}
                  style={{
                    backgroundColor: selected
                      ? theme.colors.accent
                      : theme.colors.surface0,
                    borderWidth: 1,
                    borderColor: selected
                      ? theme.colors.accent
                      : theme.colors.border,
                    borderRadius: 999,
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                  }}
                >
                  <Text
                    accessibilityLanguage={locale}
                    style={{
                      color: selected
                        ? theme.colors.accentForeground
                        : theme.colors.foreground,
                      fontSize: 12,
                      fontWeight: "500",
                    }}
                  >
                    {agent === "all" ? t("swarmFilterAll") : agent}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {activeSnapshot.boardTruncated ? (
          <Text
            accessibilityLanguage={locale}
            style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
          >
            {t("swarmBoardTruncated", {
              shown: activeSnapshot.board.length,
            })}
          </Text>
        ) : null}

        {visiblePosts.length === 0 ? (
          <Text
            accessibilityLanguage={locale}
            style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}
          >
            {t("swarmEmptyBoard")}
          </Text>
        ) : (
          <View style={{ gap: 8 }}>
            {visiblePosts.map((post) => {
              const timeLabel = formatBoardTime(post.time);
              return (
                <View key={post.seq} style={itemStyle}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: 6,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <Text
                        accessibilityLanguage={locale}
                        style={{
                          color: theme.colors.foregroundMuted,
                          fontSize: 11,
                          fontWeight: "600",
                        }}
                      >
                        {`#${post.seq}`}
                      </Text>
                      <Text
                        accessibilityLanguage={locale}
                        style={{
                          color: theme.colors.foreground,
                          fontSize: 12,
                          fontWeight: "600",
                        }}
                      >
                        {post.agent}
                      </Text>
                      {post.kind ? (
                        <StatusBadge
                          label={post.kind}
                          color={theme.colors.foregroundMuted}
                          theme={theme}
                          locale={locale}
                        />
                      ) : null}
                    </View>
                    {timeLabel ? (
                      <Text
                        accessibilityLanguage={locale}
                        style={{
                          color: theme.colors.foregroundMuted,
                          fontSize: 11,
                        }}
                      >
                        {timeLabel}
                      </Text>
                    ) : null}
                  </View>
                  <Text
                    accessibilityLanguage={locale}
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 13,
                      lineHeight: 18,
                    }}
                  >
                    {post.text}
                  </Text>
                </View>
              );
            })}
          </View>
        )}
      </View>
    </ScrollContainer>
  );
}

export function createSwarmBoardPanel<
  InputSchema extends ZodType,
  EventSchema extends ZodType,
>(
  options: SwarmBoardPanelOptions<InputSchema, EventSchema>,
): ComponentType<SwarmPanelComponentProps> {
  const useSubscriptionHook =
    options.useSubscriptionHook ??
    readOptionalExport<UseSubscriptionHook>(PluginClient, "useSubscription");

  const defaultMapInput = (context: SwarmPanelInputContext) =>
    ({
      agentId: context.agentId ?? "",
    }) as WireInput<ZodInput<InputSchema>>;

  const mapInput = options.mapInput ?? defaultMapInput;

  function SwarmBoardPanelSubscribed(
    props: Omit<SwarmPanelComponentProps, "agentId" | "params"> & {
      agentId: string;
    },
  ) {
    const [state, setState] = useState<SwarmWatchEvent | null>(null);

    const input = useMemo(
      () =>
        mapInput({ workspaceId: props.workspaceId, agentId: props.agentId }),
      [props.workspaceId, props.agentId],
    );

    const subscription = useSubscriptionHook!(
      options.contract,
      input,
      (nextEvent) => {
        setState(nextEvent as SwarmWatchEvent);
      },
    );

    useEffect(() => {
      if (subscription.status === "closed") setState(null);
    }, [subscription.status]);
    const event =
      subscription.status === "closed"
        ? { status: "inactive" as const }
        : state;
    const errorMessage =
      subscription.status === "error" ? subscription.error.message : null;
    const loading = subscription.status === "connecting" && !event;

    return (
      <SwarmBoardView
        theme={props.theme}
        layout={props.layout}
        event={event}
        errorMessage={errorMessage}
        loading={loading}
      />
    );
  }

  return function SwarmBoardPanel(props: SwarmPanelComponentProps) {
    const agentId = props.agentId ?? props.params?.agentId;
    if (!agentId || !useSubscriptionHook) {
      return (
        <SwarmBoardView
          theme={props.theme}
          layout={props.layout}
          event={{ status: "inactive" }}
        />
      );
    }

    return (
      <SwarmBoardPanelSubscribed
        key={`${props.host?.id ?? ""}:${props.workspaceId}:${agentId}`}
        theme={props.theme}
        layout={props.layout}
        host={props.host}
        workspaceId={props.workspaceId}
        agentId={agentId}
      />
    );
  };
}
