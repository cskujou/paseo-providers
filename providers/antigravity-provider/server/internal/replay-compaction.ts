import path from "node:path";
import type { DbStepSummary } from "./rewind.js";
import type {
  TranscriptCompactionStep,
  TranscriptTimelineItem,
} from "./transcript-history.js";

export interface MergeReplayCompactionsInput {
  items: readonly TranscriptTimelineItem[];
  compactions: readonly TranscriptCompactionStep[];
  userStepIndices: readonly number[];
  transcriptTimeline?: readonly TranscriptTimelineItem[];
  dbStepTypes?: readonly DbStepSummary[];
}

interface TurnBound {
  turnIndex: number;
  itemIndex: number;
  userStep?: number;
  nextUserStep: number;
  isManualCompact: boolean;
}

interface TranscriptTurnSlice {
  userStep?: number;
  items: TranscriptTimelineItem[];
}

interface CompactionPlacement {
  offset: number;
  trigger: "auto" | "manual";
}

const DB_USER_STEP_TYPE = 14;
const DB_CHECKPOINT_STEP_TYPE = 23;
const DB_SYSTEM_STEP_TYPE = 101;
const ANCHOR_WINDOW = 4;

/**
 * Insert completed DB/transcript compaction markers into an ACP `session/load`
 * replay buffer at their true intra-turn chronological positions.
 *
 * Antigravity CLI omits `CHECKPOINT` steps during `session/load`, so relying
 * solely on `user_message` boundaries pushes mid-turn auto-compactions to the
 * end of the turn or session (after the final assistant answer).
 */
export function mergeReplayCompactionsIntoTimeline(
  input: MergeReplayCompactionsInput,
): TranscriptTimelineItem[] {
  const existingIds = new Set(
    input.items
      .filter((item) => item.type === "compaction")
      .map((item) => item.id),
  );
  const pending = input.compactions
    .filter(
      (step) =>
        step.status === "completed" &&
        !existingIds.has(`history:${step.stepIndex}:compaction`),
    )
    .sort((left, right) => left.stepIndex - right.stepIndex);

  if (pending.length === 0) {
    return [...input.items];
  }

  const turnBounds = collectReplayTurnBounds(
    input.items,
    input.userStepIndices,
  );
  const transcriptSplit = splitTranscriptTurns(input.transcriptTimeline ?? []);
  const dbStepTypes = input.dbStepTypes ?? [];
  const minOffsetBySegment = new Map<number, number>();
  const insertions: Array<{
    insertAt: number;
    order: number;
    item: TranscriptTimelineItem;
  }> = [];

  for (const compaction of pending) {
    const turn = findEnclosingTurn(turnBounds, compaction.stepIndex);
    if (!turn) {
      const segmentId = -1;
      const minOffset = minOffsetBySegment.get(segmentId) ?? 0;
      let insertAt = 0;
      let trigger = compaction.trigger;
      if (turnBounds.length === 0 && input.items.length > 0) {
        const firstDbUserStep =
          input.userStepIndices[0] ?? Number.POSITIVE_INFINITY;
        const placement =
          resolveFromTranscript(
            input.items,
            transcriptSplit.preTurnItems,
            compaction,
            minOffset,
            false,
          ) ??
          resolveFromDbSteps(
            input.items,
            dbStepTypes,
            compaction,
            -1,
            firstDbUserStep,
            minOffset,
            false,
          );
        insertAt = placement.offset;
        trigger = placement.trigger;
      } else {
        insertAt = minOffset;
      }
      minOffsetBySegment.set(segmentId, insertAt);
      insertions.push({
        insertAt,
        order: insertions.length,
        item: toCompactionTimelineItem(compaction, trigger),
      });
      continue;
    }

    const sliceStart = turn.itemIndex + 1;
    const sliceEnd =
      turnBounds[turn.turnIndex + 1]?.itemIndex ?? input.items.length;
    const turnItems = input.items.slice(sliceStart, sliceEnd);
    const minOffset = minOffsetBySegment.get(turn.turnIndex) ?? 0;
    const transcriptTurn = findMatchingTranscriptTurn(
      transcriptSplit.turns,
      turn,
      turnBounds.length,
    );

    const placement =
      (transcriptTurn
        ? resolveFromTranscript(
            turnItems,
            transcriptTurn.items,
            compaction,
            minOffset,
            turn.isManualCompact,
            hasDbContentStepsBefore(
              dbStepTypes,
              turn.userStep ?? -1,
              compaction.stepIndex,
            ),
          )
        : null) ??
      resolveFromDbSteps(
        turnItems,
        dbStepTypes,
        compaction,
        turn.userStep ?? -1,
        turn.nextUserStep,
        minOffset,
        turn.isManualCompact,
      );

    minOffsetBySegment.set(
      turn.turnIndex,
      Math.max(minOffset, placement.offset),
    );
    insertions.push({
      insertAt: sliceStart + placement.offset,
      order: insertions.length,
      item: toCompactionTimelineItem(compaction, placement.trigger),
    });
  }

  return applyInsertions(input.items, insertions);
}

