import path from "node:path";
import { z } from "zod";
import type {
  SwarmBoardPost,
  SwarmBoardSnapshot,
  SwarmMember,
  SwarmMemberPhase,
  SwarmPlan,
  SwarmSubagentSummary,
} from "../../shared/swarm.js";
import {
  JsonlLines,
  openActivityFile,
  READ_CHUNK_BYTES,
  readFailure,
  type ActivityFile,
  type ReadStatus,
} from "./activity-file.js";
import {
  clippedText,
  decodeTranscriptArgs,
  defaultTranscriptPath,
  ERROR_NOTICE_RE,
  extractSystemMessageBody,
  genericToolStatus,
  IDLE_NOTICE_RE,
  isSafeSessionId,
  parseCreatedSubagent,
  parseInvokeSubagentInput,
  parseManagedSubagentsList,
  parseManageSubagentsInput,
  parseRawStep,
  parseRawToolCalls,
  parseSendMessageInput,
  resolveChildTranscriptPath,
  SENDER_RE,
  stripTimestampHeaders,
  SUBAGENT_CREATED_MARKER,
  trimmedString,
  type JsonValue,
} from "./subagent-transcript.js";

export const MAX_BOARD_POSTS = 200;
const MAX_POST_TEXT_LENGTH = 4096;
const MAX_PROMPT_LENGTH = 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_JSONL_BYTES = 16 * 1024 * 1024;

const swarmMetaSchema = z.object({
  version: z.number().optional(),
  backend: z.string().optional(),
  swarm_id: z.string().optional(),
  created_at: z.string().optional(),
});

const rawSwarmMemberSchema = z.object({
  conversation_id: z.string().min(1),
  role: z.string().optional(),
  desired_state: z.string().optional(),
  desired_model: z.string().optional(),
  applied_model: z.string().optional(),
  workspace_mode: z.string().optional(),
  workspace: z.string().optional(),
  phase: z.string().optional(),
  wake_mode: z.string().optional(),
  killed: z.boolean().optional(),
  last_read_seq: z.number().int().nonnegative().optional(),
  model: z.string().optional(),
});

const rawMembersFileSchema = z.object({
  title: z.string().optional(),
  members: z.record(z.string(), z.unknown()).optional(),
});

const rawPlanSchema = z.object({
  goal: z.object({ title: z.string(), line: z.string() }),
  tasks: z.record(z.string(), z.string()),
  threads: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      goal: z.string(),
      tasks: z.array(z.string()),
    }),
  ),
});

const rawBoardPostSchema = z.object({
  seq: z.number().int().nonnegative(),
  agent: z.string(),
  text: z.string(),
  time: z.string(),
  kind: z.string().optional(),
});

function swarmFile(
  appDataDir: string,
  sessionId: string,
  name: string,
): ActivityFile {
  const filePath = path.join(
    appDataDir,
    "brain",
    sessionId,
    ".system_generated",
    "swarm",
    name,
  );
  return { appDataDir, sessionId, filePath };
}

function transcript(appDataDir: string, sessionId: string): ActivityFile {
  return {
    appDataDir,
    sessionId,
    filePath: defaultTranscriptPath(appDataDir, sessionId),
  };
}

function phaseFromWakeMode(rawWakeMode: string | undefined): SwarmMemberPhase {
  const wakeMode = rawWakeMode?.trim().toLowerCase();
  return wakeMode === "mentions" || wakeMode === "anything"
    ? "waiting"
    : "working";
}

function normalizePhase(
  rawPhase: string | undefined,
  rawDesiredState: string | undefined,
  rawWakeMode: string | undefined,
  killed: boolean,
): SwarmMemberPhase {
  const desiredState = rawDesiredState?.trim().toLowerCase();
  if (killed || desiredState === "killed") return "killed";
  const phase = rawPhase?.trim().toLowerCase();
  switch (phase) {
    case "working":
      return "working";
    case "waiting":
    case "parked":
    case "idle":
      return "waiting";
    case "stopped":
    case "exited":
    case "closed":
      return "stopped";
    case "killed":
      return "killed";
    case "running":
    case "starting":
      return phaseFromWakeMode(rawWakeMode);
  }
  switch (desiredState) {
    case "stopped":
      return "stopped";
    case "running":
      return phaseFromWakeMode(rawWakeMode);
    default:
      return "unknown";
  }
}

interface ReadOptions {
  signal?: AbortSignal;
  isEnabled?: () => boolean;
  strict?: boolean;
  cache?: SwarmStateCache;
}

