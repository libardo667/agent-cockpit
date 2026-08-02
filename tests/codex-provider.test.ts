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
      };
    }
    if (method === "turn/start") {
      return { turn: { id: "turn-1", status: "inProgress", items: [] } };
    }
    if (method === "turn/steer") return { turnId: "turn-1" };
    return {};
  });
  readonly notify = vi.fn();
  readonly respond = vi.fn();
  readonly respondError = vi.fn();
  readonly close = vi.fn();
}

describe("CodexProvider", () => {
  it("starts a thread, sends a turn, then steers the active turn", async () => {
    const rpc = new FakeRpc();
    const provider = new CodexProvider({ cwd: "/work/repo", rpc });
    const events: unknown[] = [];
    provider.on("event", (event) => events.push(event));

    await provider.start();
    await provider.send("Implement the parser");
    await provider.send("Focus on the failing test first");

    expect(rpc.request.mock.calls.map(([method]) => method)).toEqual([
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
      }),
    );
    expect(rpc.request).toHaveBeenCalledWith("turn/steer", {
      threadId: "thread-1",
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "Focus on the failing test first" }],
    });
    expect(events).toContainEqual(expect.objectContaining({ type: "session.ready" }));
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
});
