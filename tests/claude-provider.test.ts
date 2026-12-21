import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { createElement } from "react";
import { render } from "ink";

import { describe, expect, it, vi } from "vitest";

import type { StreamJsonProcess } from "../src/protocol/stream-json.js";
import type { NodeInput, ProviderEvent } from "../src/protocol/types.js";
import { ClaudeProvider, turnsFromRecords } from "../src/providers/claude.js";
import { ClaudeMapper, toolLabel, resultText } from "../src/providers/claude-messages.js";
import { SessionModel } from "../src/state/session.js";
import { SessionManager } from "../src/session/manager.js";
import { App } from "../src/ui/App.js";

class FakeProcess extends EventEmitter {
  readonly sent: Array<Record<string, unknown>> = [];
  readonly send = vi.fn((message: Record<string, unknown>) => {
    this.sent.push(message);
  });
  readonly close = vi.fn();

  emitMessage(message: Record<string, unknown>): void {
    this.emit("message", message);
  }

  handshake(): void {
    const request = this.sent.find(
      (message) => String((message.request as Record<string, unknown>)?.subtype) === "initialize",
    );
    this.emitMessage({
      type: "control_response",
      response: { subtype: "success", request_id: String(request?.request_id ?? "") },
    });
  }

  init(sessionId = "session-1"): void {
    this.emitMessage({
      type: "system",
      subtype: "init",
      session_id: sessionId,
      cwd: "/work/repo",
      model: "claude-fable-5",
      permissionMode: "default",
    });
  }
}

const startProvider = async (): Promise<{
  provider: ClaudeProvider;
  child: FakeProcess;
  events: ProviderEvent[];
  args: string[];
}> => {
  const child = new FakeProcess();
  let args: string[] = [];
  const provider = new ClaudeProvider({
    cwd: "/work/repo",
    spawn: (spawnArgs) => {
      args = spawnArgs;
      queueMicrotask(() => child.handshake());
      return child as unknown as StreamJsonProcess;
    },
  });
  const events: ProviderEvent[] = [];
  provider.on("event", (event: ProviderEvent) => events.push(event));
  await provider.start();
  return { provider, child, events, args: args as string[] };
};

const inputs = (events: ProviderEvent[]): NodeInput[] =>
  events.flatMap((event) => (event.type === "node" ? [event.input] : []));