interface FileStamp {
  path: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

function toStamp(
  filePath: string,
  info: { size: number; mtimeMs: number; ctimeMs: number; ino: number },
): FileStamp {
  return {
    path: filePath,
    size: info.size,
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    ino: info.ino,
  };
}

function sameStamp(cached: FileStamp | undefined, stamp: FileStamp): boolean {
  return (
    cached !== undefined &&
    cached.path === stamp.path &&
    cached.size === stamp.size &&
    cached.mtimeMs === stamp.mtimeMs &&
    cached.ctimeMs === stamp.ctimeMs &&
    cached.ino === stamp.ino
  );
}

function checkActive(options: ReadOptions) {
  options.signal?.throwIfAborted();
  if (options.isEnabled && !options.isEnabled())
    throw new Error("Local activity disabled");
}

function handleReadError(error: unknown, options: ReadOptions) {
  if (options.strict && (error as NodeJS.ErrnoException)?.code !== "ENOENT")
    throw error;
}

async function readJsonFile(
  file: ActivityFile,
  options: ReadOptions,
): Promise<{ data: unknown; mtimeMs: number } | null | undefined> {
  let handle;
  try {
    checkActive(options);
    const opened = await openActivityFile(file, options.signal);
    handle = opened.handle;
    checkActive(options);
    const info = opened.info;
    if (info.size > MAX_JSON_BYTES) throw new Error("Activity JSON too large");
    const raw = await handle.readFile({
      encoding: "utf8",
      signal: options.signal,
    });
    return { data: JSON.parse(raw), mtimeMs: info.mtimeMs };
  } catch (error) {
    handleReadError(error, options);
    return readFailure(error) === "missing" ? null : undefined;
  } finally {
    await handle?.close();
  }
}

async function visitJsonlLines(
  file: ActivityFile,
  onLine: (line: string) => void,
  options: ReadOptions,
  shouldRead?: (stamp: FileStamp) => boolean,
): Promise<FileStamp | null> {
  let handle;
  try {
    checkActive(options);
    const opened = await openActivityFile(file, options.signal);
    handle = opened.handle;
    checkActive(options);
    const info = opened.info;
    const stamp = toStamp(file.filePath, info);
    if (shouldRead && !shouldRead(stamp)) return stamp;
    let offset = Math.max(0, info.size - MAX_JSONL_BYTES);
    const lines = new JsonlLines(offset > 0);
    while (offset < info.size) {
      checkActive(options);
      const buffer = Buffer.allocUnsafe(
        Math.min(READ_CHUNK_BYTES, info.size - offset),
      );
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) throw new Error("File truncated during read");
      offset += bytesRead;
      lines.push(buffer.subarray(0, bytesRead), onLine);
    }
    lines.flush(onLine);
    return stamp;
  } catch (error) {
    handleReadError(error, options);
    return null;
  } finally {
    await handle?.close();
  }
}

export interface SwarmMembersAndPlan {
  title?: string;
  plan?: SwarmPlan;
  members: SwarmMember[];
  status: ReadStatus;
  complete: boolean;
  mtimeMs: number;
}

export async function readSwarmMembersAndPlan(
  appDataDir: string,
  nativeSessionId: string,
  options: ReadOptions = {},
): Promise<SwarmMembersAndPlan> {
  if (!isSafeSessionId(nativeSessionId))
    return { status: "error", complete: false, members: [], mtimeMs: 0 };
  const [membersFile, planFile] = await Promise.all([
    readJsonFile(
      swarmFile(appDataDir, nativeSessionId, "members.json"),
      options,
    ),
    readJsonFile(swarmFile(appDataDir, nativeSessionId, "plan.json"), options),
  ]);
  const parsedPlan = planFile ? rawPlanSchema.safeParse(planFile.data) : null;
  const plan = parsedPlan?.success ? parsedPlan.data : undefined;

  const parsedMembersFile = membersFile
    ? rawMembersFileSchema.safeParse(membersFile.data)
    : null;
  const status =
    planFile === undefined
      ? "error"
      : parsedMembersFile?.success
        ? "ok"
        : membersFile === null
          ? "missing"
          : "error";

  const members: SwarmMember[] = [];
  const rawMembers = parsedMembersFile?.success
    ? parsedMembersFile.data.members
    : undefined;
  let complete =
    status === "missing" || (status === "ok" && rawMembers !== undefined);
  for (const [name, entry] of Object.entries(rawMembers ?? {})) {
    const parsed = rawSwarmMemberSchema.safeParse(entry);
    if (!parsed.success || !isSafeSessionId(parsed.data.conversation_id)) {
      complete = false;
      continue;
    }
    const raw = parsed.data;
    const phase = normalizePhase(
      raw.phase,
      raw.desired_state,
      raw.wake_mode,
      raw.killed === true,
    );
    const role = trimmedString(raw.role);
    const model =
      trimmedString(raw.applied_model) ??
      trimmedString(raw.model) ??
      trimmedString(raw.desired_model);
    const desiredState = trimmedString(raw.desired_state);
    const workspaceMode = trimmedString(raw.workspace_mode);
    const workspace = trimmedString(raw.workspace);
    const task = trimmedString(plan?.tasks[name]);
    members.push({
      name,
      conversationId: raw.conversation_id,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(desiredState ? { desiredState } : {}),
      ...(workspaceMode ? { workspaceMode } : {}),
      ...(workspace ? { workspace } : {}),
      phase,
      killed: phase === "killed",
      ...(raw.last_read_seq !== undefined
        ? { lastReadSeq: raw.last_read_seq }
        : {}),
      ...(task ? { task } : {}),
    });
  }

  const title = parsedMembersFile?.success
    ? trimmedString(parsedMembersFile.data.title)
    : undefined;
  const mtimeMs = Math.max(membersFile?.mtimeMs ?? 0, planFile?.mtimeMs ?? 0);
  return {
    ...(title ? { title } : {}),
    ...(plan ? { plan } : {}),
    members,
    status,
    complete,
    mtimeMs,
  };
}

