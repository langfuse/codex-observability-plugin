import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { TraceFlags, type SpanContext } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { markTurnUploaded } from "../src/sidecar.js";
import { buildSubagentIndex, convertRollout } from "../src/trace.js";

const exporter = new InMemorySpanExporter();
let provider: NodeTracerProvider;

const baseConfig: Config = {
  enabled: true,
  public_key: "pk-lf-test",
  secret_key: "sk-lf-test",
  base_url: "https://cloud.langfuse.com",
  skill_tags: true,
  max_history_chars: 200_000,
  incremental_export: false,
  debug: false,
  fail_on_error: false,
};

const fixturesRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/sessions");

/** Copy the fixture session tree to a fresh temp dir (isolates sidecar writes). */
function stageFixtures(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-codex-trace-"));
  fs.cpSync(fixturesRoot, path.join(dir, "sessions"), { recursive: true });
  return path.join(dir, "sessions", "2026", "06", "03");
}

/**
 * The derivation external systems use to precompute a seeded trace id —
 * intentionally independent of the Langfuse SDK helper the plugin calls.
 */
const seededTraceId = (seed: string): string =>
  createHash("sha256").update(seed).digest("hex").slice(0, 32);

const attr = (span: ReadableSpan, key: string): string =>
  span.attributes[key] == null ? "" : String(span.attributes[key]);
const obsType = (span: ReadableSpan): string => attr(span, "langfuse.observation.type");
const startMs = (span: ReadableSpan): number => span.startTime[0] * 1000 + span.startTime[1] / 1e6;
const endMs = (span: ReadableSpan): number => span.endTime[0] * 1000 + span.endTime[1] / 1e6;
const parentId = (span: ReadableSpan): string | undefined =>
  (span as unknown as { parentSpanContext?: { spanId?: string } }).parentSpanContext?.spanId ??
  (span as unknown as { parentSpanId?: string }).parentSpanId;

const turnRoots = () =>
  exporter
    .getFinishedSpans()
    .filter((s) => s.name === "Codex Turn" || s.name === "Codex Subagent Turn")
    .sort((a, b) => startMs(a) - startMs(b));

async function convertAndMark(
  file: string,
  options: {
    config: Config;
    stoppedTurnId?: string;
    parentSpanContext?: SpanContext;
    hookEvent?: string;
  },
): Promise<string[]> {
  const exported = await convertRollout(file, options);
  for (const turnId of exported) await markTurnUploaded(file, turnId);
  return exported;
}

beforeAll(() => {
  provider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  provider.register();
});

afterAll(async () => {
  await provider.shutdown();
});

beforeEach(() => {
  exporter.reset();
});

