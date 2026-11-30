import { createReadStream, type Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createInterface } from "node:readline";

import {
  createTraceId,
  LangfuseOtelSpanAttributes,
  propagateAttributes,
  startObservation,
  type LangfuseAgent,
  type LangfuseGenerationAttributes,
  type LangfuseObservation,
} from "@langfuse/tracing";
import { TraceFlags, type SpanContext } from "@opentelemetry/api";

import type { Config } from "./config.js";
import {
  currentIdSeed,
  deterministicSpanId,
  deterministicTraceId,
  seedIds,
  withSpanSeed,
} from "./instrumentation.js";
import { parseArgs, parseSession } from "./parse.js";
import {
  loadIncrementalState,
  loadUploadedTurnIds,
  markTurnUploaded,
  saveIncrementalState,
  withRolloutLock,
  type RolloutExportState,
  type TurnExportState,
} from "./sidecar.js";
import { skillsForToolCall, traceTags } from "./skills.js";
import type {
  EventMsgPayload,
  ModelStep,
  RolloutLine,
  SessionMeta,
  SystemPrompt,
  TokenUsage,
  ToolCall,
  ToolDefinition,
  Turn,
} from "./types.js";
import { debugLog, toText } from "./utils.js";

async function loadSession(file: string): Promise<RolloutLine[]> {
  const lines: RolloutLine[] = [];
  const input = createReadStream(file, { encoding: "utf-8" });
  for await (const raw of createInterface({ input, crlfDelay: Infinity })) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      lines.push(JSON.parse(trimmed) as RolloutLine);
    } catch {
      // skip malformed lines rather than aborting the whole upload
    }
  }
  return lines;
}

type SubagentRollout = {
  threadId: string;
  parentThreadId?: string;
  file: string;
  startTime: number;
  nickname?: string;
};

export type SubagentIndex = {
  byParent: Map<string, SubagentRollout[]>;
  byThread: Map<string, SubagentRollout>;
};

async function readSessionMeta(
  file: string,
): Promise<
  { threadId: string; parentThreadId?: string; startTime: number; nickname?: string } | undefined