interface BoardResult {
  board: SwarmBoardPost[];
  totalBoardCount: number;
  boardTruncated: boolean;
  mtimeMs: number | null;
}

interface CachedTranscriptScan {
  entries: SwarmSubagentSummary[];
  childLogs: Array<[string, ActivityFile]>;
  receivedReply: string[];
}

export interface SwarmStateCache {
  entry?: FileStamp & { result: BoardResult };
  transcript?: FileStamp & CachedTranscriptScan;
  children?: Map<string, FileStamp & { settled: boolean }>;
}

async function readBoardPosts(
  file: ActivityFile,
  options: ReadOptions,
): Promise<BoardResult> {
  let size = 0;
  let cached: BoardResult | undefined;
  const board: SwarmBoardPost[] = [];
  let totalBoardCount = 0;

  const meta = await visitJsonlLines(
    file,
    (line) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(line);
      } catch {
        return;
      }
      const parsed = rawBoardPostSchema.safeParse(parsedJson);
      if (!parsed.success) return;
      totalBoardCount += 1;
      const kind = trimmedString(parsed.data.kind);
      board.push({
        seq: parsed.data.seq,
        agent: parsed.data.agent,
        text: clippedText(parsed.data.text, MAX_POST_TEXT_LENGTH),
        time: parsed.data.time,
        ...(kind ? { kind } : {}),
      });
      if (board.length > MAX_BOARD_POSTS) {
        board.shift();
      }
    },
    options,
    (stamp) => {
      size = stamp.size;
      const entry = options.cache?.entry;
      if (sameStamp(entry, stamp)) {
        cached = entry!.result;
        return false;
      }
      return true;
    },
  );
  checkActive(options);
  if (cached) return cached;
  const result: BoardResult = {
    board,
    totalBoardCount,
    boardTruncated: size > MAX_JSONL_BYTES || totalBoardCount > MAX_BOARD_POSTS,
    mtimeMs: meta?.mtimeMs ?? null,
  };
  if (options.cache) {
    options.cache.entry = meta ? { ...meta, result } : undefined;
  }
  return result;
}

interface PendingRootCall {
  name: string;
  args: JsonValue;
}

async function readChildTranscriptSettlement(
  transcriptPath: ActivityFile,
  options: ReadOptions,
  childId: string,
): Promise<{ settled: boolean; mtimeMs: number | null }> {
  let cachedSettled: boolean | undefined;
  let sawPlanner = false;
  let lastPlannerHadToolCalls = false;
  let lastPlannerStatus: string | undefined;
  let pendingCalls = 0;

  const meta = await visitJsonlLines(
    transcriptPath,
    (line) => {
      const step = parseRawStep(line);
      if (!step) return;
      if (step.type === "PLANNER_RESPONSE") {
        sawPlanner = true;
        lastPlannerStatus =
          typeof step.status === "string" ? step.status : undefined;
        const calls =
          lastPlannerStatus === "ERROR" || lastPlannerStatus === "CANCELED"
            ? []
            : parseRawToolCalls(step);
        lastPlannerHadToolCalls = calls.length > 0;
        pendingCalls = calls.length;
        return;
      }
      if (step.type === "GENERIC" && pendingCalls > 0) {
        pendingCalls -= 1;
      }
    },
    options,
    (stamp) => {
      const entry = options.cache?.children?.get(childId);
      if (sameStamp(entry, stamp)) {
        cachedSettled = entry!.settled;
        return false;
      }
      return true;
    },
  );
  checkActive(options);

  if (meta === null) {
    options.cache?.children?.delete(childId);
    return { settled: true, mtimeMs: null };
  }
  if (cachedSettled !== undefined) {
    return { settled: cachedSettled, mtimeMs: meta.mtimeMs };
  }
  const settled =
    pendingCalls === 0 &&
    ((sawPlanner &&
      !lastPlannerHadToolCalls &&
      lastPlannerStatus !== "ERROR") ||
      lastPlannerStatus === "CANCELED");
  if (options.cache) {
    options.cache.children ??= new Map();
    options.cache.children.set(childId, { ...meta, settled });
  }
  return { settled, mtimeMs: meta.mtimeMs };
}