describe("convertRollout", () => {
  it("emits an agent → generation → tool tree with backdated timestamps", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-basic-main.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === "Codex Turn");
    expect(root, "expected a 'Codex Turn' root span").toBeDefined();
    expect(obsType(root!)).toBe("agent");
    expect(parentId(root!)).toBeUndefined(); // top-level turn = its own trace
    expect(attr(root!, "langfuse.observation.input")).toContain("List the files");
    expect(attr(root!, "langfuse.observation.output")).toContain("two files");
    expect(attr(root!, "langfuse.observation.metadata.codex.reasoning_effort")).toBe("medium");

    // Backdated to the turn's task_started timestamp.
    expect(startMs(root!)).toBe(Date.parse("2026-06-03T10:00:01.000Z"));

    // Two generations, both children of the root, named "LLM" (the model name
    // lives in the model attribute, not the observation name).
    const generations = spans
      .filter((s) => obsType(s) === "generation")
      .sort((a, b) => startMs(a) - startMs(b));
    expect(generations).toHaveLength(2);
    for (const gen of generations) {
      expect(gen.name).toBe("LLM");
      expect(parentId(gen)).toBe(root!.spanContext().spanId);
      expect(attr(gen, "langfuse.observation.model.name")).toBe("gpt-5.4");
      expect(attr(gen, "langfuse.observation.model.parameters")).toBe(
        JSON.stringify({ reasoning_effort: "medium" }),
      );
      expect(attr(gen, "langfuse.observation.metadata.codex.reasoning_effort")).toBe("medium");
    }
    // Usage is sent in Langfuse's OpenAI-compatible shape. Langfuse then
    // normalizes the inclusive parent counts and nested detail counts.
    const usages = generations.map((generation) => {
      const usage = attr(generation, "langfuse.observation.usage_details");
      expect(usage, "expected generation usage details").not.toBe("");
      return JSON.parse(usage);
    });
    expect(usages).toEqual([
      {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 5 },
      },
      {
        prompt_tokens: 150,
        completion_tokens: 30,
        total_tokens: 180,
        prompt_tokens_details: { cached_tokens: 50 },
        completion_tokens_details: { reasoning_tokens: 0 },
      },
    ]);
    // One tool span with the captured command output.
    const tools = spans.filter((s) => obsType(s) === "tool");
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("exec_command");
    expect(attr(tools[0], "langfuse.observation.metadata.codex.tool_name")).toBe("exec_command");
    expect(attr(tools[0], "langfuse.observation.output")).toContain("file1.txt");
    expect(parentId(tools[0])).toBe(root!.spanContext().spanId);
    expect(attr(tools[0], "langfuse.observation.metadata.codex.call_id")).toBe("call-1");
    expect(attr(generations[0], "langfuse.observation.output")).toContain("call-1");
  });

  it("ends a generation at the tool call it emitted, not at the end of the step", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-basic-main.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    const generations = spans
      .filter((s) => obsType(s) === "generation")
      .sort((a, b) => startMs(a) - startMs(b));

    expect(startMs(generations[0])).toBe(Date.parse("2026-06-03T10:00:02.000Z"));
    expect(endMs(generations[0])).toBe(Date.parse("2026-06-03T10:00:02.500Z"));

    const tool = spans.find((s) => obsType(s) === "tool")!;
    expect(startMs(tool)).toBe(Date.parse("2026-06-03T10:00:02.500Z"));
    expect(endMs(tool)).toBe(Date.parse("2026-06-03T10:00:03.100Z"));

    expect(endMs(generations[1])).toBe(Date.parse("2026-06-03T10:00:04.200Z"));
  });

  it("gives each generation the conversation up to that call", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-basic-main.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    expect(spans.find((s) => s.name === "system_prompt")).toBeUndefined();

    const generations = spans
      .filter((s) => obsType(s) === "generation")
      .sort((a, b) => startMs(a) - startMs(b));
    expect(generations).toHaveLength(2);

    const INSTRUCTIONS = "You are Codex.\n\n<environment_context>cwd=/repo</environment_context>";
    const SYSTEM = { role: "system", content: INSTRUCTIONS };
    const USER = { role: "user", content: "List the files in the repo" };

    expect(JSON.parse(attr(generations[0], "langfuse.observation.input"))).toEqual([SYSTEM, USER]);

    expect(JSON.parse(attr(generations[1], "langfuse.observation.input"))).toEqual([
      SYSTEM,
      USER,
      {
        role: "assistant",
        thinking: [{ type: "thinking", content: "I'll list files with ls." }],
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "exec_command", arguments: '{"command":["ls"]}' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call-1",
        name: "exec_command",
        content: "file1.txt\nfile2.txt",
      },
    ]);

    const root = spans.find((s) => s.name === "Codex Turn");
    const meta = (key: string): string =>
      attr(root!, `langfuse.observation.metadata.codex.system_prompt.${key}`);
    expect(meta("total_chars")).toBe("66");
    expect(meta("developer_message_count")).toBe("1");
    expect(meta("changed_this_turn")).toBe("true");
  });

  it("carries earlier turns of the thread into a later turn's generation input", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-codex-hist-"));
    const day = path.join(dir, "sessions", "2026", "06", "03");
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, "rollout-history.jsonl");
    const ts = (n: number): string => `2026-06-03T09:00:${String(n).padStart(2, "0")}.000Z`;
    const turn = (n: number, id: string, prompt: string, answer: string): unknown[] => [
      { timestamp: ts(n), type: "event_msg", payload: { type: "task_started", turn_id: id } },
      { timestamp: ts(n), type: "event_msg", payload: { type: "user_message", message: prompt } },
      {
        timestamp: ts(n + 1),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: answer }],
        },
      },
      { timestamp: ts(n + 1), type: "event_msg", payload: { type: "token_count", info: {} } },
      { timestamp: ts(n + 2), type: "event_msg", payload: { type: "task_complete", turn_id: id } },
    ];
    fs.writeFileSync(
      file,
      [
        { timestamp: ts(0), type: "session_meta", payload: { id: "sess-hist" } },
        ...turn(1, "t1", "First question", "First answer"),
        ...turn(4, "t2", "Second question", "Second answer"),
      ]
        .map((l) => JSON.stringify(l))
        .join("\n"),
    );

    await convertAndMark(file, { config: baseConfig, stoppedTurnId: "t2" });

    const generations = exporter
      .getFinishedSpans()
      .filter((s) => obsType(s) === "generation")
      .sort((a, b) => startMs(a) - startMs(b));
    expect(generations).toHaveLength(2);

    expect(JSON.parse(attr(generations[0], "langfuse.observation.input"))).toEqual([
      { role: "user", content: "First question" },
    ]);

    expect(JSON.parse(attr(generations[1], "langfuse.observation.input"))).toEqual([
      { role: "user", content: "First question" },
      { role: "assistant", content: "First answer" },
      { role: "user", content: "Second question" },
    ]);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps only the most recent messages within max_history_chars in a generation input", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-codex-bounded-"));
    const day = path.join(dir, "sessions", "2026", "06", "03");
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, "rollout-bounded.jsonl");
    const ts = (n: number): string => `2026-06-03T09:00:${String(n).padStart(2, "0")}.000Z`;
    const LONG_ANSWER = "x".repeat(1000);
    const lines: unknown[] = [
      { timestamp: ts(0), type: "session_meta", payload: { id: "sess-bounded" } },
      { timestamp: ts(1), type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      { timestamp: ts(1), type: "event_msg", payload: { type: "user_message", message: "First" } },
      {
        timestamp: ts(2),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: LONG_ANSWER }],
        },
      },
      { timestamp: ts(2), type: "event_msg", payload: { type: "token_count", info: {} } },
      { timestamp: ts(3), type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } },
      { timestamp: ts(4), type: "event_msg", payload: { type: "task_started", turn_id: "t2" } },
      { timestamp: ts(4), type: "event_msg", payload: { type: "user_message", message: "Second" } },
      {
        timestamp: ts(5),
        type: "response_item",
        payload: { type: "function_call", name: "exec_command", call_id: "c1", arguments: "{}" },
      },
      {
        timestamp: ts(6),
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c1", output: "a.txt" },
      },
      { timestamp: ts(6), type: "event_msg", payload: { type: "token_count", info: {} } },
      {
        timestamp: ts(7),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Done" }],
        },
      },
      { timestamp: ts(7), type: "event_msg", payload: { type: "token_count", info: {} } },
      { timestamp: ts(8), type: "event_msg", payload: { type: "task_complete", turn_id: "t2" } },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));

    const generationInputs = () =>
      exporter
        .getFinishedSpans()
        .filter((s) => obsType(s) === "generation")
        .sort((a, b) => startMs(a) - startMs(b))
        .map((s) => JSON.parse(attr(s, "langfuse.observation.input")));

    await convertRollout(file, { config: { ...baseConfig, max_history_chars: 500 } });
    const bounded = generationInputs();
    expect(bounded).toHaveLength(3);
    expect(bounded[0]).toEqual([{ role: "user", content: "First" }]);
    // The long answer of turn 1 no longer fits, so it and everything before it
    // collapse into one marker; earlier steps of the current turn are bounded too.
    expect(bounded[2]).toEqual([
      {
        role: "system",
        content: "[2 earlier message(s) omitted: the conversation exceeds max_history_chars (500)]",
      },
      { role: "user", content: "Second" },
      expect.objectContaining({ role: "assistant", tool_calls: [expect.anything()] }),
      expect.objectContaining({ role: "tool", tool_call_id: "c1", content: "a.txt" }),
    ]);

    exporter.reset();
    fs.rmSync(`${file}.langfuse`, { force: true });
    await convertRollout(file, { config: { ...baseConfig, max_history_chars: 0 } });
    const unbounded = generationInputs();
    expect(unbounded[2]).toEqual([
      { role: "user", content: "First" },
      { role: "assistant", content: LONG_ANSWER },
      { role: "user", content: "Second" },
      expect.objectContaining({ role: "assistant" }),
      expect.objectContaining({ role: "tool", content: "a.txt" }),
    ]);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sends attached images as multimodal content and the loaded tools on the call", async () => {
    const URI = "data:image/png;base64,iVBORw0KGgo=";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-codex-media-"));
    const day = path.join(dir, "sessions", "2026", "06", "03");
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, "rollout-media.jsonl");
    const ts = (n: number): string => `2026-06-03T19:00:0${n}.000Z`;
    fs.writeFileSync(
      file,
      [
        { timestamp: ts(0), type: "session_meta", payload: { id: "sess-media" } },
        { timestamp: ts(1), type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
        {
          timestamp: ts(1),
          type: "response_item",
          payload: {
            type: "tool_search_output",
            tools: [
              {
                type: "namespace",
                name: "shell",
                tools: [{ type: "function", name: "exec_command", description: "Run a command." }],
              },
            ],
          },
        },
        {
          timestamp: ts(2),
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "Look at this" },
              { type: "input_image", image_url: URI },
            ],
          },
        },
        {
          timestamp: ts(3),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "ok" }],
          },
        },
        { timestamp: ts(3), type: "event_msg", payload: { type: "token_count", info: {} } },
        { timestamp: ts(4), type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n"),
    );

    await convertAndMark(file, { config: baseConfig, stoppedTurnId: "t1" });

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === "Codex Turn");

    expect(JSON.parse(attr(root!, "langfuse.observation.input"))).toEqual([
      { type: "text", text: "Look at this" },
      { type: "image_url", image_url: { url: URI } },
    ]);
    expect(attr(root!, "langfuse.observation.metadata.codex.image_count")).toBe("1");
    expect(attr(root!, "langfuse.observation.metadata.codex.tool_definition_count")).toBe("1");

    const generation = spans.find((s) => obsType(s) === "generation");
    const input = JSON.parse(attr(generation!, "langfuse.observation.input"));
    expect(input[0].tools).toEqual([{ name: "exec_command", description: "Run a command." }]);
    expect(
      input.find((m: { role: string; content: unknown }) => m.role === "user").content,
    ).toEqual([
      { type: "text", text: "Look at this" },
      { type: "image_url", image_url: { url: URI } },
    ]);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("passes every recorded image through unfiltered and keeps image_count in step", async () => {
    const DATA_URI = "data:image/png;base64,iVBORw0KGgo=";
    const HTTP_URL = "https://example.test/screenshot.png";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-codex-media-passthrough-"));
    const day = path.join(dir, "sessions", "2026", "06", "03");
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, "rollout-media-passthrough.jsonl");
    const ts = (n: number): string => `2026-06-03T20:00:0${n}.000Z`;
    fs.writeFileSync(
      file,
      [
        { timestamp: ts(0), type: "session_meta", payload: { id: "sess-media-passthrough" } },
        { timestamp: ts(1), type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
        {
          timestamp: ts(2),
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "Compare these" },
              { type: "input_image", image_url: DATA_URI },
              { type: "input_image", image_url: HTTP_URL },
            ],
          },
        },
        { timestamp: ts(3), type: "event_msg", payload: { type: "token_count", info: {} } },
        { timestamp: ts(4), type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n"),
    );

    await convertAndMark(file, { config: baseConfig, stoppedTurnId: "t1" });

    const root = exporter.getFinishedSpans().find((s) => s.name === "Codex Turn");
    const input = JSON.parse(attr(root!, "langfuse.observation.input"));
    expect(input).toEqual([
      { type: "text", text: "Compare these" },
      { type: "image_url", image_url: { url: DATA_URI } },
      { type: "image_url", image_url: { url: HTTP_URL } },
    ]);
    expect(attr(root!, "langfuse.observation.metadata.codex.image_count")).toBe("2");
  });

  it("nests subagent turns under the spawning turn and marks errors/interruptions", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-parent.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    const parent = spans.find((s) => s.name === "Codex Turn" && obsType(s) === "agent");
    const child = spans.find((s) => s.name === "Codex Subagent Turn" && obsType(s) === "agent");
    expect(parent).toBeDefined();
    expect(child).toBeDefined();
    expect(parentId(parent!)).toBeUndefined();
    expect(parentId(child!)).toBeDefined();

    // The subagent turn is nested somewhere under the parent's trace.
    expect(child!.spanContext().traceId).toBe(parent!.spanContext().traceId);
    expect(attr(child!, "langfuse.observation.input")).toContain("tell a joke");

    // Subagent generations are distinguishable from main-thread ones.
    const childGeneration = spans.find(
      (s) => obsType(s) === "generation" && parentId(s) === child!.spanContext().spanId,
    );
    expect(childGeneration?.name).toBe("LLM Subagent");

    // Aborted turn is flagged on the parent root.
    expect(attr(parent!, "langfuse.observation.level")).toBe("WARNING");

    // The failing exec is recorded as an ERROR-level tool span.
    const failedTool = spans.find(
      (s) => obsType(s) === "tool" && attr(s, "langfuse.observation.level") === "ERROR",
    );
    expect(failedTool, "expected a failed tool span").toBeDefined();
    expect(attr(failedTool!, "langfuse.observation.status_message")).toContain("command failed");
  });

  it("nests subagent turns discovered via sub_agent_activity events", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-activity-main.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    const parent = spans.find((s) => s.name === "Codex Turn" && obsType(s) === "agent");
    const childTurns = spans.filter(
      (s) => s.name === "Codex Subagent Turn" && obsType(s) === "agent",
    );
    expect(parent).toBeDefined();
    // Exactly one child (the kind filter itself is pinned at parse level,
    // where non-"started" activities target distinct thread ids).
    expect(childTurns).toHaveLength(1);
    const child = childTurns[0];
    expect(child.spanContext().traceId).toBe(parent!.spanContext().traceId);
    expect(attr(child, "langfuse.observation.input")).toContain("compute the answer");

    const childGeneration = spans.find(
      (s) => obsType(s) === "generation" && parentId(s) === child.spanContext().spanId,
    );
    expect(childGeneration?.name).toBe("LLM Subagent");
    expect(attr(childGeneration!, "langfuse.observation.model.name")).toBe("gpt-5.4");
  });

  it("nests subagent turns discovered via the spawn tool output", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-spawn-output-main.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    const parent = spans.find((s) => s.name === "Codex Turn" && obsType(s) === "agent");
    const childTurns = spans.filter(
      (s) => s.name === "Codex Subagent Turn" && obsType(s) === "agent",
    );
    expect(parent).toBeDefined();
    expect(childTurns).toHaveLength(1);
    const child = childTurns[0];
    expect(child.spanContext().traceId).toBe(parent!.spanContext().traceId);
    const spawn = spans.find((s) => s.name === "spawn_agent");
    expect(spawn).toBeDefined();
    expect(parentId(child)).toBe(spawn!.spanContext().spanId);
    expect(attr(child, "langfuse.observation.input")).toContain("hottest chilli");

    const childGeneration = spans.find(
      (s) => obsType(s) === "generation" && parentId(s) === child.spanContext().spanId,
    );
    expect(childGeneration?.name).toBe("LLM Subagent");
    expect(attr(childGeneration!, "langfuse.observation.model.name")).toBe("gpt-5.6-sol");
    expect(attr(child, "langfuse.observation.metadata.codex.thread_id")).toBe("thread-spawnout");
  });

  it("recovers an unannounced subagent by start time when its nickname is ambiguous", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-orphan-main.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    const childTurns = spans.filter(
      (s) => s.name === "Codex Subagent Turn" && obsType(s) === "agent",
    );
    expect(childTurns).toHaveLength(1);
    const child = childTurns[0];

    const parent = spans.find((s) => s.spanContext().spanId === parentId(child));
    expect(parent?.name).toBe("Codex Turn");
    expect(attr(parent!, "langfuse.observation.metadata.codex.turn_id")).toBe("turn-orphan-2");
    expect(child.spanContext().traceId).toBe(parent!.spanContext().traceId);

    const childGeneration = spans.find(
      (s) => obsType(s) === "generation" && parentId(s) === child.spanContext().spanId,
    );
    expect(childGeneration?.name).toBe("LLM Subagent");
    expect(attr(childGeneration!, "langfuse.observation.model.name")).toBe("gpt-5.6-sol");
  });

  it("skips an announced subagent whose rollout is missing, without failing the turn", async () => {
    const dir = stageFixtures();
    fs.rmSync(path.join(dir, "rollout-child-thread-act.jsonl"));
    await convertRollout(path.join(dir, "rollout-activity-main.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    expect(spans.filter((s) => s.name === "Codex Subagent Turn")).toHaveLength(0);
    const parent = spans.find((s) => s.name === "Codex Turn");
    expect(parent).toBeDefined();
    expect(attr(parent!, "langfuse.observation.output")).toContain("42");
  });

  it("attributes an unannounced subagent by nickname, overriding its start time", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-nickname-main.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    const childTurns = spans.filter((s) => s.name === "Codex Subagent Turn");
    expect(childTurns).toHaveLength(1);
    const child = childTurns[0];
    const parent = spans.find((s) => s.spanContext().spanId === parentId(child));

    expect(attr(parent!, "langfuse.observation.metadata.codex.turn_id")).toBe("turn-nick-1");
    expect(child.spanContext().traceId).toBe(parent!.spanContext().traceId);
  });

  it("indexes the sessions tree by declared parent, skipping days before the parent's", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lf-codex-index-"));
    const write = (day: string, name: string, first: unknown) => {
      const dir = path.join(root, day);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), `${JSON.stringify(first)}\n`);
    };
    const meta = (id: string, parent?: string, nickname?: string) => ({
      timestamp: "2026-06-03T12:00:00.000Z",
      type: "session_meta",
      payload: {
        id,
        ...(parent ? { parent_thread_id: parent } : {}),
        ...(nickname ? { agent_nickname: nickname } : {}),
      },
    });

    write("2026/06/03", "rollout-a-parent.jsonl", meta("parent"));
    write("2026/06/03", "rollout-b-kid1.jsonl", meta("kid1", "parent", "Lorentz"));
    write("2026/06/04", "rollout-c-kid2.jsonl", meta("kid2", "parent"));
    write("2026/06/02", "rollout-d-stale.jsonl", meta("stale", "parent"));
    write("2026/06/03", "rollout-e-broken.jsonl", "{not json");
    write("2026/06/03", "rollout-f-headless.jsonl", { type: "event_msg", payload: {} });
    write("2026/06/03", "rollout-g-kid3.jsonl", {
      timestamp: "2026-06-03T12:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "kid3",
        parent_thread_id: "parent",
        source: { subagent: { thread_spawn: { agent_nickname: "Kepler" } } },
      },
    });

    const index = await buildSubagentIndex(path.join(root, "2026/06/03/rollout-a-parent.jsonl"));
    expect(
      index.byParent
        .get("parent")
        ?.map((s) => s.threadId)
        .sort(),
    ).toEqual(["kid1", "kid2", "kid3"]);
    expect(index.byThread.get("kid1")?.file).toBe(
      path.join(root, "2026/06/03/rollout-b-kid1.jsonl"),
    );
    expect(index.byThread.get("kid1")?.nickname).toBe("Lorentz");
    expect(index.byThread.get("kid3")?.nickname).toBe("Kepler");
    expect(index.byThread.get("kid2")?.nickname).toBeUndefined();
    expect(index.byThread.get("parent")?.file).toBe(
      path.join(root, "2026/06/03/rollout-a-parent.jsonl"),
    );
    expect(index.byParent.has("stale")).toBe(false);
  });

  it("does not nest an announced subagent twice when the tree also reports it", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-activity-main.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    expect(spans.filter((s) => s.name === "Codex Subagent Turn")).toHaveLength(1);
    expect(spans.filter((s) => s.name === "LLM Subagent")).toHaveLength(1);
  });

  it("skips ancestor turns replayed into a subagent rollout", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-inherited-main.jsonl"), { config: baseConfig });

    const turnIdOf = (s: ReadableSpan) => attr(s, "langfuse.observation.metadata.codex.turn_id");
    const turns = exporter
      .getFinishedSpans()
      .filter((s) => s.name === "Codex Turn" || s.name === "Codex Subagent Turn");

    expect(turns.map(turnIdOf).sort()).toEqual([
      "turn-inherited-leaf",
      "turn-inherited-parent",
      "turn-inherited-probe",
    ]);
    expect(turns.filter((s) => s.name === "Codex Turn").map(turnIdOf)).toEqual([
      "turn-inherited-parent",
    ]);
  });

  it("does not double-count usage from replayed ancestor turns", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-inherited-main.jsonl"), { config: baseConfig });

    const total = exporter
      .getFinishedSpans()
      .filter((s) => s.name === "LLM" || s.name === "LLM Subagent")
      .reduce((sum, span) => {
        const usage = attr(span, "langfuse.observation.usage_details");
        return sum + (usage ? Number(JSON.parse(usage).total_tokens ?? 0) : 0);
      }, 0);
    expect(total).toBe(215);
  });

  it("recovers ancestor turn ids when a subagent rollout is converted on its own", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-inherited-probe.jsonl"), { config: baseConfig });

    const turnIdOf = (s: ReadableSpan) => attr(s, "langfuse.observation.metadata.codex.turn_id");
    const turns = exporter
      .getFinishedSpans()
      .filter((s) => s.name === "Codex Turn" || s.name === "Codex Subagent Turn");

    expect(turns.map(turnIdOf).sort()).toEqual(["turn-inherited-leaf", "turn-inherited-probe"]);
    expect(turns.map(turnIdOf)).not.toContain("turn-inherited-parent");
  });

  it("walks the whole ancestor chain for a nested subagent rollout", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-inherited-leaf.jsonl"), { config: baseConfig });

    const turnIdOf = (s: ReadableSpan) => attr(s, "langfuse.observation.metadata.codex.turn_id");
    const turns = exporter
      .getFinishedSpans()
      .filter((s) => s.name === "Codex Turn" || s.name === "Codex Subagent Turn");

    expect(turns.map(turnIdOf).sort()).toEqual(["turn-inherited-leaf"]);
  });

  it("keeps a fork's own identity when it replays its parent's session_meta", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-replay-child.jsonl"), { config: baseConfig });

    const turnIdOf = (s: ReadableSpan) => attr(s, "langfuse.observation.metadata.codex.turn_id");
    const own = exporter
      .getFinishedSpans()
      .filter((s) => turnIdOf(s) === "turn-replay-child" && s.name.startsWith("Codex"));

    expect(own).toHaveLength(1);
    expect(own[0].name).toBe("Codex Subagent Turn");
    expect(attr(own[0], "langfuse.observation.metadata.codex.thread_id")).toBe(
      "thread-replay-child",
    );
    expect(
      exporter
        .getFinishedSpans()
        .map(turnIdOf)
        .filter((id) => id === "turn-replay-parent"),
    ).toEqual([]);
  });

  it("carries a skipped ancestor turn's unannounced subagents to an owned turn", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-replay-child.jsonl"), { config: baseConfig });

    const turnIdOf = (s: ReadableSpan) => attr(s, "langfuse.observation.metadata.codex.turn_id");
    const turns = exporter
      .getFinishedSpans()
      .filter((s) => s.name === "Codex Turn" || s.name === "Codex Subagent Turn");

    expect(turns.map(turnIdOf).sort()).toEqual(["turn-replay-child", "turn-replay-grand"]);
  });

  it("resolves an ancestor that lives in an earlier day directory", async () => {
    const dir = stageFixtures();
    const nextDay = path.join(dir, "..", "04", "rollout-replay-nextday.jsonl");
    await convertRollout(nextDay, { config: baseConfig });

    const turnIdOf = (s: ReadableSpan) => attr(s, "langfuse.observation.metadata.codex.turn_id");
    const turns = exporter
      .getFinishedSpans()
      .filter((s) => s.name === "Codex Turn" || s.name === "Codex Subagent Turn");

    expect(turns.map(turnIdOf)).toEqual(["turn-nextday-child"]);
  });

  it("captures web search, local shell, and MCP tool calls with specific names", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-tools-main.jsonl"), { config: baseConfig });

    const spans = exporter.getFinishedSpans();
    const toolNames = spans
      .filter((s) => obsType(s) === "tool")
      .map((s) => s.name)
      .sort();
    // Call arguments (command, query) stay out of the name — they are the input.
    expect(toolNames).toEqual(["linear.create_issue", "local_shell", "web_search"]);

    const webSearch = spans.find((s) => s.name === "web_search")!;
    expect(attr(webSearch, "langfuse.observation.input")).toContain("langfuse codex plugin");

    const shell = spans.find((s) => s.name === "local_shell")!;
    expect(attr(shell, "langfuse.observation.output")).toContain("clean");
  });

  it("does not re-export a settings event between turns on every invocation", async () => {
    const dir = stageFixtures();
    const file = path.join(dir, "rollout-thread-settings-main.jsonl");

    await convertAndMark(file, { config: baseConfig });
    const roots = exporter.getFinishedSpans().filter((s) => s.name === "Codex Turn");
    expect(roots.map((s) => attr(s, "langfuse.observation.metadata.codex.turn_id")).sort()).toEqual(
      ["turn-a", "turn-b"],
    );

    exporter.reset();
    await convertAndMark(file, { config: baseConfig });
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it("does not emit an id-less subagent turn for a settings event between the child's turns", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-settings-parent.jsonl"), { config: baseConfig });

    const childTurns = exporter
      .getFinishedSpans()
      .filter((s) => s.name === "Codex Subagent Turn" && obsType(s) === "agent");
    expect(
      childTurns.map((s) => attr(s, "langfuse.observation.metadata.codex.turn_id")).sort(),
    ).toEqual(["turn-c1", "turn-c2"]);
  });

  it("skips turns already recorded in the sidecar (dedup)", async () => {
    const dir = stageFixtures();
    const file = path.join(dir, "rollout-basic-main.jsonl");

    await convertAndMark(file, { config: baseConfig });
    const firstCount = exporter.getFinishedSpans().length;
    expect(firstCount).toBeGreaterThan(0);
    expect(fs.existsSync(`${file}.langfuse`)).toBe(true);

    exporter.reset();
    await convertAndMark(file, { config: baseConfig });
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it("rejects on an unreadable rollout so the hook still fails open", async () => {
    const dir = stageFixtures();

    await expect(
      convertRollout(path.join(dir, "no-such-rollout.jsonl"), { config: baseConfig }),
    ).rejects.toThrow(/ENOENT/);

    await expect(convertRollout(dir, { config: baseConfig })).rejects.toThrow(/EISDIR/);

    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });
});

describe("deterministic trace ids (trace_seed)", () => {
  const seed = "ci-run-42";
  const seededConfig: Config = { ...baseConfig, trace_seed: seed };

  it("derives the N-th main-thread turn's trace id from `${seed}:${N}`", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-two-turns-main.jsonl"), {
      config: seededConfig,
    });

    const roots = turnRoots();
    expect(roots).toHaveLength(2);
    expect(roots[0].spanContext().traceId).toBe(seededTraceId(`${seed}:1`));
    expect(roots[1].spanContext().traceId).toBe(seededTraceId(`${seed}:2`));

    // Every span (generations included) lands in one of the two seeded traces.
    const traceIds = new Set(exporter.getFinishedSpans().map((s) => s.spanContext().traceId));
    expect([...traceIds].sort()).toEqual(
      [seededTraceId(`${seed}:1`), seededTraceId(`${seed}:2`)].sort(),
    );
  });

  it("keeps generations and tool spans in the seeded trace", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-basic-main.jsonl"), { config: seededConfig });

    const spans = exporter.getFinishedSpans();
    const expected = seededTraceId(`${seed}:1`);
    expect(spans.length).toBeGreaterThan(2); // root + generations + tool
    for (const span of spans) {
      expect(span.spanContext().traceId).toBe(expected);
    }
    // Structure is unchanged: root agent span with its generations beneath it.
    const root = spans.find((s) => s.name === "Codex Turn")!;
    expect(obsType(root)).toBe("agent");
    const generations = spans.filter((s) => obsType(s) === "generation");
    expect(generations).toHaveLength(2);
    for (const gen of generations) {
      expect(parentId(gen)).toBe(root.spanContext().spanId);
    }
  });

  it("scopes subagent-thread rollouts by thread id so they don't collide", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-child-thread-child.jsonl"), {
      config: seededConfig,
    });

    const roots = turnRoots();
    expect(roots).toHaveLength(1);
    expect(roots[0].spanContext().traceId).toBe(seededTraceId(`${seed}:thread-child:1`));
    expect(roots[0].spanContext().traceId).not.toBe(seededTraceId(`${seed}:1`));
  });

  it("nests subagent turns inside the parent's seeded trace", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-parent.jsonl"), { config: seededConfig });

    const roots = turnRoots();
    expect(roots).toHaveLength(2); // parent turn + nested subagent turn
    const expected = seededTraceId(`${seed}:1`);
    for (const root of roots) {
      expect(root.spanContext().traceId).toBe(expected);
    }
  });

  it("leaves trace ids auto-generated when the seed is unset", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-two-turns-main.jsonl"), { config: baseConfig });

    const roots = turnRoots();
    expect(roots).toHaveLength(2);
    for (const root of roots) {
      // Same shape as before the feature: true root span, random trace id.
      expect(parentId(root)).toBeUndefined();
      expect(root.spanContext().traceId).not.toBe(seededTraceId(`${seed}:1`));
      expect(root.spanContext().traceId).not.toBe(seededTraceId(`${seed}:2`));
    }
    expect(roots[0].spanContext().traceId).not.toBe(roots[1].spanContext().traceId);
  });

  it("keeps sidecar dedup working when a seed is set", async () => {
    const dir = stageFixtures();
    const file = path.join(dir, "rollout-two-turns-main.jsonl");

    await convertAndMark(file, { config: seededConfig });
    expect(turnRoots()).toHaveLength(2);
    expect(fs.existsSync(`${file}.langfuse`)).toBe(true);

    exporter.reset();
    await convertAndMark(file, { config: seededConfig });
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it("does not let a settings event between turns consume a turn number", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-thread-settings-main.jsonl"), {
      config: seededConfig,
    });

    const roots = turnRoots();
    expect(roots).toHaveLength(2);
    expect(roots[0].spanContext().traceId).toBe(seededTraceId(`${seed}:1`));
    expect(roots[1].spanContext().traceId).toBe(seededTraceId(`${seed}:2`));
  });

  it("numbers turns over the full rollout even when earlier turns are deduped", async () => {
    const dir = stageFixtures();
    const file = path.join(dir, "rollout-two-turns-main.jsonl");

    // Pretend turn 1 was uploaded by a previous hook invocation.
    fs.writeFileSync(`${file}.langfuse`, "turn-a\n");
    await convertRollout(file, { config: seededConfig });

    const roots = turnRoots();
    expect(roots).toHaveLength(1);
    expect(roots[0].spanContext().traceId).toBe(seededTraceId(`${seed}:2`));
  });
});

