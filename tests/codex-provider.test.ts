import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { CodexProvider } from "../src/providers/codex.js";
import type { RpcTransport } from "../src/protocol/types.js";

class FakeRpc extends EventEmitter implements RpcTransport {
  readonly request = vi.fn(async (method: string) => {
    if (method === "initialize") return { userAgent: "test" };
    if (method === "thread/start") {
      return {
        thread: { id: "thread-1" },
        model: "test-model",
        cwd: "/work/repo",
        approvalPolicy: "on-request",
        sandbox: { type: "workspaceWrite" },
        reasoningEffort: "medium",
      };
    }
    if (method === "account/rateLimits/read") {
      return {
        rateLimits: {
          limitId: "codex",
          limitName: "Codex",
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 2_000_000_000 },
          secondary: { usedPercent: 60, windowDurationMins: 10_080, resetsAt: 2_000_500_000 },
          planType: "plus",
        },
      };
    }
    if (method === "model/list") {
      return {
        data: [
          {
            model: "test-model",
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [
              { reasoningEffort: "medium", description: "Balanced" },
              { reasoningEffort: "high", description: "Deeper reasoning" },
            ],
          },
        ],
      };
    }
    if (method === "turn/start") {
      return { turn: { id: "turn-1", status: "inProgress", items: [] } };
    }
    if (method === "turn/steer") return { turnId: "turn-1" };
    if (method === "thread/list") {
      return {
        data: [
          {
            id: "thread-2",
            name: "Other project",
            preview: "Continue the parser",
            cwd: "/work/other",
            updatedAt: 100,
            status: { type: "notLoaded" },
            isPinned: true,
          },
        ],
      };
    }
    if (method === "thread/resume") {
      return {
        thread: {
          id: "thread-2",
          cwd: "/work/other",
          turns: [
            {
              id: "turn-old",
              status: "completed",
              items: [
                {
                  id: "user-old",
                  type: "userMessage",
                  content: [{ type: "text", text: "Continue the parser" }],
                },
                { id: "agent-old", type: "agentMessage", text: "I found the issue." },
              ],
            },
          ],
        },
        model: "test-model",
        cwd: "/work/other",
        approvalPolicy: "on-request",
        sandbox: { type: "workspaceWrite" },
        reasoningEffort: "medium",
      };
    }
    if (method === "thread/read") {
      return {
        thread: {
          id: "thread-2",
          status: { type: "idle" },
          turns: [
            {
              id: "turn-old",
              status: "completed",
              items: [
                {
                  id: "user-old",
                  type: "userMessage",
                  content: [{ type: "text", text: "Continue the parser" }],
                },
                { id: "agent-old", type: "agentMessage", text: "I found the issue." },
              ],
            },
          ],
        },
      };
    }
    return {};
  });
  readonly notify = vi.fn();
  readonly respond = vi.fn();
  readonly respondError = vi.fn();
  readonly close = vi.fn();
}

const collect = (provider: CodexProvider): unknown[] => {
  const events: unknown[] = [];
  provider.on("event", (event) => events.push(event));
  return events;
};

const nodeInputsFrom = (events: unknown[]): Array<Record<string, unknown>> =>
  events
    .filter((event): event is { type: "node"; input: Record<string, unknown> } =>
      (event as { type?: string }).type === "node",
    )
    .map((event) => event.input);