describe("ClaudeMapper", () => {
  it("turns one assistant message into thinking, prose, and tool nodes", () => {
    const mapper = new ClaudeMapper();
    mapper.turnId = "t1";
    const nodes = mapper.assistant({
      uuid: "rec-1",
      message: {
        id: "msg_1",
        content: [
          { type: "thinking", thinking: "consider the options" },
          { type: "text", text: "Running the tests." },
          { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test", description: "tests" } },
        ],
      },
    });

    expect(nodes).toEqual([
      expect.objectContaining({ id: "msg_1#0:rec-1", kind: "reasoning", body: "consider the options" }),
      expect.objectContaining({ id: "msg_1#1:rec-1", kind: "assistantMessage", body: "Running the tests." }),
      expect.objectContaining({
        id: "tool:toolu_1",
        kind: "tool",
        toolKind: "command",
        label: "$ npm test",
        detail: "tests",
      }),
    ]);
    expect(mapper.toolNodeId("toolu_1")).toBe("tool:toolu_1");
  });

  it("attaches a tool result to its call and resolves the call's status", () => {
    const mapper = new ClaudeMapper();
    mapper.turnId = "t1";
    mapper.assistant({
      message: { id: "msg_1", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }] },
    });

    const nodes = mapper.user({
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "1 passing", is_error: false }],
      },
    });

    expect(nodes).toEqual([
      expect.objectContaining({ id: "tool:toolu_1", kind: "tool", status: "complete" }),
      expect.objectContaining({
        id: "toolu_1::result",
        parentId: "tool:toolu_1",
        kind: "toolOutput",
        body: "1 passing",
        status: "complete",
      }),
    ]);
  });

  it("marks a failed tool result as failed on both the call and the output", () => {
    const mapper = new ClaudeMapper();
    mapper.turnId = "t1";
    mapper.assistant({
      message: { id: "m", content: [{ type: "tool_use", id: "tu", name: "Write", input: { file_path: "/a" } }] },
    });
    const nodes = mapper.user({
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu", content: "denied", is_error: true }] },
    });
    expect(nodes.every((entry) => entry.status === "failed")).toBe(true);
  });

  it("nests a subagent's messages inside the Task that spawned it", () => {
    const mapper = new ClaudeMapper();
    mapper.turnId = "t1";
    mapper.assistant({
      message: {
        id: "msg_1",
        content: [{ type: "tool_use", id: "toolu_task", name: "Task", input: { subagent_type: "Explore", description: "find it" } }],
      },
    });

    const nested = mapper.assistant({
      parent_tool_use_id: "toolu_task",
      message: { id: "msg_2", content: [{ type: "text", text: "searching" }] },
    });

    expect(nested[0]).toMatchObject({ parentId: "tool:toolu_task" });
  });

  it("streams text and thinking deltas but leaves partial tool JSON alone", () => {
    const mapper = new ClaudeMapper();
    mapper.turnId = "t1";
    mapper.streamEvent({ event: { type: "message_start", message: { id: "msg_9" } } });
    const started = mapper.streamEvent({
      event: { type: "content_block_start", index: 0, content_block: { type: "text" } },
    });
    const delta = mapper.streamEvent({
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
    });
    const toolStart = mapper.streamEvent({
      event: {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "tu", name: "Read" },
      },
    });
    const partialJson = mapper.streamEvent({
      event: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"fi' } },
    });
    const stopped = mapper.streamEvent({ event: { type: "content_block_stop", index: 0 } });

    expect(started[0]).toMatchObject({ id: "msg_9#0", kind: "assistantMessage", status: "running" });
    expect(delta[0]).toMatchObject({ id: "msg_9#0", appendBody: "Hel" });
    expect(toolStart[0]).toMatchObject({ id: "tool:tu", kind: "tool", toolKind: "read" });
    expect(partialJson).toEqual([]);
    expect(stopped[0]).toMatchObject({ id: "msg_9#0", status: "complete" });
  });

  it("does not repeat prose the stream already delivered", () => {
    // Claude Code emits one `assistant` record per content block, each with the
    // shared message id and its own block at index 0. Keying on that index made
    // every streamed message appear twice in the transcript.
    const mapper = new ClaudeMapper();
    mapper.turnId = "t1";
    mapper.streamEvent({ event: { type: "message_start", message: { id: "msg_5" } } });
    mapper.streamEvent({
      event: { type: "content_block_start", index: 1, content_block: { type: "text" } },
    });
    mapper.streamEvent({
      event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "answer" } },
    });

    const late = mapper.assistant({
      uuid: "rec-9",
      message: { id: "msg_5", content: [{ type: "text", text: "answer" }] },
    });

    expect(late).toEqual([]);
  });

  it("still records prose for a message the stream never carried", () => {
    const mapper = new ClaudeMapper();
    mapper.turnId = "t1";
    mapper.streamEvent({ event: { type: "message_start", message: { id: "msg_streamed" } } });

    const nodes = mapper.assistant({
      uuid: "rec-2",
      parent_tool_use_id: "unknown",
      message: { id: "msg_other", content: [{ type: "text", text: "subagent said this" }] },
    });

    expect(nodes).toEqual([
      expect.objectContaining({ kind: "assistantMessage", body: "subagent said this" }),
    ]);
  });

  it("refines a streamed tool call in place once its input is known", () => {
    const mapper = new ClaudeMapper();
    mapper.turnId = "t1";
    mapper.streamEvent({ event: { type: "message_start", message: { id: "msg_6" } } });
    const streamed = mapper.streamEvent({
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_x", name: "Bash" },
      },
    });
    const complete = mapper.assistant({
      uuid: "rec-3",
      message: {
        id: "msg_6",
        content: [{ type: "tool_use", id: "toolu_x", name: "Bash", input: { command: "ls src" } }],
      },
    });

    expect(streamed[0]).toMatchObject({ id: "tool:toolu_x", label: "Bash" });
    expect(complete[0]).toMatchObject({ id: "tool:toolu_x", label: "$ ls src" });
  });

  it("labels the tools a reader actually needs to recognise", () => {
    expect(toolLabel("Bash", { command: "ls -la\nsecond line" }).label).toBe("$ ls -la");
    expect(toolLabel("Read", { file_path: "/a/b/c/d/e.ts" }).label).toBe("read …/c/d/e.ts");
    expect(toolLabel("Task", { subagent_type: "Explore", description: "look" })).toEqual({
      label: "agent Explore",
      detail: "look",
    });
    expect(toolLabel("mcp__github__create_issue", {}).label).toBe("mcp github · create_issue");
    expect(toolLabel("Unknown", {}).label).toBe("Unknown");
  });

  it("reads tool results whether they arrive as a string or as blocks", () => {
    expect(resultText("plain")).toBe("plain");
    expect(resultText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe(
      "a\n[image]\nb",
    );
    expect(resultText(undefined)).toBe("");
  });
});