describe("skill observations", () => {
  it("names a skill-loading command after the skill, keeping its own timing", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-skills-main.jsonl"), { config: baseConfig });

    const tools = exporter
      .getFinishedSpans()
      .filter((s) => obsType(s) === "tool")
      .sort((a, b) => startMs(a) - startMs(b));
    expect(tools.map((s) => s.name)).toEqual([
      "skill:bug-mentor",
      "exec_command",
      "skill:skill-creator",
    ]);
    expect(attr(tools[0], "langfuse.observation.metadata.codex.tool_name")).toBe("exec_command");
    expect(startMs(tools[0])).toBe(Date.parse("2026-06-03T13:00:02.000Z"));
  });
});

describe("Stop hook turn lifecycle", () => {
  const exportedTurnIds = (): string[] =>
    exporter
      .getFinishedSpans()
      .filter((span) => span.name === "Codex Turn")
      .sort((a, b) => startMs(a) - startMs(b))
      .map((span) => attr(span, "langfuse.observation.metadata.codex.turn_id"));

  const sidecarIds = (file: string): string[] =>
    fs.existsSync(`${file}.langfuse`)
      ? fs.readFileSync(`${file}.langfuse`, "utf-8").split("\n").filter(Boolean)
      : [];

  const writeProgress = (file: string, lines: string[], lineCount: number): void =>
    fs.writeFileSync(file, `${lines.slice(0, lineCount).join("\n")}\n`);

  it("exports each turn exactly once over a full hook sequence", async () => {
    const dir = stageFixtures();
    const file = path.join(dir, "rollout-two-turns-main.jsonl");
    const lines = fs.readFileSync(file, "utf-8").trimEnd().split("\n");
    const completeA = lines.findIndex((line) => line.includes('"task_complete"'));

    writeProgress(file, lines, completeA);
    await convertAndMark(file, { config: baseConfig, stoppedTurnId: "turn-a" });
    expect(exportedTurnIds()).toEqual(["turn-a"]);
    expect(sidecarIds(file)).toEqual(["turn-a"]);

    exporter.reset();
    writeProgress(file, lines, lines.length - 1);
    await convertAndMark(file, { config: baseConfig, stoppedTurnId: "turn-b" });
    expect(exportedTurnIds()).toEqual(["turn-b"]);
    expect(sidecarIds(file)).toEqual(["turn-a", "turn-b"]);

    exporter.reset();
    writeProgress(file, lines, lines.length);
    await convertAndMark(file, { config: baseConfig, stoppedTurnId: "turn-b" });
    expect(exportedTurnIds()).toEqual([]);
    expect(sidecarIds(file)).toEqual(["turn-a", "turn-b"]);
  });

  it("never exports the empty fragments between turns", async () => {
    const dir = stageFixtures();
    const file = path.join(dir, "rollout-fragments.jsonl");
    fs.writeFileSync(
      file,
      [
        { timestamp: "2026-06-03T13:00:00.000Z", type: "session_meta", payload: { id: "sess-f" } },
        {
          timestamp: "2026-06-03T13:00:01.000Z",
          type: "event_msg",
          payload: { type: "task_started", turn_id: "turn-1" },
        },
        {
          timestamp: "2026-06-03T13:00:01.100Z",
          type: "event_msg",
          payload: { type: "user_message", message: "first" },
        },
        {
          timestamp: "2026-06-03T13:00:02.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "done" }],
          },
        },
        {
          timestamp: "2026-06-03T13:00:02.100Z",
          type: "event_msg",
          payload: { type: "task_complete", turn_id: "turn-1" },
        },
        {
          timestamp: "2026-06-03T13:00:10.000Z",
          type: "event_msg",
          payload: { type: "thread_settings_applied" },
        },
        {
          timestamp: "2026-06-03T13:00:10.100Z",
          type: "event_msg",
          payload: { type: "task_started", turn_id: "turn-2" },
        },
        {
          timestamp: "2026-06-03T13:00:11.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "also done" }],
          },
        },
        {
          timestamp: "2026-06-03T13:00:11.100Z",
          type: "event_msg",
          payload: { type: "task_complete", turn_id: "turn-2" },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );

    await convertAndMark(file, { config: baseConfig, stoppedTurnId: undefined });

    expect(exportedTurnIds()).toEqual(["turn-1", "turn-2"]);
    expect(sidecarIds(file)).toEqual(["turn-1", "turn-2"]);
  });
});

