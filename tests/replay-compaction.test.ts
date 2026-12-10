import { describe, expect, it } from "vitest";
import { mergeReplayCompactionsIntoTimeline } from "../providers/antigravity-provider/server/internal/replay-compaction.js";
import type { TranscriptTimelineItem } from "../providers/antigravity-provider/server/internal/transcript-history.js";

describe("mergeReplayCompactionsIntoTimeline", () => {
  it("places a mid-turn auto-compaction before the trailing work and final answer via transcript anchors", () => {
    const items: TranscriptTimelineItem[] = [
      { type: "user_message", id: "u0", messageId: "u0", text: "turn 0" },
      { type: "assistant_message", id: "a0", messageId: "a0", text: "done 0" },
      {
        type: "user_message",
        id: "u1",
        messageId: "u1",
        text: "implement feature",
      },
      { type: "reasoning", id: "r1", text: "Reading existing code" },
      {
        type: "tool_call",
        id: "t1",
        callId: "t1",
        name: "read_file",
        status: "completed",
        error: null,
        detail: { type: "read", filePath: "/repo/a.ts" },
      },
      { type: "reasoning", id: "r2", text: "Resuming after compaction" },
      {
        type: "tool_call",
        id: "t2",
        callId: "t2",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/repo/b.ts" },
      },
      {
        type: "assistant_message",
        id: "a1",
        messageId: "a1",
        text: "Final complete answer",
      },
    ];

    const transcriptTimeline: TranscriptTimelineItem[] = [
      { type: "user_message", id: "history:0:user", text: "turn 0" },
      {
        type: "assistant_message",
        id: "history:1:assistant",
        text: "done 0",
      },
      {
        type: "user_message",
        id: "history:246:user",
        text: "implement feature",
      },
      {
        type: "reasoning",
        id: "history:247:reasoning",
        text: "Reading existing code",
      },
      {
        type: "tool_call",
        id: "history:247:tool:0",
        callId: "history:247:tool:0",
        name: "read_file",
        status: "completed",
        error: null,
        detail: { type: "read", filePath: "/repo/a.ts" },
      },
      {
        type: "compaction",
        id: "history:265:compaction",
        status: "completed",
        trigger: "auto",
        preTokens: 527782,
        timestamp: "2026-12-09T17:31:01.000Z",
      },
      {
        type: "reasoning",
        id: "history:266:reasoning",
        text: "Resuming after compaction",
      },
      {
        type: "tool_call",
        id: "history:266:tool:0",
        callId: "history:266:tool:0",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/repo/b.ts" },
      },
      {
        type: "assistant_message",
        id: "history:646:assistant",
        text: "Final complete answer",
      },
    ];

    const merged = mergeReplayCompactionsIntoTimeline({
      items,
      compactions: [
        {
          stepIndex: 265,
          status: "completed",
          trigger: "auto",
          preTokens: 527782,
          timestamp: "2026-12-09T17:31:01.000Z",
        },
      ],
      userStepIndices: [0, 246],
      transcriptTimeline,
    });

    expect(
      merged.map((item) =>
        item.type === "compaction"
          ? `compaction:${item.id}:${item.trigger}`
          : item.id,
      ),
    ).toEqual([
      "u0",
      "a0",
      "u1",
      "r1",
      "t1",
      "compaction:history:265:compaction:auto",
      "r2",
      "t2",
      "a1",
    ]);
  });

  it("self-corrects mid-turn compaction alignment when ACP merges or drops adjacent transcript items", () => {
    const items: TranscriptTimelineItem[] = [
      { type: "user_message", id: "u0", messageId: "u0", text: "go" },
      { type: "reasoning", id: "r-merged", text: "Step one reasoning" },
      {
        type: "tool_call",
        id: "t-before",
        callId: "t-before",
        name: "run_command",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "npm test" },
      },
      {
        type: "tool_call",
        id: "t-after",
        callId: "t-after",
        name: "run_command",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "npm run lint" },
      },
      {
        type: "assistant_message",
        id: "a0",
        messageId: "a0",
        text: "all good",
      },
    ];

    // Transcript had an extra reasoning block before `t-before`, shifting index by +1
    const transcriptTimeline: TranscriptTimelineItem[] = [
      { type: "user_message", id: "history:10:user", text: "go" },
      {
        type: "reasoning",
        id: "history:11:reasoning",
        text: "Step one reasoning",
      },
      {
        type: "reasoning",
        id: "history:12:reasoning",
        text: "Another intermediate thought",
      },
      {
        type: "tool_call",
        id: "history:12:tool:0",
        callId: "history:12:tool:0",
        name: "run_command",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "npm test" },
      },
      {
        type: "compaction",
        id: "history:15:compaction",
        status: "completed",
        trigger: "auto",
      },
      {
        type: "tool_call",
        id: "history:16:tool:0",
        callId: "history:16:tool:0",
        name: "run_command",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "npm run lint" },
      },
      {
        type: "assistant_message",
        id: "history:17:assistant",
        text: "all good",
      },
    ];

    const merged = mergeReplayCompactionsIntoTimeline({
      items,
      compactions: [{ stepIndex: 15, status: "completed", trigger: "auto" }],
      userStepIndices: [10],
      transcriptTimeline,
    });

    expect(
      merged.map((item) => (item.type === "compaction" ? "COMPACT" : item.id)),
    ).toEqual(["u0", "r-merged", "t-before", "COMPACT", "t-after", "a0"]);
  });

  it("places DB-only mid-turn compactions before trailing steps and preserves multiple compactions in order", () => {
    const items: TranscriptTimelineItem[] = [
      { type: "user_message", id: "u0", messageId: "u0", text: "task" },
      { type: "reasoning", id: "r1", text: "first" },
      { type: "reasoning", id: "r2", text: "second" },
      { type: "assistant_message", id: "a0", messageId: "a0", text: "final" },
    ];

    const merged = mergeReplayCompactionsIntoTimeline({
      items,
      compactions: [
        { stepIndex: 20, status: "completed", trigger: "auto" },
        { stepIndex: 25, status: "completed", trigger: "auto" },
      ],
      userStepIndices: [10],
      dbStepTypes: [
        { stepIndex: 10, stepType: 14 },
        { stepIndex: 11, stepType: 15 },
        { stepIndex: 20, stepType: 23 },
        { stepIndex: 21, stepType: 15 },
        { stepIndex: 25, stepType: 23 },
        { stepIndex: 30, stepType: 15 },
      ],
    });

    const compactIndices = merged.flatMap((item, idx) =>
      item.type === "compaction" ? [idx] : [],
    );
    expect(compactIndices).toHaveLength(2);
    expect(compactIndices[0]!).toBeLessThan(compactIndices[1]!);
    expect(compactIndices[1]!).toBeLessThan(merged.length - 1);
    expect(merged[merged.length - 1]).toMatchObject({
      type: "assistant_message",
      text: "final",
    });
  });
});