> {
  let handle;
  try {
    handle = await fs.open(file, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf-8");
    const newline = text.indexOf("\n");
    const line = newline === -1 ? text : text.slice(0, newline);
    const parsed = JSON.parse(line) as RolloutLine;
    if (parsed.type !== "session_meta") return undefined;
    const p = parsed.payload as {
      id?: string;
      parent_thread_id?: string | null;
      agent_nickname?: string | null;
      source?: { subagent?: { thread_spawn?: { agent_nickname?: string | null } } };
    };
    if (typeof p.id !== "string") return undefined;
    const ts = Date.parse(parsed.timestamp);
    const nickname = p.agent_nickname ?? p.source?.subagent?.thread_spawn?.agent_nickname;
    return {
      threadId: p.id,
      parentThreadId: typeof p.parent_thread_id === "string" ? p.parent_thread_id : undefined,
      startTime: Number.isFinite(ts) ? ts : 0,
      nickname: typeof nickname === "string" && nickname ? nickname : undefined,
    };
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

export async function buildSubagentIndex(
  rolloutFile: string,
  options: { includeEarlierDays?: boolean } = {},
): Promise<SubagentIndex> {
  const root = path.resolve(path.dirname(rolloutFile), "../../..");
  const fromDay = path.relative(root, path.dirname(rolloutFile));
  const bounded = !options.includeEarlierDays && /^\d{4}\/\d{2}\/\d{2}$/.test(fromDay);
  const index: SubagentIndex = { byParent: new Map(), byThread: new Map() };

  async function walk(dir: string, rel: string): Promise<void> {
    if (bounded && rel && rel < fromDay.slice(0, rel.length)) return;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, rel ? `${rel}/${entry.name}` : entry.name);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const meta = await readSessionMeta(full);
      if (!meta) continue;
      if (index.byThread.has(meta.threadId)) continue;
      const rollout: SubagentRollout = {
        threadId: meta.threadId,
        parentThreadId: meta.parentThreadId,
        file: full,
        startTime: meta.startTime,
        nickname: meta.nickname,
      };
      index.byThread.set(meta.threadId, rollout);
      if (!meta.parentThreadId) continue;
      index.byParent.set(meta.parentThreadId, [
        ...(index.byParent.get(meta.parentThreadId) ?? []),
        rollout,
      ]);
    }
  }

  await walk(root, "");
  return index;
}

function turnIndexByNickname(turns: Turn[]): Map<string, number> {
  const byNickname = new Map<string, number>();
  const ambiguous = new Set<string>();
  turns.forEach((turn, index) => {
    for (const tc of turn.steps.flatMap((s) => s.toolCalls)) {
      if (tc.name !== "spawn_agent" || tc.output == null) continue;
      const out = parseArgs(toText(tc.output));
      const nickname =
        out !== null && typeof out === "object"
          ? (out as { nickname?: unknown }).nickname
          : undefined;
      if (typeof nickname !== "string" || !nickname) continue;
      if (byNickname.has(nickname) && byNickname.get(nickname) !== index) {
        ambiguous.add(nickname);
      }
      byNickname.set(nickname, index);
    }
  });
  for (const nickname of ambiguous) byNickname.delete(nickname);
  return byNickname;
}

function turnIndexAt(turns: Turn[], startTime: number): number {
  const running = turns.findIndex((t) => startTime >= t.startTime && startTime <= t.endTime);
  if (running !== -1) return running;
  let last = 0;
  for (let i = 0; i < turns.length; i++) {
    if (turns[i].startTime <= startTime) last = i;
  }
  return last;
}

/**
 * Placeholder parent span id used to pin a deterministic trace id on a root
 * span (the pattern the Langfuse SDK documents for custom trace ids). The id
 * never exists as a real span, so Langfuse still renders the turn as the
 * trace root.
 */
const SEED_PARENT_SPAN_ID = "0123456789abcdef";

/**
 * Derive the deterministic trace id for a turn from `config.trace_seed`.
 *
 * Main-thread turn N (1-based, rollout order):  createTraceId(`${seed}:${N}`)
 * Subagent-thread turn N:                       createTraceId(`${seed}:${threadId}:${N}`)
 *
 * The main-thread form deliberately excludes the thread id so external systems
 * can precompute trace ids (hex(sha256(seed)).slice(0, 32)) before the Codex
 * thread exists. Returns `undefined` (auto-generated ids) when no seed is set
 * or derivation fails — the hook must never block an upload.
 */
async function seededTraceParent(
  config: Config,
  sessionMeta: SessionMeta,
  turnNumber: number,
): Promise<SpanContext | undefined> {
  if (!config.trace_seed) return undefined;
  try {
    const seed = sessionMeta.isSubagentThread
      ? `${config.trace_seed}:${sessionMeta.sessionId}:${turnNumber}`
      : `${config.trace_seed}:${turnNumber}`;
    return {
      traceId: await createTraceId(seed),
      spanId: SEED_PARENT_SPAN_ID,
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
    };
  } catch (error) {
    debugLog("failed to derive seeded trace id; falling back to auto-generated:", error);
    if (config.fail_on_error) throw error;
    return undefined;
  }
}

function isTokenCount(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function toUsageDetails(
  usage: TokenUsage | undefined,
): LangfuseGenerationAttributes["usageDetails"] {
  if (!usage) return undefined;
  const {
    input_tokens: input,
    output_tokens: output,
    total_tokens: total,
    cached_input_tokens: cached,
    reasoning_output_tokens: reasoning,
  } = usage;

  if (
    !isTokenCount(input) ||
    !isTokenCount(output) ||
    !isTokenCount(total) ||
    total !== input + output
  ) {
    debugLog("dropping usage: missing or inconsistent token counts", usage);
    return undefined;
  }
  if (
    (cached !== undefined && (!isTokenCount(cached) || cached > input)) ||
    (reasoning !== undefined && (!isTokenCount(reasoning) || reasoning > output))
  ) {
    debugLog("dropping usage: implausible cached/reasoning details", usage);
    return undefined;
  }

  // The runtime supports this documented shape, but the SDK type still
  // exposes only its legacy camelCase usage interface.
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: total,
    ...(cached !== undefined ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(reasoning !== undefined
      ? { completion_tokens_details: { reasoning_tokens: reasoning } }
      : {}),
  } as unknown as LangfuseGenerationAttributes["usageDetails"];
}

function buildGenerationOutput(step: ModelStep): Record<string, unknown> | undefined {
  const output: Record<string, unknown> = {};
  if (step.text) output.content = step.text;
  if (step.reasoning) output.reasoning = step.reasoning;
  if (step.toolCalls.length > 0) {
    output.tool_calls = step.toolCalls.map((tc) => ({
      id: tc.callId,
      name: tc.name,
      arguments: tc.args,
    }));
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function toolObservationName(tc: ToolCall): string {
  const skill = skillsForToolCall(tc)[0];
  if (skill) return `skill:${skill}`;
  if (tc.mcp) return `${tc.mcp.server}.${tc.mcp.tool}`;
  return tc.name || "tool";
}

function systemPromptText(systemPrompt: SystemPrompt | undefined): string | undefined {
  if (!systemPrompt) return undefined;
  const segments = [
    systemPrompt.baseInstructions,
    ...systemPrompt.developerMessages,
    ...systemPrompt.injectedContext,
  ].filter((segment): segment is string => typeof segment === "string" && segment.length > 0);
  return segments.length > 0 ? segments.join("\n\n") : undefined;
}

function systemPromptMetadata(systemPrompt: SystemPrompt): Record<string, unknown> {
  const baseChars = systemPrompt.baseInstructions?.length ?? 0;
  const developerChars = systemPrompt.developerMessages.reduce((n, m) => n + m.length, 0);
  const injectedChars = systemPrompt.injectedContext.reduce((n, m) => n + m.length, 0);
  return {
    "codex.system_prompt.total_chars": baseChars + developerChars + injectedChars,
    "codex.system_prompt.base_instructions_chars": baseChars,
    "codex.system_prompt.developer_chars": developerChars,
    "codex.system_prompt.developer_message_count": systemPrompt.developerMessages.length,
    "codex.system_prompt.injected_context_chars": injectedChars,
    "codex.system_prompt.injected_context_count": systemPrompt.injectedContext.length,
    "codex.system_prompt.changed_this_turn": systemPrompt.changed,
  };
}

type ChatMlToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments?: string };
};
type ChatMlThinkingPart = { type: "thinking"; content: string };
type ChatMlMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ContentPart[] }
  | {
      role: "assistant";
      content?: string;
      thinking?: ChatMlThinkingPart[];
      tool_calls?: ChatMlToolCall[];
    }
  | { role: "tool"; tool_call_id: string; name: string; content: string; is_error?: true };

function assistantMessage(step: ModelStep): ChatMlMessage {
  return {
    role: "assistant",
    ...(step.text ? { content: step.text } : {}),
    ...(step.reasoning ? { thinking: [{ type: "thinking", content: step.reasoning }] } : {}),
    ...(step.toolCalls.length > 0
      ? {
          tool_calls: step.toolCalls.map((tc) => ({
            id: tc.callId,
            type: "function" as const,
            function: {
              name: toolObservationName(tc),
              ...(tc.args !== undefined ? { arguments: toText(tc.args) } : {}),
            },
          })),
        }
      : {}),
  };
}

function toolMessages(step: ModelStep): ChatMlMessage[] {
  return step.toolCalls.map((tc) => ({
    role: "tool" as const,
    tool_call_id: tc.callId,
    name: toolObservationName(tc),
    content: tc.output != null ? toText(tc.output) : (tc.error ?? ""),
    ...(tc.error ? { is_error: true as const } : {}),
  }));
}

function turnHistoryMessages(turn: Turn): ChatMlMessage[] {
  const messages: ChatMlMessage[] = [];
  const user = userMessage(turn);
  if (user) messages.push(user);
  for (const step of turn.steps) {
    messages.push(assistantMessage(step));
    messages.push(...toolMessages(step));
  }
  return messages;
}

const messageChars = new WeakMap<ChatMlMessage, number>();

function serializedChars(message: ChatMlMessage): number {
  let chars = messageChars.get(message);
  if (chars === undefined) {
    chars = JSON.stringify(message).length;
    messageChars.set(message, chars);
  }
  return chars;
}

/**
 * The conversation a generation saw, keeping only the most recent messages
 * that fit in `maxChars` (0 = unbounded). Every generation serializes its
 * input onto its span, so an unbounded history costs memory quadratic in the
 * session length and can crash the hook on long sessions.
 */
function boundedConversation(
  earlier: readonly ChatMlMessage[],
  current: readonly ChatMlMessage[],
  maxChars: number,
): ChatMlMessage[] {
  const all = [...earlier, ...current];
  if (maxChars <= 0) return all;
  let used = 0;
  let start = all.length;
  while (start > 0) {
    const chars = serializedChars(all[start - 1]);
    if (used + chars > maxChars) break;
    used += chars;
    start--;
  }
  if (start === 0) return all;
  return [
    {
      role: "system",
      content: `[${start} earlier message(s) omitted: the conversation exceeds max_history_chars (${maxChars})]`,
    },
    ...all.slice(start),
  ];
}

function generationInput(
  systemMessage: string | undefined,
  conversation: ChatMlMessage[],
): ChatMlMessage[] | undefined {
  const messages: ChatMlMessage[] = [];
  if (systemMessage) messages.push({ role: "system", content: systemMessage });
  messages.push(...conversation);
  return messages.length > 0 ? messages : undefined;
}

type ContentPart =
  { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

function toMultimodalContent(
  text: string | undefined,
  images: readonly string[],
): string | ContentPart[] | undefined {
  if (images.length === 0) return text;
  return [
    ...(text ? [{ type: "text" as const, text }] : []),
    ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
  ];
}

function userMessage(turn: Turn): ChatMlMessage | undefined {
  const content = toMultimodalContent(turn.userInput, turn.userImages);
  return content === undefined ? undefined : { role: "user", content };
}

function attachToolDefinitions(
  input: ChatMlMessage[] | undefined,
  tools: ToolDefinition[],
): unknown {
  if (!input || tools.length === 0) return input;
  const [first, ...rest] = input;
  return first ? [{ ...first, tools }, ...rest] : input;
}

function generationEnd(step: ModelStep): number {
  const firstToolCall = step.toolCalls.reduce<number | undefined>(
    (earliest, tc) => (earliest === undefined ? tc.startTime : Math.min(earliest, tc.startTime)),
    undefined,
  );
  return Math.max(step.startTime, Math.min(firstToolCall ?? step.endTime, step.endTime));
}

async function emitTurn(
  turn: Turn,
  sessionMeta: SessionMeta,
  ctx: {
    config: Config;
    rolloutFile: string;
    parentObservation?: LangfuseObservation;
    parentSpanContext?: SpanContext;
    attached?: boolean;
    subagentIndex: SubagentIndex;
    seenThreadIds: Set<string>;
    unannouncedSubagents?: SubagentRollout[];
    inheritableTurnIds?: ReadonlySet<string>;
    historyPrefix?: ChatMlMessage[];
  },
): Promise<void> {
  const isSubagent = sessionMeta.isSubagentThread === true || ctx.parentObservation != null;

  const outerSeed = currentIdSeed();
  seedIds(`${sessionMeta.sessionId}:${turn.turnId ?? "no-turn-id"}`);

  const root = startObservation(
    isSubagent ? "Codex Subagent Turn" : "Codex Turn",
    {
      input: toMultimodalContent(turn.userInput, turn.userImages),
      output: turn.finalOutput,
      level: turn.aborted ? "WARNING" : undefined,
      statusMessage: turn.aborted ? "Turn interrupted by user" : undefined,
      metadata: {
        "codex.turn_id": turn.turnId,
        "codex.thread_id": sessionMeta.sessionId,
        "codex.model": turn.model,
        "codex.reasoning_effort": turn.reasoningEffort,
        "codex.model_provider": sessionMeta.modelProvider,
        "codex.cli_version": sessionMeta.cliVersion,
        "codex.aborted": turn.aborted,
        "codex.tool_call_count": turn.steps.reduce((n, s) => n + s.toolCalls.length, 0),
        ...(ctx.attached && ctx.parentSpanContext
          ? {
              "codex.parent_trace_id": ctx.parentSpanContext.traceId,
              "codex.parent_span_id": ctx.parentSpanContext.spanId,
            }
          : {}),
        ...(turn.systemPrompt ? systemPromptMetadata(turn.systemPrompt) : {}),
        ...(turn.userImages.length ? { "codex.image_count": turn.userImages.length } : {}),
        ...(turn.toolDefinitions.length
          ? { "codex.tool_definition_count": turn.toolDefinitions.length }
          : {}),
      },
    },
    {
      asType: "agent",
      startTime: new Date(turn.startTime),
      parentSpanContext: ctx.parentObservation?.otelSpan.spanContext() ?? ctx.parentSpanContext,
    },
  );

  if (ctx.attached) {
    root.otelSpan.setAttribute(LangfuseOtelSpanAttributes.IS_APP_ROOT, false);
  }

  let failure: unknown;
  try {
    const systemMessage = systemPromptText(turn.systemPrompt);
    const historyPrefix = ctx.historyPrefix ?? [];
    const spawnObservations = new Map<string, LangfuseObservation>();
    const user = userMessage(turn);
    const turnMessages: ChatMlMessage[] = user ? [user] : [];

    for (let i = 0; i < turn.steps.length; i++) {
      const step = turn.steps[i];
      const conversation = boundedConversation(
        historyPrefix,
        turnMessages,
        ctx.config.max_history_chars,
      );
      const generation = startObservation(
        isSubagent ? "LLM Subagent" : "LLM",
        {
          input: attachToolDefinitions(
            generationInput(systemMessage, conversation),
            turn.toolDefinitions,
          ),
          output: buildGenerationOutput(step),
          model: turn.model,
          ...(turn.reasoningEffort
            ? { modelParameters: { reasoning_effort: turn.reasoningEffort } }
            : {}),
          usageDetails: toUsageDetails(step.usage),
          metadata: {
            "codex.step_index": i,
            "codex.reasoning_effort": turn.reasoningEffort,
          },
        },
        {
          asType: "generation",
          startTime: new Date(step.startTime),
          parentSpanContext: root.otelSpan.spanContext(),
        },
      );

      for (const tc of step.toolCalls) {
        const observation = emitToolCall(tc, root.otelSpan.spanContext(), step.endTime);
        if (tc.name === "spawn_agent") spawnObservations.set(tc.callId, observation);
      }

      generation.end(new Date(generationEnd(step)));
      turnMessages.push(assistantMessage(step), ...toolMessages(step));
    }

    const announced: SubagentRollout[] = [];
    for (const threadId of turn.subagentThreadIds) {
      const rollout = ctx.subagentIndex.byThread.get(threadId);
      if (!rollout) {
        debugLog(`subagent rollout not found for thread ${threadId}`);
        continue;
      }
      announced.push(rollout);
    }
    for (const sub of [...announced, ...(ctx.unannouncedSubagents ?? [])]) {
      if (ctx.seenThreadIds.has(sub.threadId)) continue;
      ctx.seenThreadIds.add(sub.threadId);
      const seedBeforeChild = currentIdSeed();
      await convertRollout(sub.file, {
        config: ctx.config,
        parentObservation: spawnObservations.get(turn.subagentSpawnCallIds[sub.threadId]) ?? root,
        subagentIndex: ctx.subagentIndex,
        seenThreadIds: ctx.seenThreadIds,
        ancestorTurnIds: ctx.inheritableTurnIds,
      });
      seedIds(seedBeforeChild);
    }
  } catch (error) {
    failure = error;
    debugLog(`failed to convert turn ${turn.turnId ?? "(no turn id)"}:`, error);
    root.update({
      level: "ERROR",
      statusMessage: `Trace conversion failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }

  root.end(new Date(turn.endTime));
  seedIds(outerSeed);
  if (failure && ctx.config.fail_on_error) throw failure;
}

function emitToolCall(
  tc: ToolCall,
  parentContext: SpanContext,
  fallbackEnd: number,
  spanSeed?: string,
): LangfuseObservation {
  const tool = withSpanSeed(spanSeed, () =>
    startObservation(
      toolObservationName(tc),
      {
        input: tc.args,
        output: tc.output != null ? toText(tc.output) : undefined,
        level: tc.error ? "ERROR" : undefined,
        statusMessage: tc.error,
        metadata: { "codex.call_id": tc.callId, "codex.tool_name": tc.name || "tool" },
      },
      {
        asType: "tool",
        startTime: new Date(tc.startTime),
        parentSpanContext: parentContext,
      },
    ),
  );
  tool.end(new Date(tc.endTime ?? fallbackEnd));
  return tool;
}

async function convertSubagentRollouts(
  turn: Turn,
  ctx: {
    config: Config;
    turnSeed: string;
    subagentIndex: SubagentIndex;
    seenThreadIds: Set<string>;
    unannouncedSubagents?: SubagentRollout[];
    inheritableTurnIds?: ReadonlySet<string>;
    resolvedParentContext: SpanContext;
    toolSpanIds: Record<string, string>;
    hookEvent?: string;
    parentTerminal: boolean;
    onFlush?: () => Promise<void>;
  },
): Promise<boolean> {
  const announced: SubagentRollout[] = [];
  let hasPending = false;
  for (const threadId of turn.subagentThreadIds) {
    const rollout = ctx.subagentIndex.byThread.get(threadId);
    if (!rollout) {
      debugLog(`subagent rollout not found for thread ${threadId}`);
      hasPending = true;
      continue;
    }
    announced.push(rollout);
  }
  const subagents = [...announced, ...(ctx.unannouncedSubagents ?? [])];
  const spawnCallCount = turn.steps.reduce(
    (n, s) => n + s.toolCalls.filter((tc) => tc.name === "spawn_agent").length,
    0,
  );
  if (subagents.length < spawnCallCount) {
    hasPending = true;
  }
  const waitForChildLock = ctx.parentTerminal || ctx.hookEvent === "SubagentStop";
  for (const sub of subagents) {
    if (ctx.seenThreadIds.has(sub.threadId)) continue;
    ctx.seenThreadIds.add(sub.threadId);
    const spawnCallId = turn.subagentSpawnCallIds[sub.threadId];
    const spawnSpanId = spawnCallId
      ? (ctx.toolSpanIds[spawnCallId] ?? deterministicSpanId(`${ctx.turnSeed}:tool:${spawnCallId}`))
      : undefined;
    const subParentContext: SpanContext = {
      traceId: ctx.resolvedParentContext.traceId,
      spanId: spawnSpanId ?? ctx.resolvedParentContext.spanId,
      traceFlags: TraceFlags.SAMPLED,
      isRemote: false,
    };
    const seedBeforeChild = currentIdSeed();
    let childPending = false;
    const runChildConvert = () =>
      convertRollout(sub.file, {
        config: ctx.config,
        parentSpanContext: subParentContext,
        subagentIndex: ctx.subagentIndex,
        seenThreadIds: ctx.seenThreadIds,
        ancestorTurnIds: ctx.inheritableTurnIds,
        hookEvent: ctx.hookEvent,
        isSubagentRollout: true,
        parentTerminal: ctx.parentTerminal,
        onFlush: ctx.onFlush,
        onSubagentStatus: (pending) => {
          childPending = pending;
        },
        onTurnExported: async (subTurnId) => {
          await markTurnUploaded(sub.file, subTurnId);
        },
      });
    try {
      if (ctx.config.incremental_export) {
        await withRolloutLock(
          sub.file,
          runChildConvert,
          waitForChildLock ? { role: "terminal" } : { role: "midturn", timeoutMs: 0 },
        );
      } else {
        await runChildConvert();
      }
    } catch (error) {
      if (error instanceof Error && /rollout lock/i.test(error.message)) {
        childPending = true;
      } else {
        seedIds(seedBeforeChild);
        throw error;
      }
    }
    if (childPending) hasPending = true;
    seedIds(seedBeforeChild);
  }
  return hasPending;
}

async function emitTurnIncremental(
  turn: Turn,
  sessionMeta: SessionMeta,
  ctx: {
    config: Config;
    rolloutFile: string;
    parentSpanContext?: SpanContext;
    attached?: boolean;
    subagentIndex: SubagentIndex;
    seenThreadIds: Set<string>;
    unannouncedSubagents?: SubagentRollout[];
    inheritableTurnIds?: ReadonlySet<string>;
    historyPrefix?: ChatMlMessage[];
    hookEvent?: string;
    promptText?: string;
    terminal: boolean;
    parentTerminal?: boolean;
    interruptedByHook?: boolean;
    turnState: TurnExportState;
    incrementalState: RolloutExportState;
    onFlush?: () => Promise<void>;
  },
): Promise<boolean> {
  const isSubagent = sessionMeta.isSubagentThread === true;
  const turnSeed = `${sessionMeta.sessionId}:${turn.turnId ?? "no-turn-id"}`;
  const outerSeed = currentIdSeed();
  seedIds(turnSeed);

  const isInterrupted = turn.aborted || ctx.interruptedByHook === true;
  const flushAll = ctx.terminal || isInterrupted;
  const shouldEmitRoot = !ctx.turnState.rootEmitted && flushAll;
  const effectiveUserInput = turn.userInput ?? ctx.promptText;

  const traceId =
    ctx.parentSpanContext?.traceId ?? ctx.turnState.traceId ?? deterministicTraceId(turnSeed);
  const rootSpanId = ctx.turnState.rootSpanId ?? deterministicSpanId(`${turnSeed}:root`);
  ctx.turnState.traceId = traceId;
  ctx.turnState.rootSpanId = rootSpanId;

  const resolvedParentContext: SpanContext = {
    traceId,
    spanId: rootSpanId,
    traceFlags: TraceFlags.SAMPLED,
    isRemote: false,
  };

  let root: LangfuseAgent | undefined;
  if (shouldEmitRoot) {
    ctx.turnState.rootEmitted = true;
    root = withSpanSeed(`${turnSeed}:root`, () =>
      startObservation(
        isSubagent ? "Codex Subagent Turn" : "Codex Turn",
        {
          input: toMultimodalContent(effectiveUserInput, turn.userImages),
          output: turn.finalOutput,
          level: isInterrupted ? "WARNING" : undefined,
          statusMessage: turn.aborted
            ? "Turn interrupted by user"
            : isInterrupted
              ? "Turn interrupted"
              : undefined,
          metadata: {
            "codex.turn_id": turn.turnId,
            "codex.thread_id": sessionMeta.sessionId,
            "codex.model": turn.model,
            "codex.reasoning_effort": turn.reasoningEffort,
            "codex.model_provider": sessionMeta.modelProvider,
            "codex.cli_version": sessionMeta.cliVersion,
            "codex.aborted": isInterrupted,
            "codex.tool_call_count": turn.steps.reduce((n, s) => n + s.toolCalls.length, 0),
            ...(ctx.attached && ctx.parentSpanContext
              ? {
                  "codex.parent_trace_id": ctx.parentSpanContext.traceId,
                  "codex.parent_span_id": ctx.parentSpanContext.spanId,
                }
              : {}),
            ...(turn.systemPrompt ? systemPromptMetadata(turn.systemPrompt) : {}),
            ...(turn.userImages.length ? { "codex.image_count": turn.userImages.length } : {}),
            ...(turn.toolDefinitions.length
              ? { "codex.tool_definition_count": turn.toolDefinitions.length }
              : {}),
          },
        },
        {
          asType: "agent",
          startTime: new Date(turn.startTime),
          parentSpanContext: ctx.parentSpanContext,
        },
      ),
    );
    if (ctx.attached) {
      root.otelSpan.setAttribute(LangfuseOtelSpanAttributes.IS_APP_ROOT, false);
    }
    const rootCtx = root.otelSpan.spanContext();
    ctx.turnState.traceId = rootCtx.traceId;
    ctx.turnState.rootSpanId = rootCtx.spanId;
    resolvedParentContext.traceId = rootCtx.traceId;
    resolvedParentContext.spanId = rootCtx.spanId;
  }

  const toolSpanIds = (ctx.turnState.toolCallSpanIds ??= {});
  let changed = shouldEmitRoot;
  let failure: unknown;
  try {
    if (
      !shouldEmitRoot &&
      !ctx.turnState.promptEmitted &&
      (effectiveUserInput !== undefined || turn.userImages.length > 0)
    ) {
      const promptSpan = withSpanSeed(`${turnSeed}:prompt`, () =>
        startObservation(
          "User Prompt",
          {
            input: toMultimodalContent(effectiveUserInput, turn.userImages),
            metadata: {
              "codex.turn_id": turn.turnId,
              "codex.thread_id": sessionMeta.sessionId,
            },
          },
          {
            asType: "event",
            startTime: new Date(turn.startTime),
            parentSpanContext: resolvedParentContext,
          },
        ),
      );
      promptSpan.end(new Date(turn.startTime));
      ctx.turnState.promptEmitted = true;
      changed = true;
    }

    const systemMessage = systemPromptText(turn.systemPrompt);
    const historyPrefix = ctx.historyPrefix ?? [];
    const emittedSteps = new Set(ctx.turnState.emittedStepIndices);
    const emittedTools = new Set(ctx.turnState.emittedToolCallIds);
    const user = userMessage(turn);
    const turnMessages: ChatMlMessage[] = user ? [user] : [];

    for (let i = 0; i < turn.steps.length; i++) {
      const step = turn.steps[i];
      const stepFinished = i < turn.steps.length - 1 || step.usage !== undefined;
      if (!emittedSteps.has(i) && (flushAll || stepFinished)) {
        const conversation = boundedConversation(
          historyPrefix,
          turnMessages,
          ctx.config.max_history_chars,
        );
        const generation = withSpanSeed(`${turnSeed}:step:${i}`, () =>
          startObservation(
            isSubagent ? "LLM Subagent" : "LLM",
            {
              input: attachToolDefinitions(
                generationInput(systemMessage, conversation),
                turn.toolDefinitions,
              ),
              output: buildGenerationOutput(step),
              model: turn.model,
              ...(turn.reasoningEffort
                ? { modelParameters: { reasoning_effort: turn.reasoningEffort } }
                : {}),
              usageDetails: toUsageDetails(step.usage),
              metadata: {
                "codex.step_index": i,
                "codex.reasoning_effort": turn.reasoningEffort,
              },
            },
            {
              asType: "generation",
              startTime: new Date(step.startTime),
              parentSpanContext: resolvedParentContext,
            },
          ),
        );
        generation.end(new Date(generationEnd(step)));
        ctx.turnState.emittedStepIndices.push(i);
        emittedSteps.add(i);
        changed = true;
      }

      for (const tc of step.toolCalls) {
        const toolFinished =
          tc.endTime !== undefined || tc.output !== undefined || tc.error !== undefined;
        if (emittedTools.has(tc.callId) || (!flushAll && !toolFinished)) continue;
        const observation = emitToolCall(
          tc,
          resolvedParentContext,
          step.endTime,
          `${turnSeed}:tool:${tc.callId}`,
        );
        toolSpanIds[tc.callId] = observation.otelSpan.spanContext().spanId;
        emittedTools.add(tc.callId);
        ctx.turnState.emittedToolCallIds.push(tc.callId);
        changed = true;
      }

      turnMessages.push(assistantMessage(step), ...toolMessages(step));
    }
  } catch (error) {
    failure = error;
    debugLog(`failed to convert turn ${turn.turnId ?? "(no turn id)"}:`, error);
    root?.update({
      level: "ERROR",
      statusMessage: `Trace conversion failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }

  root?.end(new Date(turn.endTime));

  const hasSubagents =
    turn.subagentThreadIds.length > 0 ||
    (ctx.unannouncedSubagents?.length ?? 0) > 0 ||
    turn.steps.some((s) => s.toolCalls.some((tc) => tc.name === "spawn_agent"));
  if (hasSubagents && ctx.turnState.pendingSubagents === undefined) {
    ctx.turnState.pendingSubagents = true;
  }

  const shouldCheckSubagents =
    flushAll || ctx.parentTerminal === true || ctx.hookEvent === "SubagentStop";
  try {
    if (shouldCheckSubagents && (hasSubagents || ctx.turnState.pendingSubagents === true)) {
      ctx.turnState.pendingSubagents = await convertSubagentRollouts(turn, {
        config: ctx.config,
        turnSeed,
        subagentIndex: ctx.subagentIndex,
        seenThreadIds: ctx.seenThreadIds,
        unannouncedSubagents: ctx.unannouncedSubagents,
        inheritableTurnIds: ctx.inheritableTurnIds,
        resolvedParentContext,
        toolSpanIds,
        hookEvent: ctx.hookEvent,
        parentTerminal: flushAll || ctx.parentTerminal === true,
        onFlush: ctx.onFlush,
      });
    }
  } finally {
    seedIds(outerSeed);
  }

  if (failure !== undefined && ctx.config.fail_on_error) {
    throw failure;
  }
  return Boolean(changed);
}

function isFinal(
  turn: Turn,
  stoppedTurnId: string | undefined,
  supersededByLaterTurn: boolean,
): turn is Turn & { turnId: string } {
  if (turn.turnId == null) return false;
  return turn.completed || supersededByLaterTurn || turn.turnId === stoppedTurnId;
}

async function readTurnIds(file: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const line of await loadSession(file)) {
    if (line.type !== "event_msg") continue;
    const p = line.payload as EventMsgPayload;
    if (p.type === "task_started" && typeof p.turn_id === "string") ids.add(p.turn_id);
  }
  return ids;
}

async function ancestorTurnIdsOf(
  sessionMeta: SessionMeta,
  index: SubagentIndex,
): Promise<Set<string>> {
  const owned = new Set<string>();
  const seen = new Set<string>([sessionMeta.sessionId]);
  let ancestor = sessionMeta.parentThreadId;
  while (ancestor && !seen.has(ancestor)) {
    seen.add(ancestor);
    const rollout = index.byThread.get(ancestor);
    if (rollout) {
      try {
        const before = owned.size;
        for (const id of await readTurnIds(rollout.file)) owned.add(id);
        debugLog(`ancestor ${ancestor} owns ${owned.size - before} turn(s)`);
      } catch (error) {
        debugLog(`failed to read ancestor ${ancestor}; not skipping its turns:`, error);
        break;
      }
    }
    ancestor = rollout?.parentThreadId;
  }
  return owned;
}

export async function convertRollout(
  rolloutFile: string,
  options: {
    config: Config;
    parentObservation?: LangfuseObservation;
    parentSpanContext?: SpanContext;
    subagentIndex?: SubagentIndex;
    seenThreadIds?: Set<string>;
    ancestorTurnIds?: ReadonlySet<string>;
    stoppedTurnId?: string;
    hookEvent?: string;
    promptText?: string;
    isSubagentRollout?: boolean;
    parentTerminal?: boolean;
    onSubagentStatus?: (hasPending: boolean) => void;
    /** Awaited before persisting incremental state so failed exports remain retryable. */
    onFlush?: () => Promise<void>;
    /** Awaited after each exported turn, before the next one is converted. */
    onTurnExported?: (turnId: string) => Promise<void>;
  },
): Promise<string[]> {
  const { sessionMeta, turns } = parseSession(await loadSession(rolloutFile));

  const historyPrefixes: ChatMlMessage[][] = [];
  {
    const seen: ChatMlMessage[] = [];
    for (const turn of turns) {
      historyPrefixes.push([...seen]);
      seen.push(...turnHistoryMessages(turn));
    }
  }
  debugLog(`parsed ${turns.length} turn(s) from ${path.basename(rolloutFile)}`);

  const subagentIndex =
    options.subagentIndex ??
    (await buildSubagentIndex(rolloutFile, {
      includeEarlierDays: sessionMeta.isSubagentThread === true,
    }));
  const seenThreadIds = options.seenThreadIds ?? new Set<string>();
  seenThreadIds.add(sessionMeta.sessionId);

  const announced = new Set(turns.flatMap((t) => t.subagentThreadIds));
  const unannounced = (subagentIndex.byParent.get(sessionMeta.sessionId) ?? []).filter(
    (s) => !announced.has(s.threadId) && !seenThreadIds.has(s.threadId),
  );
  const spawnTurnOf =
    unannounced.length > 0 ? turnIndexByNickname(turns) : new Map<string, number>();
  const byTurn = new Map<number, SubagentRollout[]>();
  for (const sub of unannounced) {
    const viaNickname = sub.nickname !== undefined ? spawnTurnOf.get(sub.nickname) : undefined;
    const i = viaNickname ?? turnIndexAt(turns, sub.startTime);
    debugLog(
      `recovered unannounced subagent ${sub.threadId} for thread ${sessionMeta.sessionId}: ` +
        `turn ${i + 1} via ${viaNickname !== undefined ? `nickname ${sub.nickname}` : "start time"}`,
    );
    byTurn.set(i, [...(byTurn.get(i) ?? []), sub]);
  }

  const ancestorTurnIds =
    options.ancestorTurnIds ??
    (sessionMeta.isSubagentThread
      ? await ancestorTurnIdsOf(sessionMeta, subagentIndex)
      : undefined);

  const carriedSubagents: SubagentRollout[] = [];
  const subagentsFor = (turnIndex: number): SubagentRollout[] | undefined => {
    const own = byTurn.get(turnIndex) ?? [];
    const all = carriedSubagents.length > 0 ? [...carriedSubagents, ...own] : own;
    carriedSubagents.length = 0;
    return all.length > 0 ? all : undefined;
  };

  const skipInherited = (turn: Turn, turnIndex: number): boolean => {
    if (!turn.turnId || !ancestorTurnIds?.has(turn.turnId)) return false;
    debugLog(`skipping turn ${turn.turnId}: inherited from an ancestor thread`);
    carriedSubagents.push(...(byTurn.get(turnIndex) ?? []));
    return true;
  };

  const inheritableTurnIds = new Set(ancestorTurnIds);
  for (const turn of turns) {
    if (turn.turnId) inheritableTurnIds.add(turn.turnId);
  }

  if (options.parentObservation) {
    for (let turnIndex = 0; turnIndex < turns.length; turnIndex++) {
      const turn = turns[turnIndex];
      if (skipInherited(turn, turnIndex)) continue;
      await emitTurn(turn, sessionMeta, {
        config: options.config,
        rolloutFile,
        parentObservation: options.parentObservation,
        subagentIndex,
        seenThreadIds,
        unannouncedSubagents: subagentsFor(turnIndex),
        inheritableTurnIds,
        historyPrefix: historyPrefixes[turnIndex],
      });
    }
    return [];
  }

  const uploaded = await loadUploadedTurnIds(rolloutFile);
  const incremental = options.config.incremental_export === true;
  const incrementalState = incremental ? await loadIncrementalState(rolloutFile) : {};
  const exportedTurnIds: string[] = [];
  const attached = options.parentSpanContext != null;

  for (let turnIndex = 0; turnIndex < turns.length; turnIndex++) {
    const turn = turns[turnIndex];

    if (skipInherited(turn, turnIndex)) continue;

    if (turn.turnId == null) {
      debugLog("skipping turn (no turn id)");
      continue;
    }

    const turnTerminal = isFinal(turn, options.stoppedTurnId, turnIndex < turns.length - 1);
    const isTargetTurn =
      options.stoppedTurnId != null
        ? turn.turnId === options.stoppedTurnId
        : turnIndex === turns.length - 1;
    const activeTurnForHook =
      incremental &&
      (options.hookEvent !== "Stop" || options.isSubagentRollout === true) &&
      isTargetTurn;

    if (!turnTerminal && !activeTurnForHook) {
      debugLog(`skipping turn ${turn.turnId}: not final`);
      continue;
    }

    const turnSubagents = subagentsFor(turnIndex);
    const runWithTurnAttributes = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (attached) return fn();
      const tags = traceTags(options.config, turn);
      let result!: T;
      await propagateAttributes(
        {
          sessionId: sessionMeta.sessionId,
          traceName: sessionMeta.isSubagentThread ? "Codex Subagent Turn" : "Codex Turn",
          ...(options.config.user_id ? { userId: options.config.user_id } : {}),
          ...(tags.length > 0 ? { tags } : {}),
          ...(options.config.metadata ? { metadata: options.config.metadata } : {}),
        },
        async () => {
          result = await fn();
        },
      );
      return result;
    };

    if (!uploaded.has(turn.turnId)) {
      const parentSpanContext =
        options.parentSpanContext ??
        (await seededTraceParent(options.config, sessionMeta, turnIndex + 1));

      const turnState: TurnExportState =
        incrementalState[turn.turnId] ??
        (incrementalState[turn.turnId] = {
          rootEmitted: false,
          emittedStepIndices: [],
          emittedToolCallIds: [],
        });

      const interruptedByHook =
        options.hookEvent === "Interrupt" &&
        !options.isSubagentRollout &&
        isTargetTurn &&
        !turn.completed;

      const emit = (): Promise<boolean | void> =>
        incremental
          ? emitTurnIncremental(turn, sessionMeta, {
              config: options.config,
              rolloutFile,
              parentSpanContext,
              attached,
              subagentIndex,
              seenThreadIds,
              unannouncedSubagents: turnSubagents,
              inheritableTurnIds,
              historyPrefix: historyPrefixes[turnIndex],
              hookEvent: options.hookEvent,
              promptText: options.promptText,
              terminal: turnTerminal,
              parentTerminal: options.parentTerminal,
              interruptedByHook,
              turnState,
              incrementalState,
              onFlush: options.onFlush,
            })
          : emitTurn(turn, sessionMeta, {
              config: options.config,
              rolloutFile,
              parentSpanContext,
              attached,
              subagentIndex,
              seenThreadIds,
              unannouncedSubagents: turnSubagents,
              inheritableTurnIds,
              historyPrefix: historyPrefixes[turnIndex],
            });

      const res = await runWithTurnAttributes(emit);
      const emittedSomething = typeof res === "boolean" ? res : true;
      const needsStatePersist =
        incremental && (emittedSomething || turnState.pendingSubagents !== undefined);
      if (needsStatePersist) {
        await options.onFlush?.();
        await saveIncrementalState(rolloutFile, incrementalState);
      }
      if (turnTerminal) {
        await options.onTurnExported?.(turn.turnId);
        exportedTurnIds.push(turn.turnId);
        uploaded.add(turn.turnId);
      }
    } else if (incremental && incrementalState[turn.turnId]?.pendingSubagents === true) {
      const existingTurnState = incrementalState[turn.turnId]!;
      const turnSeed = `${sessionMeta.sessionId}:${turn.turnId}`;
      const parentSpanContext =
        options.parentSpanContext ??
        (await seededTraceParent(options.config, sessionMeta, turnIndex + 1));
      const resolvedParentContext: SpanContext = {
        traceId:
          parentSpanContext?.traceId ?? existingTurnState.traceId ?? deterministicTraceId(turnSeed),
        spanId: existingTurnState.rootSpanId ?? deterministicSpanId(`${turnSeed}:root`),
        traceFlags: TraceFlags.SAMPLED,
        isRemote: false,
      };
      const stillPending = await runWithTurnAttributes(() =>
        convertSubagentRollouts(turn, {
          config: options.config,
          turnSeed,
          subagentIndex,
          seenThreadIds,
          unannouncedSubagents: turnSubagents,
          inheritableTurnIds,
          resolvedParentContext,
          toolSpanIds: existingTurnState.toolCallSpanIds ?? {},
          hookEvent: options.hookEvent,
          parentTerminal: options.hookEvent === "Stop" || options.parentTerminal === true,
          onFlush: options.onFlush,
        }),
      );
      if (!stillPending) {
        existingTurnState.pendingSubagents = false;
        await saveIncrementalState(rolloutFile, incrementalState);
      }
    }
  }

  if (options.onSubagentStatus) {
    const ownTurns = turns.filter(
      (t): t is Turn & { turnId: string } => t.turnId != null && !ancestorTurnIds?.has(t.turnId),
    );
    options.onSubagentStatus(
      ownTurns.length === 0 ||
        ownTurns.some(
          (t) => !uploaded.has(t.turnId) || incrementalState[t.turnId]?.pendingSubagents === true,
        ),
    );
  }

  return exportedTurnIds;
}