describe("turn finality", () => {
  it("exports a superseded turn that never completed, and skips id-less fragments", async () => {
    const dir = stageFixtures();
    const file = path.join(dir, "rollout-superseded.jsonl");
    const line = (ts: string, type: string, payload: Record<string, unknown>) =>
      JSON.stringify({ timestamp: ts, type, payload });
    fs.writeFileSync(
      file,
      [
        line("2026-06-03T14:00:00.000Z", "session_meta", { id: "sess-s" }),
        line("2026-06-03T14:00:01.000Z", "event_msg", { type: "task_started", turn_id: "turn-1" }),
        line("2026-06-03T14:00:01.100Z", "event_msg", { type: "user_message", message: "erste" }),
        line("2026-06-03T14:00:02.000Z", "event_msg", { type: "agent_message", message: "ok" }),
        line("2026-06-03T14:00:02.100Z", "event_msg", { type: "task_complete", turn_id: "turn-1" }),
        // Between turns Codex injects a subagent notification and a settings
        // event; neither carries a turn_id.
        line("2026-06-03T14:00:30.000Z", "response_item", {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "<subagent_notification>done</subagent_notification>" },
          ],
        }),
        line("2026-06-03T14:00:31.000Z", "event_msg", { type: "thread_settings_applied" }),
        // turn-2: the user asked, Codex never wrote task_complete or turn_aborted.
        line("2026-06-03T14:01:00.000Z", "event_msg", { type: "task_started", turn_id: "turn-2" }),
        line("2026-06-03T14:01:00.100Z", "event_msg", {
          type: "user_message",
          message: "klappt es?",
        }),
        line("2026-06-03T14:02:00.000Z", "event_msg", { type: "task_started", turn_id: "turn-3" }),
        line("2026-06-03T14:02:00.100Z", "event_msg", {
          type: "user_message",
          message: "und jetzt?",
        }),
        line("2026-06-03T14:02:01.000Z", "event_msg", { type: "agent_message", message: "ja." }),
        line("2026-06-03T14:02:01.100Z", "event_msg", { type: "task_complete", turn_id: "turn-3" }),
      ].join("\n") + "\n",
    );

    const exported = await convertAndMark(file, { config: baseConfig });

    expect(exported).toEqual(["turn-1", "turn-2", "turn-3"]);
    const roots = exporter
      .getFinishedSpans()
      .filter((s) => s.name === "Codex Turn")
      .sort((a, b) => startMs(a) - startMs(b))
      .map((s) => attr(s, "langfuse.observation.metadata.codex.turn_id"));
    expect(roots).toEqual(["turn-1", "turn-2", "turn-3"]);
    expect(fs.readFileSync(`${file}.langfuse`, "utf-8").trim().split("\n")).toEqual([
      "turn-1",
      "turn-2",
      "turn-3",
    ]);
  });
});