function collectReplayTurnBounds(
  items: readonly TranscriptTimelineItem[],
  userStepIndices: readonly number[],
): TurnBound[] {
  const bounds: TurnBound[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.type !== "user_message") continue;
    const turnIndex = bounds.length;
    bounds.push({
      turnIndex,
      itemIndex: i,
      userStep: userStepIndices[turnIndex],
      nextUserStep: Number.POSITIVE_INFINITY,
      isManualCompact: /^\/compact(?:\s|$)/i.test(item.text.trim()),
    });
  }
  for (let i = 0; i + 1 < bounds.length; i++) {
    const nextUserStep = bounds[i + 1]!.userStep;
    bounds[i]!.nextUserStep =
      nextUserStep !== undefined ? nextUserStep : Number.POSITIVE_INFINITY;
  }
  return bounds;
}

function findEnclosingTurn(
  turnBounds: readonly TurnBound[],
  stepIndex: number,
): TurnBound | undefined {
  for (let i = turnBounds.length - 1; i >= 0; i--) {
    const turn = turnBounds[i]!;
    if (turn.userStep !== undefined && turn.userStep <= stepIndex) {
      return turn;
    }
  }
  return undefined;
}

function splitTranscriptTurns(
  transcriptTimeline: readonly TranscriptTimelineItem[],
): { preTurnItems: TranscriptTimelineItem[]; turns: TranscriptTurnSlice[] } {
  const preTurnItems: TranscriptTimelineItem[] = [];
  const turns: TranscriptTurnSlice[] = [];
  let current: TranscriptTurnSlice | null = null;

  for (const item of transcriptTimeline) {
    if (item.type === "user_message") {
      const match = /^history:(\d+):user$/.exec(item.id);
      current = {
        userStep: match ? Number(match[1]) : undefined,
        items: [],
      };
      turns.push(current);
      continue;
    }
    if (current) {
      current.items.push(item);
    } else {
      preTurnItems.push(item);
    }
  }
  return { preTurnItems, turns };
}

function findMatchingTranscriptTurn(
  transcriptTurns: readonly TranscriptTurnSlice[],
  turn: TurnBound,
  replayedTurnCount: number,
): TranscriptTurnSlice | undefined {
  if (turn.userStep !== undefined) {
    const byStep = transcriptTurns.find(
      (entry) => entry.userStep === turn.userStep,
    );
    if (byStep) return byStep;
  }
  if (transcriptTurns.length === replayedTurnCount) {
    return transcriptTurns[turn.turnIndex];
  }
  return undefined;
}

function resolveFromTranscript(
  turnItems: readonly TranscriptTimelineItem[],
  transcriptTurnItems: readonly TranscriptTimelineItem[],
  compaction: TranscriptCompactionStep,
  minOffset: number,
  isManualCompact: boolean,
  hasPriorDbSteps = false,
): CompactionPlacement | null {
  const targetId = `history:${compaction.stepIndex}:compaction`;
  const compactionIdx = transcriptTurnItems.findIndex(
    (item) => item.type === "compaction" && item.id === targetId,
  );
  if (compactionIdx === -1) return null;

  const beforeItems = transcriptTurnItems
    .slice(0, compactionIdx)
    .filter((item) => item.type !== "compaction");
  const afterItems = transcriptTurnItems
    .slice(compactionIdx + 1)
    .filter((item) => item.type !== "compaction");
  if (beforeItems.length === 0 && hasPriorDbSteps && turnItems.length > 0) {
    return null;
  }
  const trigger: "auto" | "manual" =
    beforeItems.length === 0 && isManualCompact ? "manual" : compaction.trigger;

  if (beforeItems.length === 0) {
    return { offset: minOffset, trigger };
  }
  if (afterItems.length === 0) {
    return { offset: turnItems.length, trigger };
  }

  const offset = findMidTurnSplitOffset(
    turnItems,
    beforeItems,
    afterItems,
    minOffset,
  );
  return { offset, trigger };
}