async function readTranscriptSubagents(
  appDataDir: string,
  nativeSessionId: string,
  excludedIds: Set<string>,
  options: ReadOptions,
): Promise<{ subagents: SwarmSubagentSummary[]; mtimeMs: number | null }> {
  const transcriptPath = transcript(appDataDir, nativeSessionId);
  let cachedScan: CachedTranscriptScan | undefined;
  const byId = new Map<string, SwarmSubagentSummary>();
  const childLogs = new Map<string, ActivityFile>();
  const pending: PendingRootCall[] = [];
  const receivedReply = new Set<string>();

  const meta = await visitJsonlLines(
    transcriptPath,
    (line) => {
      const step = parseRawStep(line);
      if (!step) return;
      if (step.type === "PLANNER_RESPONSE") {
        pending.length = 0;
        const stepStatus =
          typeof step.status === "string" ? step.status : undefined;
        if (stepStatus === "ERROR" || stepStatus === "CANCELED") return;
        for (const call of parseRawToolCalls(step)) {
          const name = typeof call.name === "string" ? call.name : "tool";
          pending.push({ name, args: decodeTranscriptArgs(call.args) });
        }
        return;
      }
      if (step.type === "SYSTEM_MESSAGE" && typeof step.content === "string") {
        const sender = SENDER_RE.exec(step.content)?.[1];
        if (!sender) return;
        if (sender === "system") {
          const body = extractSystemMessageBody(step.content);
          const id =
            IDLE_NOTICE_RE.exec(body)?.[1] ?? ERROR_NOTICE_RE.exec(body)?.[1];
          if (!id) return;
          const target = byId.get(id);
          if (target && target.status !== "closed") target.status = "idle";
          receivedReply.delete(id);
          return;
        }
        const target = byId.get(sender);
        if (target && target.status === "running") {
          receivedReply.add(sender);
        }
        return;
      }
      if (step.type !== "GENERIC") return;
      const call = pending.shift();
      if (!call) return;
      const rawContent =
        typeof step.content === "string"
          ? stripTimestampHeaders(step.content)
          : "";
      const status = genericToolStatus(
        typeof step.status === "string" ? step.status : undefined,
      );
      if (
        call.name === "invoke_subagent" &&
        rawContent.includes(SUBAGENT_CREATED_MARKER)
      ) {
        const created = parseCreatedSubagent(rawContent);
        if (!created || created.conversationId === nativeSessionId) return;
        const sessionId = created.conversationId;
        const filePath = resolveChildTranscriptPath(
          appDataDir,
          sessionId,
          created.logAbsoluteUri,
        );
        if (!filePath) return;
        childLogs.set(sessionId, { appDataDir, sessionId, filePath });
        const parsed = parseInvokeSubagentInput(call.args);
        const prompt = parsed?.prompt
          ? clippedText(parsed.prompt, MAX_PROMPT_LENGTH)
          : undefined;
        receivedReply.delete(created.conversationId);
        byId.set(created.conversationId, {
          conversationId: created.conversationId,
          ...(parsed?.role ? { role: parsed.role } : {}),
          ...(parsed?.typeName ? { typeName: parsed.typeName } : {}),
          status: "running",
          ...(prompt ? { prompt } : {}),
        });
        return;
      }
      if (call.name === "manage_subagents" && status === "completed") {
        const managed = parseManageSubagentsInput(call.args);
        if (managed?.action === "kill" && managed.conversationIds) {
          for (const id of managed.conversationIds) {
            const target = byId.get(id);
            if (target) target.status = "closed";
          }
        } else if (managed?.action === "kill_all") {
          for (const target of byId.values()) target.status = "closed";
        } else if (managed?.action === "list") {
          const list = parseManagedSubagentsList(rawContent);
          for (const entry of list ?? []) {
            const target = byId.get(entry.conversationId);
            if (
              target &&
              target.status !== "closed" &&
              entry.state === "idle"
            ) {
              target.status = "idle";
            }
          }
        }
        return;
      }
      if (call.name === "send_message" && status === "completed") {
        const recipient = parseSendMessageInput(call.args)?.recipient;
        if (!recipient) return;
        receivedReply.delete(recipient);
        const target = byId.get(recipient);
        if (target && target.status === "idle") target.status = "running";
      }
    },
    options,
    (stamp) => {
      const entry = options.cache?.transcript;
      if (sameStamp(entry, stamp)) {
        cachedScan = entry;
        return false;
      }
      return true;
    },
  );
  checkActive(options);

  if (meta === null) {
    if (options.cache) {
      options.cache.transcript = undefined;
      options.cache.children?.clear();
    }
    return { subagents: [], mtimeMs: null };
  }

  const scan: CachedTranscriptScan = cachedScan ?? {
    entries: [...byId.values()],
    childLogs: [...childLogs.entries()],
    receivedReply: [...receivedReply],
  };
  if (options.cache && !cachedScan) {
    options.cache.transcript = { ...meta, ...scan };
  }

  const filteredById = new Map<string, SwarmSubagentSummary>();
  for (const entry of scan.entries) {
    if (excludedIds.has(entry.conversationId)) continue;
    filteredById.set(entry.conversationId, { ...entry });
  }
  const childLogMap = new Map(scan.childLogs);
  const replySet = new Set(scan.receivedReply);
  if (options.cache?.children) {
    for (const id of options.cache.children.keys()) {
      if (!replySet.has(id)) options.cache.children.delete(id);
    }
  }

  let maxMtimeMs: number | null = meta.mtimeMs;
  for (const id of replySet) {
    const target = filteredById.get(id);
    if (!target || target.status !== "running") continue;
    const childResult = await readChildTranscriptSettlement(
      childLogMap.get(id)!,
      options,
      id,
    );
    if (childResult.settled) target.status = "idle";
    if (childResult.mtimeMs !== null) {
      maxMtimeMs = Math.max(maxMtimeMs, childResult.mtimeMs);
    }
  }

  return { subagents: [...filteredById.values()], mtimeMs: maxMtimeMs };
}