describe("attached mode (external parent span)", () => {
  const EXTERNAL_TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
  const EXTERNAL_SPAN_ID = "b7ad6b7169203331";
  const parentSpanContext: SpanContext = {
    traceId: EXTERNAL_TRACE_ID,
    spanId: EXTERNAL_SPAN_ID,
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  };

  it("nests every top-level turn under the supplied application span", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-two-turns-main.jsonl"), {
      config: baseConfig,
      parentSpanContext,
    });

    const roots = turnRoots();
    expect(roots).toHaveLength(2);
    for (const root of roots) {
      expect(root.spanContext().traceId).toBe(EXTERNAL_TRACE_ID);
      expect(parentId(root)).toBe(EXTERNAL_SPAN_ID);
    }

    for (const span of exporter.getFinishedSpans()) {
      expect(span.spanContext().traceId).toBe(EXTERNAL_TRACE_ID);
    }
  });

  it("records the parent ids on the turn for debuggability", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-basic-main.jsonl"), {
      config: baseConfig,
      parentSpanContext,
    });

    const root = turnRoots()[0];
    expect(attr(root, "langfuse.observation.metadata.codex.parent_trace_id")).toBe(
      EXTERNAL_TRACE_ID,
    );
    expect(attr(root, "langfuse.observation.metadata.codex.parent_span_id")).toBe(EXTERNAL_SPAN_ID);
    expect(attr(root, "langfuse.observation.metadata.codex.thread_id")).toBeTruthy();
  });

  it("takes precedence over trace_seed", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-two-turns-main.jsonl"), {
      config: { ...baseConfig, trace_seed: "ci-run-42" },
      parentSpanContext,
    });

    for (const root of turnRoots()) {
      expect(root.spanContext().traceId).toBe(EXTERNAL_TRACE_ID);
      expect(root.spanContext().traceId).not.toBe(seededTraceId("ci-run-42:1"));
    }
  });

  it("keeps subagent turns nested under their own turn, not the application span", async () => {
    const dir = stageFixtures();
    await convertRollout(path.join(dir, "rollout-parent.jsonl"), {
      config: baseConfig,
      parentSpanContext,
    });

    const roots = turnRoots();
    expect(roots).toHaveLength(2); // parent turn + nested subagent turn
    const parentTurn = roots.find((s) => s.name === "Codex Turn")!;
    const subagentTurn = roots.find((s) => s.name === "Codex Subagent Turn")!;

    expect(parentId(parentTurn)).toBe(EXTERNAL_SPAN_ID);
    const spawn = exporter.getFinishedSpans().find((s) => s.name === "spawn_agent")!;
    expect(parentId(spawn)).toBe(parentTurn.spanContext().spanId);
    expect(parentId(subagentTurn)).toBe(spawn.spanContext().spanId);
    expect(subagentTurn.attributes["langfuse.internal.is_app_root"]).toBeUndefined();
  });

  it("marks turns uploaded exactly as standalone mode does", async () => {
    const dir = stageFixtures();
    const file = path.join(dir, "rollout-two-turns-main.jsonl");
    const exported = await convertAndMark(file, { config: baseConfig, parentSpanContext });

    expect(exported).toHaveLength(2);

    exporter.reset();
    expect(await convertAndMark(file, { config: baseConfig, parentSpanContext })).toEqual([]);
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });
});

