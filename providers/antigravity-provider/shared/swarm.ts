import * as PaseoPlugin from "@getpaseo/plugin";
import { z, type ZodType } from "zod";

export interface PluginSubscriptionContract<
  InputSchema extends ZodType = ZodType,
  EventSchema extends ZodType = ZodType,
> {
  readonly name: string;
  readonly input: InputSchema;
  readonly event: EventSchema;
}

type DefineSubscriptionFn = <
  InputSchema extends ZodType,
  EventSchema extends ZodType,
>(
  definition: PluginSubscriptionContract<InputSchema, EventSchema>,
) => PluginSubscriptionContract<InputSchema, EventSchema>;

function defineCompatibleSubscription<
  InputSchema extends ZodType,
  EventSchema extends ZodType,
>(
  definition: PluginSubscriptionContract<InputSchema, EventSchema>,
): PluginSubscriptionContract<InputSchema, EventSchema> {
  const hostDefine = (PaseoPlugin as Readonly<Record<string, unknown>>)
    .defineSubscription as DefineSubscriptionFn | undefined;
  if (typeof hostDefine === "function") {
    return hostDefine(definition);
  }
  return { ...definition, name: definition.name.trim() };
}

export const SwarmMemberPhaseSchema = z.enum([
  "working",
  "waiting",
  "stopped",
  "killed",
  "unknown",
]);
export type SwarmMemberPhase = z.infer<typeof SwarmMemberPhaseSchema>;

export const SwarmMemberSchema = z.object({
  name: z.string(),
  conversationId: z.string(),
  role: z.string().optional(),
  model: z.string().optional(),
  desiredState: z.string().optional(),
  workspaceMode: z.string().optional(),
  workspace: z.string().optional(),
  phase: SwarmMemberPhaseSchema,
  killed: z.boolean(),
  lastReadSeq: z.number().int().nonnegative().optional(),
  task: z.string().optional(),
});
export type SwarmMember = z.infer<typeof SwarmMemberSchema>;

export function isKilledMember(member: SwarmMember): boolean {
  return (
    member.killed ||
    member.phase === "killed" ||
    member.desiredState?.trim().toLowerCase() === "killed"
  );
}

export const SwarmBoardPostSchema = z.object({
  seq: z.number().int().nonnegative(),
  agent: z.string(),
  text: z.string(),
  time: z.string(),
  kind: z.string().optional(),
});
export type SwarmBoardPost = z.infer<typeof SwarmBoardPostSchema>;

export const SwarmPlanThreadSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  tasks: z.array(z.string()),
});
export type SwarmPlanThread = z.infer<typeof SwarmPlanThreadSchema>;

export const SwarmPlanSchema = z.object({
  goal: z.object({ title: z.string(), line: z.string() }),
  tasks: z.record(z.string(), z.string()),
  threads: z.array(SwarmPlanThreadSchema),
});
export type SwarmPlan = z.infer<typeof SwarmPlanSchema>;

export const SwarmSubagentSummarySchema = z.object({
  conversationId: z.string(),
  role: z.string().optional(),
  typeName: z.string().optional(),
  status: z.enum(["running", "idle", "closed"]),
  prompt: z.string().optional(),
});
export type SwarmSubagentSummary = z.infer<typeof SwarmSubagentSummarySchema>;

export const SwarmBoardSnapshotSchema = z.object({
  swarmId: z.string().optional(),
  title: z.string().optional(),
  backend: z.string().optional(),
  createdAt: z.string().optional(),
  plan: SwarmPlanSchema.optional(),
  members: z.array(SwarmMemberSchema),
  board: z.array(SwarmBoardPostSchema),
  totalBoardCount: z.number().int().nonnegative(),
  boardTruncated: z.boolean(),
  subagents: z.array(SwarmSubagentSummarySchema),
  updatedAt: z.string(),
});
export type SwarmBoardSnapshot = z.infer<typeof SwarmBoardSnapshotSchema>;

export const SwarmWatchEventSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("disabled") }),
  z.object({ status: z.literal("inactive") }),
  z.object({ status: z.literal("active"), snapshot: SwarmBoardSnapshotSchema }),
]);
export type SwarmWatchEvent = z.infer<typeof SwarmWatchEventSchema>;

export const swarmWatch = defineCompatibleSubscription({
  name: "antigravity.swarm.watch",
  input: z.object({ agentId: z.string().min(1) }),
  event: SwarmWatchEventSchema,
});