export async function readSwarmBoardState(
  appDataDir: string,
  nativeSessionId: string,
  options: ReadOptions = {},
): Promise<SwarmBoardSnapshot | null> {
  if (!isSafeSessionId(nativeSessionId)) return null;
  const [metaFile, membersAndPlan, boardResult] = await Promise.all([
    readJsonFile(swarmFile(appDataDir, nativeSessionId, "swarm.json"), options),
    readSwarmMembersAndPlan(appDataDir, nativeSessionId, options),
    readBoardPosts(
      swarmFile(appDataDir, nativeSessionId, "board.jsonl"),
      options,
    ),
  ]);

  const parsedMeta = metaFile ? swarmMetaSchema.safeParse(metaFile.data) : null;
  const meta = parsedMeta?.success ? parsedMeta.data : undefined;

  const memberIds = new Set(
    membersAndPlan.members.map((member) => member.conversationId),
  );
  const { subagents, mtimeMs: transcriptMtimeMs } =
    await readTranscriptSubagents(
      appDataDir,
      nativeSessionId,
      memberIds,
      options,
    );

  const hasSwarmData =
    meta !== undefined ||
    membersAndPlan.members.length > 0 ||
    membersAndPlan.title !== undefined ||
    membersAndPlan.plan !== undefined ||
    boardResult.totalBoardCount > 0;
  if (!hasSwarmData && subagents.length === 0) {
    return null;
  }

  const maxMtimeMs = Math.max(
    metaFile?.mtimeMs ?? 0,
    membersAndPlan.mtimeMs,
    boardResult.mtimeMs ?? 0,
    subagents.length > 0 ? (transcriptMtimeMs ?? 0) : 0,
  );

  const swarmId = trimmedString(meta?.swarm_id);
  const backend = trimmedString(meta?.backend);
  const createdAt = trimmedString(meta?.created_at);

  return {
    ...(swarmId ? { swarmId } : {}),
    ...(membersAndPlan.title ? { title: membersAndPlan.title } : {}),
    ...(backend ? { backend } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(membersAndPlan.plan ? { plan: membersAndPlan.plan } : {}),
    members: membersAndPlan.members,
    board: boardResult.board,
    totalBoardCount: boardResult.totalBoardCount,
    boardTruncated: boardResult.boardTruncated,
    subagents,
    updatedAt: new Date(maxMtimeMs).toISOString(),
  };
}
