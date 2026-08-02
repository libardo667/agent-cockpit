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

describe("CodexProvider", () => {
  it("loads account status, applies a supported effort to the next turn, then steers it", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events: unknown[] = [];
    provider.on("event", (event) => events.push(event));

    await provider.start();
    await provider.refreshStatus();
    expect(() => provider.setReasoningEffort("impossible")).toThrow(
      "impossible is not supported by test-model",
    );
    provider.setReasoningEffort("high");
    await provider.syncThread();
    await provider.send("Implement the parser");
    await provider.send("Focus on the failing test first");

    expect(rpc.request.mock.calls.map(([method]) => method).filter((method) =>
      ["initialize", "thread/start", "turn/start", "turn/steer"].includes(method),
    )).toEqual([
      "initialize",
      "thread/start",
      "turn/start",
      "turn/steer",
    ]);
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
    expect(events).toContainEqual(expect.objectContaining({ type: "session.ready", reasoningEffort: "medium" }));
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
    expect(events).toContainEqual({ type: "settings.updated", model: "test-model", reasoningEffort: "high" });
  });

  it("surfaces and answers command approvals without changing policy", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events: unknown[] = [];
    provider.on("event", (event) => events.push(event));
    await provider.start();

    rpc.emit("request", {
      id: 91,
      method: "item/commandExecution/requestApproval",
      params: { command: "npm test", reason: "Run tests" },
    });

    expect(events).toContainEqual({
      type: "request.received",
      request: {
        id: 91,
        kind: "commandApproval",
        title: "Run command",
        detail: "npm test",
        raw: { command: "npm test", reason: "Run tests" },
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
    provider.resolveRequest("question-1", {
      answers: { scope: { answers: ["Focused"] } },
    });

    expect(rpc.respond).toHaveBeenCalledWith("question-1", {
      answers: { scope: { answers: ["Focused"] } },
    });
  });

  it("lists native threads and resumes one with its history and workspace", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events: unknown[] = [];
    provider.on("event", (event) => events.push(event));
    await provider.start();

    const threads = await provider.listThreads();
    await provider.resumeThread("thread-2");
    await provider.syncThread();
    await provider.send("Keep going");

    expect(threads).toEqual([
      expect.objectContaining({
        id: "thread-2",
        cwd: "/work/other",
        name: "Other project",
        status: "notLoaded",
      }),
    ]);
    expect(rpc.request).toHaveBeenCalledWith(
      "thread/list",
      expect.objectContaining({ sourceKinds: expect.arrayContaining(["cli", "vscode", "appServer"]) }),
    );
    expect(rpc.request).toHaveBeenCalledWith("thread/unsubscribe", { threadId: "thread-1" });
    expect(rpc.request).toHaveBeenCalledWith("thread/resume", { threadId: "thread-2" });
    expect(rpc.request).toHaveBeenCalledWith("thread/read", {
      threadId: "thread-2",
      includeTurns: true,
    });
    expect(rpc.request).toHaveBeenCalledWith(
      "turn/start",
      expect.objectContaining({ threadId: "thread-2", cwd: "/work/other" }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "session.ready", threadId: "thread-2", cwd: "/work/other" }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "history.loaded",
        items: expect.arrayContaining([
          expect.objectContaining({ id: "user-old", turnId: "turn-old" }),
          expect.objectContaining({ id: "agent-old", turnId: "turn-old" }),
        ]),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "history.synced",
        status: "idle",
        activeTurnId: null,
        items: expect.arrayContaining([
          expect.objectContaining({ id: "user-old", turnId: "turn-old" }),
        ]),
      }),
    );
  });

  it("accepts live user messages authored by another subscribed client", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events: unknown[] = [];
    provider.on("event", (event) => events.push(event));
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
    rpc.emit("notification", {
      method: "item/reasoning/summaryPartAdded",
      params: { threadId: "thread-1", turnId: "turn-phone", itemId: "reason-phone" },
    });

    expect(events).toContainEqual({
      type: "item.started",
      turnId: "turn-phone",
      item: expect.objectContaining({
        id: "phone-user",
        type: "userMessage",
        turnId: "turn-phone",
      }),
    });
    expect(events).toContainEqual({
      type: "reasoning.part",
      turnId: "turn-phone",
      itemId: "reason-phone",
    });
  });
});