describe("incremental_export mode", () => {
  const incrementalConfig: Config = { ...baseConfig, incremental_export: true };

  it("exports root, LLM steps, and tools incrementally without duplicates across hook events", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-codex-inc-"));
    const day = path.join(dir, "sessions", "2026", "06", "03");
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, "rollout-inc.jsonl");
    const ts = (n: number): string => `2026-06-03T21:00:${String(n).padStart(2, "0")}.000Z`;
    const writeLines = (lines: unknown[]) =>
      fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

    const step0Lines = [
      { timestamp: ts(0), type: "session_meta", payload: { id: "sess-inc" } },
      {
        timestamp: ts(1),
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn-inc" },
      },
      { timestamp: ts(1), type: "event_msg", payload: { type: "user_message", message: "Run ls" } },
    ];

    // 1. UserPromptSubmit -> User Prompt event emitted immediately
    writeLines(step0Lines);
    await convertRollout(file, { config: incrementalConfig, hookEvent: "UserPromptSubmit" });
    const afterPrompt = exporter.getFinishedSpans();
    expect(afterPrompt.map((s) => s.name)).toEqual(["User Prompt"]);
    expect(fs.existsSync(`${file}.langfuse`)).toBe(false);
    expect(fs.existsSync(`${file}.langfuse.state`)).toBe(true);

    // 2. PostModelRequest #1 -> step 0 LLM generation emitted (tool not finished yet)
    exporter.reset();
    const step1Lines = [
      ...step0Lines,
      {
        timestamp: ts(2),
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "call-inc-1",
          arguments: '{"cmd":"ls"}',
        },
      },
      {
        timestamp: ts(3),
        type: "token_usage_record",
        payload: { usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
      },
    ];
    writeLines(step1Lines);
    await convertRollout(file, { config: incrementalConfig, hookEvent: "PostModelRequest" });
    const afterModel1 = exporter.getFinishedSpans();
    expect(afterModel1.filter((s) => obsType(s) === "generation")).toHaveLength(1);
    expect(afterModel1.filter((s) => obsType(s) === "tool")).toHaveLength(0);

    // 3. PostToolUse #1 -> tool span emitted, LLM step 0 is NOT re-emitted
    exporter.reset();
    const tool1Lines = [
      ...step1Lines,
      {
        timestamp: ts(4),
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "CommandExecution",
            id: "call-inc-1",
            status: "completed",
            exit_code: 0,
            aggregated_output: "a.txt\n",
            completed_at_ms: Date.parse(ts(4)),
          },
        },
      },
    ];
    writeLines(tool1Lines);
    await convertRollout(file, { config: incrementalConfig, hookEvent: "PostToolUse" });
    const afterTool1 = exporter.getFinishedSpans();
    expect(afterTool1.filter((s) => obsType(s) === "generation")).toHaveLength(0);
    const tools = afterTool1.filter((s) => obsType(s) === "tool");
    expect(tools).toHaveLength(1);
    expect(attr(tools[0], "langfuse.observation.output")).toBe("a.txt\n");

    // 4. PostModelRequest #2 + Stop -> LLM step 1 emitted, root updated with finalOutput, turn marked uploaded
    exporter.reset();
    const finalLines = [
      ...tool1Lines,
      {
        timestamp: ts(5),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Found a.txt" }],
        },
      },
      {
        timestamp: ts(5),
        type: "token_usage_record",
        payload: { usage: { input_tokens: 20, output_tokens: 6, total_tokens: 26 } },
      },
      {
        timestamp: ts(6),
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "turn-inc" },
      },
    ];
    writeLines(finalLines);
    const exported = await convertAndMark(file, {
      config: incrementalConfig,
      stoppedTurnId: "turn-inc",
      hookEvent: "Stop",
    });
    expect(exported).toEqual(["turn-inc"]);
    const afterStop = exporter.getFinishedSpans();
    expect(afterStop.filter((s) => obsType(s) === "generation")).toHaveLength(1);
    expect(afterStop.filter((s) => obsType(s) === "tool")).toHaveLength(0);
    const finalRoot = afterStop.find((s) => s.name === "Codex Turn")!;
    expect(finalRoot).toBeDefined();
    expect(attr(finalRoot, "langfuse.observation.output")).toBe("Found a.txt");
    expect(fs.readFileSync(`${file}.langfuse`, "utf-8").trim()).toBe("turn-inc");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not save .langfuse.state when flush rejects so spans remain retryable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-codex-inc-fail-"));
    const day = path.join(dir, "sessions", "2026", "06", "03");
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, "rollout-inc-fail.jsonl");
    const ts = (n: number): string => `2026-06-03T22:00:${String(n).padStart(2, "0")}.000Z`;
    fs.writeFileSync(
      file,
      [
        { timestamp: ts(0), type: "session_meta", payload: { id: "sess-inc-fail" } },
        {
          timestamp: ts(1),
          type: "event_msg",
          payload: { type: "task_started", turn_id: "turn-f" },
        },
        { timestamp: ts(1), type: "event_msg", payload: { type: "user_message", message: "Hi" } },
        {
          timestamp: ts(2),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Yo" }],
          },
        },
        {
          timestamp: ts(2),
          type: "token_usage_record",
          payload: { usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );

    await expect(
      convertRollout(file, {
        config: incrementalConfig,
        hookEvent: "PostModelRequest",
        onFlush: async () => {
          throw new Error("otlp down");
        },
      }),
    ).rejects.toThrow(/otlp down/);

    expect(fs.existsSync(`${file}.langfuse.state`)).toBe(false);

    // Retry succeeds and exports the step
    exporter.reset();
    await convertRollout(file, {
      config: incrementalConfig,
      hookEvent: "PostModelRequest",
      onFlush: async () => {},
    });
    expect(exporter.getFinishedSpans().filter((s) => obsType(s) === "generation")).toHaveLength(1);
    expect(fs.existsSync(`${file}.langfuse.state`)).toBe(true);

    // Verify subagent .langfuse.state is NOT persisted when onFlush fails
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("forwards onFlush into subagent incremental rollouts so subagent state waits for flush", async () => {
    const dir = stageFixtures();
    const parentFile = path.join(dir, "rollout-activity-main.jsonl");
    const childFile = path.join(dir, "rollout-child-thread-act.jsonl");

    await expect(
      convertRollout(parentFile, {
        config: incrementalConfig,
        hookEvent: "Stop",
        stoppedTurnId: "turn-act",
        onFlush: async () => {
          throw new Error("subagent flush boom");
        },
      }),
    ).rejects.toThrow(/subagent flush boom/);

    expect(fs.existsSync(`${childFile}.langfuse.state`)).toBe(false);
    expect(fs.existsSync(`${parentFile}.langfuse.state`)).toBe(false);
  });

  it("only marks the interrupted target turn as WARNING on Interrupt while preserving earlier completed turns", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-codex-inc-int-"));
    const day = path.join(dir, "sessions", "2026", "06", "03");
    fs.mkdirSync(day, { recursive: true });
    const file = path.join(day, "rollout-inc-int.jsonl");
    const ts = (n: number): string => `2026-06-03T23:00:${String(n).padStart(2, "0")}.000Z`;
    fs.writeFileSync(
      file,
      [
        { timestamp: ts(0), type: "session_meta", payload: { id: "sess-int" } },
        // Turn 1 finished normally, but was not yet marked uploaded (e.g. previous Stop failed)
        {
          timestamp: ts(1),
          type: "event_msg",
          payload: { type: "task_started", turn_id: "turn-1" },
        },
        {
          timestamp: ts(1),
          type: "event_msg",
          payload: { type: "user_message", message: "First" },
        },
        {
          timestamp: ts(2),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "First done" }],
          },
        },
        {
          timestamp: ts(2),
          type: "token_usage_record",
          payload: { usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } },
        },
        {
          timestamp: ts(3),
          type: "event_msg",
          payload: { type: "task_complete", turn_id: "turn-1" },
        },
        // Turn 2 is in-flight when Interrupt fires
        {
          timestamp: ts(4),
          type: "event_msg",
          payload: { type: "task_started", turn_id: "turn-2" },
        },
        {
          timestamp: ts(4),
          type: "event_msg",
          payload: { type: "user_message", message: "Second" },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );

    const exported = await convertAndMark(file, {
      config: incrementalConfig,
      hookEvent: "Interrupt",
    });

    // Turn 1 is finalized and marked uploaded; Turn 2 is interrupted in-flight
    expect(exported).toEqual(["turn-1"]);
    const roots = exporter
      .getFinishedSpans()
      .filter((s) => s.name === "Codex Turn")
      .sort((a, b) => startMs(a) - startMs(b));
    expect(roots).toHaveLength(2);

    expect(attr(roots[0], "langfuse.observation.metadata.codex.turn_id")).toBe("turn-1");
    expect(attr(roots[0], "langfuse.observation.level")).toBe("");
    expect(attr(roots[0], "langfuse.observation.status_message")).toBe("");
    expect(attr(roots[0], "langfuse.observation.metadata.codex.aborted")).toBe("false");

    expect(attr(roots[1], "langfuse.observation.metadata.codex.turn_id")).toBe("turn-2");
    expect(attr(roots[1], "langfuse.observation.level")).toBe("WARNING");
    expect(attr(roots[1], "langfuse.observation.status_message")).toBe("Turn interrupted");
    expect(attr(roots[1], "langfuse.observation.metadata.codex.aborted")).toBe("true");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("emits in-progress subagent turns on parent Stop and finalizes them on a later SubagentStop", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-codex-inc-bg-sub-"));
    const day = path.join(dir, "sessions", "2026", "06", "03");
    fs.mkdirSync(day, { recursive: true });
    const parentFile = path.join(day, "rollout-parent-bg.jsonl");
    const childFile = path.join(day, "rollout-child-bg.jsonl");
    const ts = (n: number): string => `2026-06-03T23:10:${String(n).padStart(2, "0")}.000Z`;

    fs.writeFileSync(
      parentFile,
      [
        { timestamp: ts(0), type: "session_meta", payload: { id: "thread-parent-bg" } },
        {
          timestamp: ts(1),
          type: "event_msg",
          payload: { type: "task_started", turn_id: "turn-parent-bg" },
        },
        {
          timestamp: ts(1),
          type: "event_msg",
          payload: { type: "user_message", message: "Spawn background worker" },
        },
        {
          timestamp: ts(2),
          type: "response_item",
          payload: {
            type: "function_call",
            name: "spawn_agent",
            call_id: "call-spawn-bg",
            arguments: '{"message":"Work in background"}',
          },
        },
        {
          timestamp: ts(3),
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-spawn-bg",
            output: '{"agent_id":"thread-child-bg"}',
          },
        },
        {
          timestamp: ts(4),
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Spawned worker" }],
          },
        },
        {
          timestamp: ts(4),
          type: "token_usage_record",
          payload: { usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } },
        },
        {
          timestamp: ts(5),
          type: "event_msg",
          payload: { type: "task_complete", turn_id: "turn-parent-bg" },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );

    const childInProgressLines = [
      {
        timestamp: ts(2),
        type: "session_meta",
        payload: {
          id: "thread-child-bg",
          parent_thread_id: "thread-parent-bg",
          source: { subagent: { thread_spawn: { parent_thread_id: "thread-parent-bg" } } },
        },
      },
      {
        timestamp: ts(2),
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn-child-bg" },
      },
      {
        timestamp: ts(2),
        type: "event_msg",
        payload: { type: "user_message", message: "Work in background" },
      },
      {
        timestamp: ts(3),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Step 0 partial" }],
        },
      },
      {
        timestamp: ts(3),
        type: "token_usage_record",
        payload: { usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } },
      },
    ];
    fs.writeFileSync(
      childFile,
      childInProgressLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    );

    // 1. Parent Stop runs while child turn is still in-progress (no task_complete yet)
    const exportedOnStop = await convertAndMark(parentFile, {
      config: incrementalConfig,
      stoppedTurnId: "turn-parent-bg",
      hookEvent: "Stop",
    });
    expect(exportedOnStop).toEqual(["turn-parent-bg"]);

    const spansOnStop = exporter.getFinishedSpans();
    const subPromptOnStop = spansOnStop.find(
      (s) =>
        s.name === "User Prompt" && attr(s, "langfuse.observation.input") === "Work in background",
    )!;
    expect(subPromptOnStop).toBeDefined();
    expect(spansOnStop.filter((s) => s.name === "LLM Subagent")).toHaveLength(1);
    expect(fs.existsSync(`${childFile}.langfuse`)).toBe(false);

    // 2. Background subagent finishes later and SubagentStop fires on parent rollout
    exporter.reset();
    const childCompletedLines = [
      ...childInProgressLines,
      {
        timestamp: ts(6),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Background work complete" }],
        },
      },
      {
        timestamp: ts(6),
        type: "token_usage_record",
        payload: { usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 } },
      },
      {
        timestamp: ts(7),
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "turn-child-bg" },
      },
    ];
    fs.writeFileSync(
      childFile,
      childCompletedLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    );

    await convertAndMark(parentFile, {
      config: incrementalConfig,
      hookEvent: "SubagentStop",
    });

    const spansOnSubagentStop = exporter.getFinishedSpans();
    // Only the new step 1 generation is emitted (step 0 is not duplicated), plus child root emitted once
    expect(spansOnSubagentStop.filter((s) => s.name === "LLM Subagent")).toHaveLength(1);
    const subRootFinal = spansOnSubagentStop.find((s) => s.name === "Codex Subagent Turn")!;
    expect(subRootFinal).toBeDefined();
    expect(attr(subRootFinal, "langfuse.observation.output")).toBe("Background work complete");
    expect(subRootFinal.spanContext().traceId).toBe(subPromptOnStop.spanContext().traceId);
    expect(fs.readFileSync(`${childFile}.langfuse`, "utf-8").trim()).toBe("turn-child-bg");

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