describe("ClaudeProvider", () => {
  it("launches a resumable streaming session and reports it ready", async () => {
    const { events, args, provider } = await startProvider();

    expect(args).toEqual(
      expect.arrayContaining([
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--forward-subagent-text",
        "--session-id",
      ]),
    );
    // Readiness comes from the handshake, because `system/init` is not emitted
    // until the first prompt — waiting for it would deadlock the first send.
    const ready = events[0] as { type: string; threadId: string; transport: string };
    expect(ready).toMatchObject({ type: "session.ready", transport: "stream-json" });
    expect(args[args.indexOf("--session-id") + 1]).toBe(ready.threadId);
    expect(provider.capabilities.permissionModes).toContain("acceptEdits");
  });

  it("corrects the announced model and mode when init finally arrives", async () => {
    const { child, events } = await startProvider();
    expect(events.filter((event) => event.type === "session.ready")).toHaveLength(1);

    child.init();

    expect(events.filter((event) => event.type === "session.ready")).toHaveLength(1);
    expect(events).toContainEqual({
      type: "settings.updated",
      model: "claude-fable-5",
      reasoningEffort: null,
    });
  });

  it("does not reset a running turn when init lands mid-turn", async () => {
    const { provider, child, events } = await startProvider();
    await provider.send("go");
    child.init();
    expect(events.filter((event) => event.type === "session.ready")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn.started")).toHaveLength(1);
  });

  it("opens a turn on send and closes it on the result, with cost and context", async () => {
    const { provider, child, events } = await startProvider();
    await provider.send("do the thing");

    const started = events.find((event) => event.type === "turn.started");
    expect(started).toMatchObject({ title: "do the thing" });
    expect(child.sent.at(-1)).toEqual({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "do the thing" }] },
    });

    child.emitMessage({
      type: "result",
      subtype: "success",
      is_error: false,
      total_cost_usd: 0.25,
      usage: { iterations: [{ input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }] },
      modelUsage: { "claude-fable-5": { contextWindow: 200_000 } },
    });

    expect(events).toContainEqual({ type: "cost.updated", totalUsd: 0.25 });
    expect(events).toContainEqual({
      type: "token.updated",
      usage: { used: 105, contextWindow: 200_000 },
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "turn.completed", status: "complete" }),
    );
  });

  it("does not open a second turn when steering a running one", async () => {
    const { provider, events } = await startProvider();
    await provider.send("first");
    await provider.send("steer");
    expect(events.filter((event) => event.type === "turn.started")).toHaveLength(1);
  });

  it("reports a failed result as a failed turn", async () => {
    const { provider, child, events } = await startProvider();
    await provider.send("go");
    child.emitMessage({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "tool loop exceeded",
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "turn.completed", status: "failed", error: "tool loop exceeded" }),
    );
  });

  it("interrupts through the control protocol", async () => {
    const { provider, child } = await startProvider();
    await provider.send("long job");
    await provider.interrupt();
    expect(child.sent.at(-1)).toMatchObject({
      type: "control_request",
      request: { subtype: "interrupt" },
    });
  });

  it("changes permission mode live and rejects modes the CLI has no name for", async () => {
    const { provider, child, events } = await startProvider();
    const change = provider.setPermissionMode("acceptEdits");
    await vi.waitFor(() => expect(child.sent.at(-1)).toMatchObject({ request: { subtype: "set_permission_mode" } }));
    expect(child.sent.at(-1)).toMatchObject({
      request: { subtype: "set_permission_mode", mode: "acceptEdits" },
    });
    expect(events).not.toContainEqual({ type: "permissionMode.updated", mode: "acceptEdits" });
    child.emitMessage({ type: "control_response", response: { subtype: "success", request_id: "wrong-id" } });
    expect(events).not.toContainEqual({ type: "permissionMode.updated", mode: "acceptEdits" });
    const id = child.sent.at(-1)?.request_id;
    child.emitMessage({ type: "control_response", response: { subtype: "success", request_id: id } });
    await change;
    expect(events).toContainEqual({ type: "permissionMode.updated", mode: "acceptEdits" });
    await expect(provider.setPermissionMode("yolo")).rejects.toThrow("Unknown permission mode");
  });

  it("displays a permission change in the terminal only after the matching success response", async () => {
    const child = new FakeProcess();
    const provider = new ClaudeProvider({ cwd: "/work/repo", spawn: () => {
      queueMicrotask(() => child.handshake());
      return child as unknown as StreamJsonProcess;
    } });
    const manager = new SessionManager({ createProvider: () => provider, frameMs: 1, readWorkspace: async () => ({ branch: "fixture", files: [] }) });
    const session = manager.create({ agent: "claude", cwd: "/work/repo" });
    const frames: string[] = [];
    const stdout = new Writable({ write(chunk, _encoding, callback) { frames.push(String(chunk)); callback(); } });
    Object.assign(stdout, { columns: 120, rows: 42, isTTY: true });
    const stdin = new PassThrough();
    Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    const view = render(createElement(App, { manager }), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true, patchConsole: false, exitOnCtrlC: false, interactive: true,
    });
    const screen = () => frames.findLast((frame) => frame.includes("COCKPIT")) ?? "";
    const visible = (text: string) => vi.waitFor(() => expect(screen()).toContain(text));
    try {
      await vi.waitFor(() => expect(session.starting).toBe(false));
      await visible("claude ›");
      stdin.write("/permission acceptEdits");
      await visible("/permission acceptEdits");
      stdin.write("\r");
      await visible("Current: default");
      await vi.waitFor(() => expect(child.sent.at(-1)).toMatchObject({ request: { subtype: "set_permission_mode", mode: "acceptEdits" } }));
      child.emitMessage({ type: "control_response", response: { subtype: "success", request_id: "wrong-id" } });
      expect(session.model.permissionMode).toBe("default");
      expect(screen()).toContain("Current: default");
      child.emitMessage({ type: "control_response", response: { subtype: "success", request_id: child.sent.at(-1)?.request_id } });
      await visible("Current: acceptEdits");
      expect(session.model.permissionMode).toBe("acceptEdits");
    } finally { view.unmount(); manager.closeAll(); }
  });

  it("rejects failed or disconnected permission changes without reporting the requested mode", async () => {
    const { provider, child, events } = await startProvider();
    const change = provider.setPermissionMode("acceptEdits");
    await vi.waitFor(() => expect(child.sent.at(-1)).toMatchObject({ request: { subtype: "set_permission_mode" } }));
    const rejected = expect(change).rejects.toThrow("permission refused");
    child.emitMessage({ type: "control_response", response: { subtype: "error", request_id: child.sent.at(-1)?.request_id, error: "permission refused" } });
    await rejected;
    const changeAgain = provider.setPermissionMode("acceptEdits");
    await Promise.resolve();
    const disconnected = expect(changeAgain).rejects.toThrow("lost child");
    child.emit("close", new Error("lost child"));
    await disconnected;
    expect(events).not.toContainEqual({ type: "permissionMode.updated", mode: "acceptEdits" });
    await expect(provider.setPermissionMode("acceptEdits")).rejects.toThrow("not running");
  });

  it("times out permission changes and ignores acknowledgements that arrive afterward", async () => {
    const { provider, child, events } = await startProvider();
    vi.useFakeTimers();
    try {
      const change = provider.setPermissionMode("acceptEdits");
      const rejected = expect(change).rejects.toThrow("did not acknowledge set_permission_mode");
      await vi.advanceTimersByTimeAsync(10_000);
      await rejected;
      child.emitMessage({ type: "control_response", response: { subtype: "success", request_id: child.sent.at(-1)?.request_id } });
      expect(events).not.toContainEqual({ type: "permissionMode.updated", mode: "acceptEdits" });
    } finally { vi.useRealTimers(); provider.close(); }
  });

  it("launches resumed sessions in the cwd recorded for that thread", async () => {
    const projectsDir = await mkdtemp(join(tmpdir(), "cockpit-claude-resume-"));
    const project = join(projectsDir, "fixture");
    await mkdir(project);
    await writeFile(join(project, "new-thread.jsonl"), JSON.stringify({ type: "user", cwd: "/work/new", message: { role: "user", content: "previous prompt" } }) + "\n");
    const launches: Array<{ child: FakeProcess; cwd: string }> = [];
    const provider = new ClaudeProvider({ cwd: "/work/old", projectsDir, spawn: (_args, cwd) => {
      const child = new FakeProcess();
      launches.push({ child, cwd });
      queueMicrotask(() => child.handshake());
      return child as unknown as StreamJsonProcess;
    } });
    const events: ProviderEvent[] = [];
    provider.on("event", (event: ProviderEvent) => events.push(event));
    try {
      await provider.start();
      await provider.resumeThread("new-thread");
      expect(launches.map((launch) => launch.cwd)).toEqual(["/work/old", "/work/new"]);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.ready", threadId: "new-thread", cwd: "/work/new", resumed: true }));
      // Old-process messages cannot revise the newly adopted workspace.
      launches[0]!.child.init("old-thread");
      expect(events).not.toContainEqual(expect.objectContaining({ type: "session.location.updated", threadId: "old-thread" }));
    } finally { provider.close(); await rm(projectsDir, { recursive: true, force: true }); }
  });

  it("rejects an error initialize acknowledgement without announcing readiness", async () => {
    const child = new FakeProcess();
    const provider = new ClaudeProvider({ cwd: "/work/repo", spawn: () => child as unknown as StreamJsonProcess });
    const events: ProviderEvent[] = [];
    provider.on("event", (event: ProviderEvent) => events.push(event));
    const starting = provider.start();
    const rejected = expect(starting).rejects.toThrow("initialize refused");
    child.init(); // A system/init alone is not the successful handshake.
    expect(events.filter((event) => event.type === "session.ready")).toHaveLength(0);
    child.emitMessage({ type: "control_response", response: { subtype: "error", request_id: child.sent.at(-1)?.request_id, error: "initialize refused" } });
    await rejected;
    expect(events.filter((event) => event.type === "session.ready")).toHaveLength(0);
    expect(child.close).toHaveBeenCalled();
  });

  it("explains a permission block instead of leaving a bare tool error", async () => {
    const { child, events } = await startProvider();
    child.emitMessage({
      type: "assistant",
      message: { id: "m1", content: [{ type: "tool_use", id: "tu", name: "Write", input: { file_path: "/x" } }] },
    });
    child.emitMessage({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu",
            is_error: true,
            content: "Claude requested permissions to write to /x, but you haven't granted it yet.",
          },
        ],
      },
    });

    expect(events).toContainEqual(
      expect.objectContaining({ type: "warning", message: expect.stringContaining("/permission acceptEdits") }),
    );
  });

  it("declines control requests it cannot serve rather than hanging the CLI", async () => {
    const { child } = await startProvider();
    child.emitMessage({
      type: "control_request",
      request_id: "req-7",
      request: { subtype: "can_use_tool", tool_name: "Bash" },
    });
    expect(child.sent.at(-1)).toMatchObject({
      type: "control_response",
      response: { subtype: "error", request_id: "req-7" },
    });
  });

  it("refuses an effort level the CLI does not accept", async () => {
    const { provider } = await startProvider();
    expect(() => provider.setReasoningEffort("turbo")).toThrow("not a Claude Code effort level");
  });
});