function findMidTurnSplitOffset(
  turnItems: readonly TranscriptTimelineItem[],
  beforeItems: readonly TranscriptTimelineItem[],
  afterItems: readonly TranscriptTimelineItem[],
  minOffset: number,
): number {
  const len = turnItems.length;
  if (len <= minOffset) return minOffset;

  const totalTranscript = beforeItems.length + afterItems.length;
  const rawExpected = Math.round(
    (beforeItems.length / Math.max(1, totalTranscript)) * len,
  );
  // Mid-turn compactions have both prior and trailing items, so avoid
  // clamping to the very end after the complete answer when possible.
  const minMid = minOffset === 0 && len > 1 ? 1 : minOffset;
  const maxMid = len > minMid ? len - 1 : len;
  const expected = Math.max(minMid, Math.min(maxMid, rawExpected));

  if (beforeItems.length >= minOffset && beforeItems.length <= len) {
    const b = beforeItems.length;
    const prevScore =
      b > 0 ? matchTimelineAnchor(turnItems[b - 1]!, beforeItems[b - 1]!) : 0;
    const nextScore =
      b < len ? matchTimelineAnchor(turnItems[b]!, afterItems[0]!) : 0;
    if (prevScore > 0 && nextScore > 0) {
      return b;
    }
  }

  const beforeWindow = beforeItems.slice(-ANCHOR_WINDOW);
  const afterWindow = afterItems.slice(0, ANCHOR_WINDOW);
  let bestSplit = expected;
  let bestScore = 0;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let split = minOffset; split <= len; split++) {
    let score = 0;
    for (let j = 0; j < beforeWindow.length && split - 1 - j >= 0; j++) {
      const weight = j === 0 ? 3 : 2;
      score +=
        weight *
        matchTimelineAnchor(
          turnItems[split - 1 - j]!,
          beforeWindow[beforeWindow.length - 1 - j]!,
        );
    }
    for (let j = 0; j < afterWindow.length && split + j < len; j++) {
      const weight = j === 0 ? 3 : 2;
      score +=
        weight * matchTimelineAnchor(turnItems[split + j]!, afterWindow[j]!);
    }
    if (score === 0) continue;
    const distance = Math.abs(split - expected);
    if (score > bestScore || (score === bestScore && distance < bestDistance)) {
      bestScore = score;
      bestSplit = split;
      bestDistance = distance;
    }
  }

  return bestScore > 0 ? bestSplit : expected;
}

function hasDbContentStepsBefore(
  dbStepTypes: readonly DbStepSummary[],
  userStep: number,
  compactionStepIndex: number,
): boolean {
  return dbStepTypes.some(
    (step) =>
      step.stepIndex > userStep &&
      step.stepIndex < compactionStepIndex &&
      step.stepType !== DB_USER_STEP_TYPE &&
      step.stepType !== DB_CHECKPOINT_STEP_TYPE &&
      step.stepType !== DB_SYSTEM_STEP_TYPE,
  );
}

function resolveFromDbSteps(
  turnItems: readonly TranscriptTimelineItem[],
  dbStepTypes: readonly DbStepSummary[],
  compaction: TranscriptCompactionStep,
  userStep: number,
  nextUserStep: number,
  minOffset: number,
  isManualCompact: boolean,
): CompactionPlacement {
  let beforeSteps = 0;
  let afterSteps = 0;
  for (const step of dbStepTypes) {
    if (step.stepIndex <= userStep || step.stepIndex >= nextUserStep) continue;
    if (
      step.stepType === DB_USER_STEP_TYPE ||
      step.stepType === DB_CHECKPOINT_STEP_TYPE ||
      step.stepType === DB_SYSTEM_STEP_TYPE
    ) {
      continue;
    }
    if (step.stepIndex < compaction.stepIndex) beforeSteps++;
    else if (step.stepIndex > compaction.stepIndex) afterSteps++;
  }

  if (beforeSteps + afterSteps === 0) {
    const immediateAfterUser =
      userStep >= 0 && compaction.stepIndex <= userStep + 1;
    return {
      offset: immediateAfterUser ? minOffset : turnItems.length,
      trigger:
        isManualCompact && userStep >= 0 && compaction.stepIndex <= userStep + 2
          ? "manual"
          : compaction.trigger,
    };
  }

  if (beforeSteps === 0) {
    return {
      offset: minOffset,
      trigger: isManualCompact ? "manual" : compaction.trigger,
    };
  }
  if (afterSteps === 0) {
    return {
      offset: turnItems.length,
      trigger: compaction.trigger,
    };
  }

  const len = turnItems.length;
  if (len <= minOffset) {
    return { offset: minOffset, trigger: compaction.trigger };
  }
  const proportional = Math.round(
    (beforeSteps / (beforeSteps + afterSteps)) * len,
  );
  const minMid = minOffset === 0 && len > 1 ? 1 : minOffset;
  const maxMid = len > minMid ? len - 1 : len;
  return {
    offset: Math.max(minMid, Math.min(maxMid, proportional)),
    trigger: compaction.trigger,
  };
}

