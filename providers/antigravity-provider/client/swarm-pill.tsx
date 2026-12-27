import * as PluginClient from "@getpaseo/plugin/client";
import {
  type PluginSurfaceProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import * as PluginUi from "@getpaseo/plugin/client/ui";
import {
  type ComponentType,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Pressable,
  ScrollView as RNScrollView,
  type ScrollViewProps,
  Text,
  View,
} from "react-native";
import type { ZodType, input as ZodInput } from "zod";
import { isOwnedProviderId } from "../shared/provider-id.js";
import {
  isKilledMember,
  type PluginSubscriptionContract,
  type SwarmBoardSnapshot,
  type SwarmMember,
  type SwarmWatchEvent,
} from "../shared/swarm.js";
import { messages } from "./messages.js";
import {
  clipText,
  formatBoardTime,
  type SwarmPanelInputContext,
  type UseSubscriptionHook,
} from "./swarm-board-panel.js";

type PluginTheme = PluginSurfaceProps["theme"];
type WireInput<Value> = Value extends Uint8Array ? Uint8Array : Value;

export interface ComposerPillPropsLike {
  icon: string;
  label: string;
  title?: string;
  disabled?: boolean;
  onPress(): void | Promise<void>;
}

export interface WorkspaceLayoutOpenTarget {
  panelId: string;
  params?: Readonly<Record<string, string | number | undefined>>;
}

export type WorkspaceLayoutPlacement =
  { type: "beside" } | { type: "explorer" } | { type: "focused" };

export interface WorkspaceLayoutOpenOptions {
  placement?: WorkspaceLayoutPlacement;
  intent?: "reveal" | "background" | "new";
}

export interface WorkspaceLayoutHandle {
  open(
    target: WorkspaceLayoutOpenTarget,
    options?: WorkspaceLayoutOpenOptions,
  ): void;
}

export type UseWorkspaceLayoutHook = (
  workspaceId: string,
) => WorkspaceLayoutHandle | null | undefined;

export interface AgentProviderSnapshotLike {
  readonly provider?: string | null;
}

export type UseAgentHook = (
  ref: string,
  selector?: (agent: AgentProviderSnapshotLike) => string | null,
) => string | AgentProviderSnapshotLike | null | undefined;

export interface SwarmPillPopoverProps extends PluginSurfaceProps {
  workspaceId: string;
  agentId: string;
  close(): void;
}

export interface SwarmPillViewProps {
  theme: PluginTheme;
  layout: PluginSurfaceProps["layout"];
  event?: SwarmWatchEvent | null;
  loading?: boolean;
  errorMessage?: string | null;
  onOpenBoard?: () => void;
  onPress?: () => void;
  ComposerPillComponent?: ComponentType<ComposerPillPropsLike>;
}

export interface SwarmPillItemComponentProps extends PluginSurfaceProps {
  workspaceId: string;
  agentId: string;
  openPopover?: (Content: ComponentType<SwarmPillPopoverProps>) => void;
  close?: () => void;
}

export interface SwarmPillItemOptions<
  InputSchema extends ZodType = ZodType,
  EventSchema extends ZodType = ZodType,
> {
  contract: PluginSubscriptionContract<InputSchema, EventSchema>;
  panelId: string;
  ComposerPillComponent?: ComponentType<ComposerPillPropsLike>;
  useSubscriptionHook?: UseSubscriptionHook;
  useWorkspaceLayoutHook?: UseWorkspaceLayoutHook;
  useAgentHook?: UseAgentHook;
  mapInput?: (
    context: SwarmPanelInputContext,
  ) => WireInput<ZodInput<InputSchema>>;
  onOpenBoard?: (context: {
    workspaceId: string;
    agentId: string;
    panelId: string;
  }) => void;
}

function readOptionalExport<T>(namespace: object, name: string): T | undefined {
  const value = (namespace as Readonly<Record<string, unknown>>)[name];
  return typeof value === "function" ? (value as T) : undefined;
}

const ScrollContainer: ComponentType<ScrollViewProps> =
  readOptionalExport<ComponentType<ScrollViewProps>>(PluginUi, "ScrollView") ??
  RNScrollView;

function selectAgentProvider(agent: AgentProviderSnapshotLike): string | null {
  return typeof agent.provider === "string" ? agent.provider : null;
}

function extractAgentProvider(
  value: string | AgentProviderSnapshotLike | null | undefined,
): string | null {
  if (typeof value === "string") return value;
  if (
    value &&
    typeof value === "object" &&
    typeof value.provider === "string"
  ) {
    return value.provider;
  }
  return null;
}

function memberPhaseColor(
  theme: PluginTheme,
  phase: SwarmMember["phase"],
): string {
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

interface SwarmActivitySummary {
  snapshot: SwarmBoardSnapshot;
  liveMembers: SwarmMember[];
  workingMembers: number;
  tone: "muted" | "accent";
}

function isCoordinator(member: SwarmMember): boolean {
  return (
    member.role?.trim().toLowerCase() === "coordinator" ||
    member.name.trim().toLowerCase() === "coordinator"
  );
}

function summarizeSwarmActivity(
  event?: SwarmWatchEvent | null,
): SwarmActivitySummary | null {
  if (!event || event.status !== "active") return null;
  const { snapshot } = event;
  const liveMembers = snapshot.members.filter((m) => !isKilledMember(m));
  const workingMembers = liveMembers.filter(
    (m) => m.phase === "working",
  ).length;
  const hasActiveSwarm =
    workingMembers > 0 ||
    liveMembers.some((m) => !isCoordinator(m) && m.phase !== "stopped");

  if (!hasActiveSwarm) return null;

  return {
    snapshot,
    liveMembers,
    workingMembers,
    tone: workingMembers > 0 ? "accent" : "muted",
  };
}

function SwarmPillPopoverContent({
  theme,
  layout,
  summary,
  onOpenBoard,
  inPopover = false,
}: {
  theme: PluginTheme;
  layout: PluginSurfaceProps["layout"];
  summary: SwarmActivitySummary;
  onOpenBoard?: () => void;
  inPopover?: boolean;
}) {
  const { t, locale } = useTranslation(messages);
  const pad = layout.compact ? 10 : 12;
  const latestPosts = useMemo(
    () => [...summary.snapshot.board].sort((a, b) => b.seq - a.seq).slice(0, 5),
    [summary.snapshot.board],
  );

  const containerStyle = inPopover
    ? { flex: 1, minHeight: 0 }
    : {
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        maxHeight: 420,
        overflow: "hidden" as const,
      };

  return (
    <View style={containerStyle}>
      <ScrollContainer
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: pad, gap: 10 }}
      >
        <View style={{ gap: 6 }}>
          <Text
            accessibilityLanguage={locale}
            style={{
              color: theme.colors.foreground,
              fontSize: 12,
              fontWeight: "600",
            }}
          >
            {t("swarmMembersSection")}
          </Text>
          <View style={{ gap: 4 }}>
            {summary.liveMembers.map((member) => {
              const rowStyle = {
                flexDirection: "row" as const,
                alignItems: "center" as const,
                justifyContent: "space-between" as const,
                gap: 8,
                paddingVertical: 2,
              };
              const content = (
                <>
                  <Text
                    accessibilityLanguage={locale}
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      color: theme.colors.foreground,
                      fontSize: 12,
                    }}
                  >
                    {member.name}
                  </Text>
                  <Text
                    accessibilityLanguage={locale}
                    style={{
                      color: memberPhaseColor(theme, member.phase),
                      fontSize: 11,
                      fontWeight: "600",
                    }}
                  >
                    {member.phase === "working"
                      ? t("swarmPhaseWorking")
                      : member.phase === "waiting"
                        ? t("swarmPhaseWaiting")
                        : member.phase === "stopped"
                          ? t("swarmPhaseStopped")
                          : member.phase === "killed"
                            ? t("swarmPhaseKilled")
                            : t("swarmPhaseUnknown")}
                  </Text>
                </>
              );
              return onOpenBoard ? (
                <Pressable
                  key={`${member.name}:${member.conversationId}`}
                  accessibilityRole="button"
                  onPress={onOpenBoard}
                  style={rowStyle}
                >
                  {content}
                </Pressable>
              ) : (
                <View
                  key={`${member.name}:${member.conversationId}`}
                  style={rowStyle}
                >
                  {content}
                </View>
              );
            })}
          </View>
        </View>

        <View style={{ gap: 6 }}>
          <Text
            accessibilityLanguage={locale}
            style={{
              color: theme.colors.foreground,
              fontSize: 12,
              fontWeight: "600",
            }}
          >
            {t("swarmBoardSection")}
          </Text>
          {latestPosts.length === 0 ? (
            <Text
              accessibilityLanguage={locale}
              style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
            >
              {t("swarmEmptyBoard")}
            </Text>
          ) : (
            <View style={{ gap: 6 }}>
              {latestPosts.map((post) => {
                const cardStyle = {
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  borderRadius: 8,
                  padding: 8,
                  gap: 2,
                };
                const content = (
                  <>
                    <View
                      style={{
                        flexDirection: "row",
                        justifyContent: "space-between",
                        gap: 6,
                      }}
                    >
                      <Text
                        accessibilityLanguage={locale}
                        style={{
                          color: theme.colors.foreground,
                          fontSize: 11,
                          fontWeight: "600",
                        }}
                      >
                        {`#${post.seq} ${post.agent}`}
                      </Text>
                      <Text
                        accessibilityLanguage={locale}
                        style={{
                          color: theme.colors.foregroundMuted,
                          fontSize: 11,
                        }}
                      >
                        {formatBoardTime(post.time)}
                      </Text>
                    </View>
                    <Text
                      accessibilityLanguage={locale}
                      numberOfLines={2}
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 12,
                      }}
                    >
                      {clipText(post.text, 120)}
                    </Text>
                  </>
                );
                return onOpenBoard ? (
                  <Pressable
                    key={post.seq}
                    accessibilityRole="button"
                    onPress={onOpenBoard}
                    style={cardStyle}
                  >
                    {content}
                  </Pressable>
                ) : (
                  <View key={post.seq} style={cardStyle}>
                    {content}
                  </View>
                );
              })}
            </View>
          )}
        </View>
      </ScrollContainer>

      {onOpenBoard ? (
        <View
          style={{
            padding: pad,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
          }}
        >
          <Pressable
            accessibilityRole="button"
            onPress={onOpenBoard}
            style={{
              backgroundColor: theme.colors.accent,
              borderRadius: 8,
              paddingHorizontal: 12,
              paddingVertical: 8,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              accessibilityLanguage={locale}
              style={{
                color: theme.colors.accentForeground,
                fontSize: 12,
                fontWeight: "600",
              }}
            >
              {t("swarmOpenBoard")}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

export function SwarmPillView({
  theme,
  layout,
  event,
  loading,
  errorMessage,
  onOpenBoard,
  onPress,
  ComposerPillComponent,
}: SwarmPillViewProps) {
  const { t, locale } = useTranslation(messages);
  const [expanded, setExpanded] = useState(false);

  const summary = useMemo(() => summarizeSwarmActivity(event), [event]);

  if (loading || errorMessage || !summary) {
    return null;
  }

  const label =
    summary.workingMembers > 0
      ? `${t("swarmPillLabel")} · ${t("swarmPillWorking", {
          active: summary.workingMembers,
          total: summary.liveMembers.length,
        })}`
      : `${t("swarmPillLabel")} · ${t("swarmPillIdle")}`;

  if (ComposerPillComponent) {
    return (
      <ComposerPillComponent
        icon="Network"
        label={label}
        title={summary.snapshot.title || t("swarmPanelTitle")}
        onPress={onPress ?? (() => setExpanded((prev) => !prev))}
      />
    );
  }

  const popover = (
    <SwarmPillPopoverContent
      theme={theme}
      layout={layout}
      summary={summary}
      onOpenBoard={onOpenBoard}
    />
  );

  const pillBorderColor =
    summary.tone === "accent" ? theme.colors.accent : theme.colors.border;

  return (
    <View style={{ gap: 6 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((prev) => !prev)}
        style={{
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: pillBorderColor,
          borderRadius: 999,
          paddingHorizontal: 10,
          paddingVertical: 5,
          alignSelf: "flex-start",
        }}
      >
        <Text
          accessibilityLanguage={locale}
          style={{
            color: theme.colors.foreground,
            fontSize: 12,
            fontWeight: "600",
          }}
        >
          {label}
        </Text>
      </Pressable>
      {expanded ? popover : null}
    </View>
  );
}

export function createSwarmPillItem<
  InputSchema extends ZodType,
  EventSchema extends ZodType,
>(
  options: SwarmPillItemOptions<InputSchema, EventSchema>,
): ComponentType<SwarmPillItemComponentProps> {
  const ComposerPillComponent =
    options.ComposerPillComponent ??
    readOptionalExport<ComponentType<ComposerPillPropsLike>>(
      PluginUi,
      "ComposerPill",
    );
  const useSubscriptionHook =
    options.useSubscriptionHook ??
    readOptionalExport<UseSubscriptionHook>(PluginClient, "useSubscription");
  const useWorkspaceLayoutHook =
    options.useWorkspaceLayoutHook ??
    readOptionalExport<UseWorkspaceLayoutHook>(
      PluginClient,
      "useWorkspaceLayout",
    );
  const useAgentHook =
    options.useAgentHook ??
    readOptionalExport<UseAgentHook>(PluginClient, "useAgent");

  const defaultMapInput = (context: SwarmPanelInputContext) =>
    ({
      agentId: context.agentId ?? "",
    }) as WireInput<ZodInput<InputSchema>>;

  const mapInput = options.mapInput ?? defaultMapInput;

  function targetKey(props: {
    host?: { readonly id?: string };
    workspaceId: string;
    agentId: string;
  }) {
    return `${props.host?.id ?? ""}:${props.workspaceId}:${props.agentId}`;
  }

  function SwarmPillItemSubscribed(props: SwarmPillItemComponentProps) {
    const workspaceLayout = useWorkspaceLayoutHook
      ? useWorkspaceLayoutHook(props.workspaceId)
      : null;
    const key = targetKey(props);
    const canOpen =
      !!options.onOpenBoard || typeof workspaceLayout?.open === "function";
    const [state, setState] = useState<{
      key: string;
      event: SwarmWatchEvent;
    } | null>(null);
    const latestEventRef = useRef<{
      key: string;
      event: SwarmWatchEvent;
    } | null>(null);
    const popoverListenersRef = useRef<Set<() => void> | null>(null);
    if (!popoverListenersRef.current) {
      popoverListenersRef.current = new Set();
    }
    const layoutRef = useRef(workspaceLayout);
    layoutRef.current = workspaceLayout;

    const input = useMemo(
      () =>
        mapInput({ workspaceId: props.workspaceId, agentId: props.agentId }),
      [props.workspaceId, props.agentId],
    );

    const subscription = useSubscriptionHook!(
      options.contract,
      input,
      (nextEvent) => {
        const next = { key, event: nextEvent as SwarmWatchEvent };
        latestEventRef.current = next;
        setState(next);
        for (const listener of popoverListenersRef.current!) {
          listener();
        }
      },
    );

    const disconnected =
      subscription.status === "closed" || subscription.status === "error";
    useEffect(() => {
      const clear = () => {
        latestEventRef.current = null;
        for (const listener of popoverListenersRef.current!) listener();
      };
      if (disconnected) {
        setState(null);
        clear();
      }
      return clear;
    }, [disconnected]);
    const event = !disconnected && state?.key === key ? state.event : null;
    const errorMessage =
      subscription.status === "error" ? subscription.error.message : null;
    const loading = subscription.status === "connecting" && !event;

    const openBoardFrom = (
      workspaceId: string,
      agentId: string,
      closeFn?: () => void,
    ) => {
      if (options.onOpenBoard) {
        options.onOpenBoard({ workspaceId, agentId, panelId: options.panelId });
        closeFn?.();
        return;
      }
      const layoutHandle = layoutRef.current;
      if (layoutHandle && typeof layoutHandle.open === "function") {
        try {
          layoutHandle.open(
            { panelId: options.panelId, params: { agentId } },
            { placement: { type: "beside" } },
          );
          closeFn?.();
          return;
        } catch {
          // The board is an agent panel, not a screen. Keep the preview open.
        }
      }
    };

    const PopoverContent = useMemo<ComponentType<SwarmPillPopoverProps>>(
      () =>
        function SwarmPillPopover(popoverProps: SwarmPillPopoverProps) {
          const popoverKey = targetKey(popoverProps);
          const readLatest = () => {
            const current = latestEventRef.current;
            return current && current.key === popoverKey ? current : null;
          };
          const [popoverState, setPopoverState] = useState<{
            key: string;
            event: SwarmWatchEvent;
          } | null>(readLatest);

          useEffect(() => {
            const sync = () => {
              setPopoverState(readLatest());
            };
            sync();
            const listeners = popoverListenersRef.current!;
            listeners.add(sync);
            return () => {
              listeners.delete(sync);
            };
          }, [popoverKey]);

          const currentEvent =
            popoverState && popoverState.key === popoverKey
              ? popoverState.event
              : (readLatest()?.event ?? null);
          const summary = summarizeSwarmActivity(currentEvent);
          if (!summary) return null;
          return (
            <SwarmPillPopoverContent
              theme={popoverProps.theme}
              layout={popoverProps.layout}
              summary={summary}
              inPopover
              onOpenBoard={
                canOpen
                  ? () =>
                      openBoardFrom(
                        popoverProps.workspaceId,
                        popoverProps.agentId,
                        popoverProps.close,
                      )
                  : undefined
              }
            />
          );
        },
      [key, canOpen],
    );

    if (ComposerPillComponent && typeof props.openPopover === "function") {
      return (
        <SwarmPillView
          theme={props.theme}
          layout={props.layout}
          event={event}
          loading={loading}
          errorMessage={errorMessage}
          ComposerPillComponent={ComposerPillComponent}
          onPress={() => props.openPopover?.(PopoverContent)}
        />
      );
    }

    return (
      <SwarmPillView
        theme={props.theme}
        layout={props.layout}
        event={event}
        loading={loading}
        errorMessage={errorMessage}
        onOpenBoard={
          canOpen
            ? () => openBoardFrom(props.workspaceId, props.agentId, props.close)
            : undefined
        }
      />
    );
  }

  function SwarmPillItemWithAgent(props: SwarmPillItemComponentProps) {
    const selected = useAgentHook!(props.agentId, selectAgentProvider);
    const provider = extractAgentProvider(selected);
    if (provider !== null && !isOwnedProviderId(provider)) {
      return null;
    }
    return <SwarmPillItemSubscribed key={targetKey(props)} {...props} />;
  }

  return function SwarmPillItem(props: SwarmPillItemComponentProps) {
    if (!props.agentId || !useSubscriptionHook) return null;
    if (useAgentHook) {
      return <SwarmPillItemWithAgent {...props} />;
    }
    return <SwarmPillItemSubscribed key={targetKey(props)} {...props} />;
  };
}
