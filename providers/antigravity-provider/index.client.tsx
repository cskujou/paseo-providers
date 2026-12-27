import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ComponentType } from "react";
import {
  createAgentProviderDirectory,
  createInlineThinkingComponent,
} from "./client/inline-thinking.js";
import { messages } from "./client/messages.js";
import { PluginSettingsScreen } from "./client/settings-screen.js";
import {
  createSwarmBoardPanel,
  type SwarmPanelComponentProps,
} from "./client/swarm-board-panel.js";
import {
  createSwarmPillItem,
  type SwarmPillItemComponentProps,
} from "./client/swarm-pill.js";
import {
  INLINE_THINKING_KIND,
  INLINE_THINKING_VERSION,
  inlineThinkingSchema,
} from "./shared/inline-thinking.js";
import { swarmWatch } from "./shared/swarm.js";

const SWARM_PANEL_ID = "swarm-board";

const SwarmBoardPanel = createSwarmBoardPanel({
  contract: swarmWatch,
});

const SwarmPillItem = createSwarmPillItem({
  contract: swarmWatch,
  panelId: SWARM_PANEL_ID,
});

type ExtendedPluginClientContext = PluginClientContext & {
  addAgentPanel?: (contribution: {
    id: string;
    title: ReturnType<typeof messages.message>;
    icon: string;
    Component: ComponentType<SwarmPanelComponentProps>;
  }) => () => void | Promise<void>;
  addComposerPillItem?: (contribution: {
    id: string;
    Component: ComponentType<SwarmPillItemComponentProps>;
  }) => () => void | Promise<void>;
};

export default function contribute(client: ExtendedPluginClientContext) {
  const directory = createAgentProviderDirectory(client.paseo);
  const InlineThinking = createInlineThinkingComponent(directory);

  const removeSettings = client.addSettingsScreen({
    id: "antigravity-settings",
    title: messages.message("screenTitle"),
    icon: "SlidersHorizontal",
    Component: PluginSettingsScreen,
  });

  const removeSwarmPanel =
    typeof client.addAgentPanel === "function"
      ? client.addAgentPanel({
          id: SWARM_PANEL_ID,
          title: messages.message("swarmPanelTitle"),
          icon: "Network",
          Component: SwarmBoardPanel,
        })
      : undefined;

  const removeSwarmPill =
    typeof client.addComposerPillItem === "function"
      ? client.addComposerPillItem({
          id: "swarm-status",
          Component: SwarmPillItem,
        })
      : undefined;

  const removeRenderer = client.addTimelineRenderer({
    kind: INLINE_THINKING_KIND,
    version: INLINE_THINKING_VERSION,
    schema: inlineThinkingSchema,
    Component: InlineThinking,
  });

  const removeTransformer = client.addTimelineTransformer({
    id: INLINE_THINKING_KIND,
    query: { itemType: "reasoning" },
    transform: ({ item, phase }) => {
      if (!item.text.trim()) return undefined;
      return {
        items: [
          {
            type: "plugin",
            kind: INLINE_THINKING_KIND,
            version: INLINE_THINKING_VERSION,
            data: {
              text: item.text,
              phase,
            },
          },
        ],
      };
    },
  });

  return () => {
    directory.dispose();
    void removeSettings();
    void removeSwarmPanel?.();
    void removeSwarmPill?.();
    void removeTransformer();
    void removeRenderer();
  };
}