describe("resumed Claude sessions", () => {
  const records = [
    { type: "queue-operation", operation: "enqueue" },
    { type: "user", uuid: "u0", isMeta: true, message: { role: "user", content: "<caveat>ignore me</caveat>" } },
    { type: "user", uuid: "u1", message: { role: "user", content: "first prompt" } },
    {
      type: "assistant",
      uuid: "a1",
      message: { id: "m1", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }] },
    },
    {
      type: "user",
      uuid: "u2",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "a.ts" }] },
    },
    { type: "assistant", uuid: "a2", message: { id: "m2", content: [{ type: "text", text: "found it" }] } },
    { type: "user", uuid: "u3", message: { role: "user", content: "second prompt" } },
    { type: "assistant", uuid: "a3", message: { id: "m3", content: [{ type: "text", text: "done" }] } },
  ];

  it("segments a session file into the turns the user actually took", () => {
    const turns = turnsFromRecords(records);

    expect(turns.map((turn) => turn.title)).toEqual(["first prompt", "second prompt"]);
    expect(turns[0]?.inputs.map((input) => input.kind)).toEqual([
      "userMessage",
      "tool",
      "tool",
      "toolOutput",
      "assistantMessage",
    ]);
    expect(turns[0]?.inputs[3]).toMatchObject({ parentId: "tool:tu1" });
    expect(turns[1]?.inputs).toHaveLength(2);
  });

  it("rebuilds the same nested tree the live stream would have produced", () => {
    const model = new SessionModel({ id: "s", agent: "claude", cwd: "/w", label: "l" });
    model.apply({ type: "history", replace: true, turns: turnsFromRecords(records) });

    const first = model.orderedTurns()[0];
    const tool = model.nodes.get("tool:tu1");
    expect(first?.rootIds).toEqual(["user:u1", "tool:tu1", "m2#0:a2"]);
    expect(tool?.childIds.map((id) => model.nodes.get(id)?.kind)).toEqual(["toolOutput"]);
    expect(model.orderedTurns()).toHaveLength(2);
  });

  it("skips meta records so slash-command noise never becomes a turn", () => {
    const turns = turnsFromRecords([
      { type: "user", uuid: "m", isMeta: true, message: { role: "user", content: "meta only" } },
    ]);
    expect(turns).toEqual([]);
  });
});