describe("CodexProvider", () => {
  it("uses the requested initial effort instead of the server default on the first turn", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", effort: "high", rpc });
    const events = collect(provider);
    await provider.start();
    await provider.refreshStatus();
    rpc.emit("notification", { method: "thread/settings/updated", params: { threadId: "thread-1", threadSettings: { effort: "medium" } } });
    await provider.send("first turn");
    expect(events).toContainEqual(expect.objectContaining({ type: "session.ready", reasoningEffort: "high" }));
    expect(rpc.request).toHaveBeenCalledWith("turn/start", expect.objectContaining({ effort: "high" }));
  });

  it("loads account status, applies a supported effort to the next turn, then steers it", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events = collect(provider);

    await provider.start();
    await provider.refreshStatus();
    expect(() => provider.setReasoningEffort("impossible")).toThrow(
      "impossible is not supported by test-model",
    );
    provider.setReasoningEffort("high");
    await provider.send("Implement the parser");
    await provider.send("Focus on the failing test first");

    expect(
      rpc.request.mock.calls
        .map(([method]) => method)
        .filter((method) =>
          ["initialize", "thread/start", "turn/start", "turn/steer"].includes(method),
        ),
    ).toEqual(["initialize", "thread/start", "turn/start", "turn/steer"]);
    expect(rpc.notify).toHaveBeenCalledWith("initialized", {});
    expect(rpc.request).toHaveBeenCalledWith(
      "turn/start",
      expect.objectContaining({
        threadId: "thread-1",
        cwd: "/work/repo",
        input: [{ type: "text", text: "Implement the parser" }],
        effort: "high",
      }),
    );
    expect(rpc.request).toHaveBeenCalledWith("turn/steer", {
      threadId: "thread-1",
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "Focus on the failing test first" }],
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "session.ready", reasoningEffort: "medium" }),
    );
    expect(events).toContainEqual({
      type: "rateLimits.updated",
      rateLimits: expect.objectContaining({
        planType: "plus",
        primary: expect.objectContaining({ usedPercent: 25, windowDurationMins: 300 }),
      }),
    });
    expect(events).toContainEqual({
      type: "effort.options",
      options: [
        { value: "medium", description: "Balanced" },
        { value: "high", description: "Deeper reasoning" },
      ],
    });
    expect(events).toContainEqual({
      type: "settings.updated",
      model: "test-model",
      reasoningEffort: "high",
    });
    expect(provider.capabilities).toMatchObject({ kind: "codex", threads: true, permissionModes: [] });
  });

  it("maps a command execution to a tool node with its output as a child", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events = collect(provider);
    await provider.start();

    rpc.emit("notification", {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-9",
        item: {
          id: "item-3",
          type: "commandExecution",
          command: "npm test",
          cwd: "/work/repo",
          aggregatedOutput: "1 passing",
          exitCode: 0,
          durationMs: 1_200,
        },
      },
    });

    expect(nodeInputsFrom(events)).toEqual([
      expect.objectContaining({
        id: "turn-9::item-3",
        kind: "tool",
        toolKind: "command",
        label: "$ npm test",
        turnId: "turn-9",
        durationMs: 1_200,
        status: "complete",
      }),
      expect.objectContaining({
        id: "turn-9::item-3::out",
        parentId: "turn-9::item-3",
        kind: "toolOutput",
        body: "1 passing",
      }),
    ]);
  });

  it("marks a non-zero exit as failed and splits a patch into per-file children", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events = collect(provider);
    await provider.start();

    rpc.emit("notification", {
      method: "item/completed",
      params: {
        turnId: "turn-9",
        item: { id: "bad", type: "commandExecution", command: "false", exitCode: 1 },
      },
    });
    rpc.emit("notification", {
      method: "item/completed",
      params: {
        turnId: "turn-9",
        item: {
          id: "patch",
          type: "fileChange",
          changes: [
            { path: "src/a.ts", kind: "modify", diff: "@@ -1 +1 @@" },
            { path: "src/b.ts", kind: "add", diff: "@@ -0 +1 @@" },
          ],
        },
      },
    });

    const inputs = nodeInputsFrom(events);
    expect(inputs[0]).toMatchObject({ id: "turn-9::bad", status: "failed", exitCode: 1 });
    expect(inputs[1]).toMatchObject({ id: "turn-9::patch", kind: "tool", label: "edit 2 files" });
    expect(inputs.slice(2)).toEqual([
      expect.objectContaining({
        id: "turn-9::patch::file:0",
        parentId: "turn-9::patch",
        kind: "file",
        label: "modify src/a.ts",
      }),
      expect.objectContaining({
        id: "turn-9::patch::file:1",
        parentId: "turn-9::patch",
        kind: "file",
        label: "add src/b.ts",
      }),
    ]);
  });

  it("streams deltas into the node the item belongs to", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events = collect(provider);
    await provider.start();

    rpc.emit("notification", {
      method: "item/agentMessage/delta",
      params: { turnId: "turn-9", itemId: "m1", delta: "Hel", phase: "final_answer" },
    });
    rpc.emit("notification", {
      method: "item/reasoning/summaryTextDelta",
      params: { turnId: "turn-9", itemId: "r1", delta: "thinking" },
    });
    rpc.emit("notification", {
      method: "item/reasoning/summaryPartAdded",
      params: { turnId: "turn-9", itemId: "r1" },
    });
    rpc.emit("notification", {
      method: "item/commandExecution/outputDelta",
      params: { turnId: "turn-9", itemId: "c1", delta: "chunk" },
    });

    expect(nodeInputsFrom(events)).toEqual([
      expect.objectContaining({ id: "turn-9::m1", kind: "assistantMessage", appendBody: "Hel", label: "MODEL · answer" }),
      expect.objectContaining({ id: "turn-9::r1", kind: "reasoning", appendBody: "thinking" }),
      expect.objectContaining({ id: "turn-9::r1", appendBody: "\n\n" }),
      expect.objectContaining({
        id: "turn-9::c1::out",
        parentId: "turn-9::c1",
        kind: "toolOutput",
        appendBody: "chunk",
      }),
    ]);
  });

  it("surfaces and answers command approvals without changing policy", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events = collect(provider);
    await provider.start();

    rpc.emit("request", {
      id: 91,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1", turnId: "turn-1", command: "npm test", reason: "Run tests" },
    });

    expect(events).toContainEqual({
      type: "request.received",
      request: {
        id: 91,
        kind: "commandApproval",
        title: "Run command",
        detail: "npm test",
        raw: { threadId: "thread-1", turnId: "turn-1", command: "npm test", reason: "Run tests" },
      },
    });

    provider.resolveRequest(91, "acceptForSession");
    expect(rpc.respond).toHaveBeenCalledWith(91, { decision: "acceptForSession" });
  });

  it("returns structured answers to interactive agent questions", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    await provider.start();

    rpc.emit("request", {
      id: "question-1",
      method: "item/tool/requestUserInput",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "Which scope?",
            options: [{ label: "Focused", description: "Smallest change" }],
          },
        ],
      },
    });
    provider.resolveRequest("question-1", { answers: { scope: { answers: ["Focused"] } } });

    expect(rpc.respond).toHaveBeenCalledWith("question-1", {
      answers: { scope: { answers: ["Focused"] } },
    });
  });

  it("lists native threads and resumes one with its history", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events = collect(provider);
    await provider.start();

    const threads = await provider.listThreads();
    await provider.resumeThread("thread-2");

    expect(threads).toEqual([
      expect.objectContaining({ id: "thread-2", cwd: "/work/other", name: "Other project" }),
    ]);
    expect(rpc.request).toHaveBeenCalledWith("thread/unsubscribe", { threadId: "thread-1" });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "session.ready", threadId: "thread-2", resumed: true }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "history",
        replace: true,
        turns: [
          expect.objectContaining({
            id: "turn-old",
            title: "Continue the parser",
            inputs: [
              expect.objectContaining({ id: "turn-old::user-old", kind: "userMessage" }),
              expect.objectContaining({ id: "turn-old::agent-old", kind: "assistantMessage" }),
            ],
          }),
        ],
      }),
    );
  });

  it("emits nothing on a poll that found no change, which is most polls", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    await provider.start();
    await provider.resumeThread("thread-2");

    const events = collect(provider);
    await provider.syncThread();
    const afterFirst = events.filter((event) => (event as { type: string }).type === "history").length;
    await provider.syncThread();
    await provider.syncThread();
    const afterThird = events.filter((event) => (event as { type: string }).type === "history").length;

    expect(afterFirst).toBe(1);
    expect(afterThird).toBe(1);
    expect(events.filter((event) => (event as { type: string }).type === "synced")).toHaveLength(3);
  });

  it("accepts live user messages authored by another subscribed client", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events = collect(provider);
    await provider.start();

    rpc.emit("notification", {
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-phone" } },
    });
    rpc.emit("notification", {
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-phone",
        item: {
          id: "phone-user",
          type: "userMessage",
          content: [{ type: "text", text: "Continue from my phone" }],
        },
      },
    });

    expect(events).toContainEqual({ type: "turn.started", turnId: "turn-phone" });
    expect(nodeInputsFrom(events)).toContainEqual(
      expect.objectContaining({
        id: "turn-phone::phone-user",
        kind: "userMessage",
        body: "Continue from my phone",
        turnId: "turn-phone",
      }),
    );
  });

  it("ignores notifications addressed to a different thread", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events = collect(provider);
    await provider.start();

    rpc.emit("notification", {
      method: "item/completed",
      params: {
        threadId: "somebody-elses-thread",
        turnId: "turn-x",
        item: { id: "i", type: "agentMessage", text: "not mine" },
      },
    });

    expect(nodeInputsFrom(events)).toHaveLength(0);
  });
});