function matchTimelineAnchor(
  acpItem: TranscriptTimelineItem,
  transcriptItem: TranscriptTimelineItem,
): number {
  if (acpItem.type !== transcriptItem.type) return 0;

  if (acpItem.type === "tool_call" && transcriptItem.type === "tool_call") {
    const acpName = (acpItem.name ?? "").trim();
    const trName = (transcriptItem.name ?? "").trim();
    if (acpName !== trName) return 0;

    const acpDetail = acpItem.detail;
    const trDetail = transcriptItem.detail;
    if (
      "filePath" in acpDetail &&
      "filePath" in trDetail &&
      typeof acpDetail.filePath === "string" &&
      typeof trDetail.filePath === "string"
    ) {
      const left = path.normalize(acpDetail.filePath);
      const right = path.normalize(trDetail.filePath);
      if (left === right) return 3;
      if (path.basename(left) === path.basename(right)) return 2;
      return 0;
    }
    if (
      acpDetail.type === "shell" &&
      trDetail.type === "shell" &&
      typeof acpDetail.command === "string" &&
      typeof trDetail.command === "string"
    ) {
      const left = normalizeSnippet(acpDetail.command);
      const right = normalizeSnippet(trDetail.command);
      if (
        left &&
        right &&
        (left === right || left.startsWith(right) || right.startsWith(left))
      ) {
        return 3;
      }
      return 0;
    }
    return acpDetail.type === trDetail.type ? 2 : 1;
  }

  if (
    (acpItem.type === "reasoning" && transcriptItem.type === "reasoning") ||
    (acpItem.type === "assistant_message" &&
      transcriptItem.type === "assistant_message")
  ) {
    const left = normalizeSnippet(acpItem.text);
    const right = normalizeSnippet(transcriptItem.text);
    if (!left && !right) return 1;
    if (!left || !right) return 0;
    if (left === right || left.startsWith(right) || right.startsWith(left)) {
      return 3;
    }
    return 0;
  }

  return 1;
}

function normalizeSnippet(text: string): string {
  return text.trim().replace(/\s+/g, " ").slice(0, 80);
}

function toCompactionTimelineItem(
  compaction: TranscriptCompactionStep,
  trigger: "auto" | "manual",
): TranscriptTimelineItem {
  return {
    type: "compaction",
    id: `history:${compaction.stepIndex}:compaction`,
    status: "completed",
    trigger,
    ...(compaction.preTokens !== undefined
      ? { preTokens: compaction.preTokens }
      : {}),
    timestamp: compaction.timestamp,
  };
}

function applyInsertions(
  items: readonly TranscriptTimelineItem[],
  insertions: readonly {
    insertAt: number;
    order: number;
    item: TranscriptTimelineItem;
  }[],
): TranscriptTimelineItem[] {
  const sorted = [...insertions].sort(
    (left, right) => left.insertAt - right.insertAt || left.order - right.order,
  );
  const result: TranscriptTimelineItem[] = [];
  let cursor = 0;
  for (let i = 0; i <= items.length; i++) {
    while (cursor < sorted.length && sorted[cursor]!.insertAt <= i) {
      result.push(sorted[cursor]!.item);
      cursor++;
    }
    if (i < items.length) {
      result.push(items[i]!);
    }
  }
  while (cursor < sorted.length) {
    result.push(sorted[cursor]!.item);
    cursor++;
  }
  return result;
}
