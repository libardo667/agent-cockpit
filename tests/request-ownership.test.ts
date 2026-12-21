import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { PassThrough, Writable } from "node:stream";
import { createElement } from "react";
import { render } from "ink";
import { describe, expect, it, vi } from "vitest";

import type { RequestId, RpcTransport } from "../src/protocol/types.js";
import { CodexProvider } from "../src/providers/codex.js";
import { SessionManager } from "../src/session/manager.js";
import { App } from "../src/ui/App.js";

class FakeRpc extends EventEmitter implements RpcTransport {
  readonly responses = vi.fn<(id: RequestId, result: unknown) => void>();
  readonly respondError = vi.fn();
  readonly notify = vi.fn();
  readonly close = vi.fn();
  resumeBarrier: Promise<void> | null = null;

  constructor(readonly initialThread: string, readonly initialCwd = `/fixture/${initialThread}`) { super(); }

  readonly request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    const response = (id: string) => ({
      thread: { id, cwd: id === this.initialThread ? this.initialCwd : `/fixture/${id}`, turns: [] },
      model: "test-model",
      approvalPolicy: "on-request",
      sandbox: { type: "workspaceWrite" },
    });
    switch (method) {
      case "thread/start": return response(this.initialThread);
      case "thread/resume":
        await this.resumeBarrier;
        return response(String(params.threadId));
      case "thread/read": return response(String(params.threadId));
      case "thread/list":
        return { data: [{ id: "B", name: "Project B", preview: "Next task", cwd: "/fixture/B" }] };
      default: return {};
    }
  });

  respond(id: RequestId, result: unknown): void { this.responses(id, result); }

  approval(id: RequestId, threadId: string, turnId: string, command: string): void {
    this.emit("request", {
      id, method: "item/commandExecution/requestApproval", params: { threadId, turnId, command },
    });
  }

  resolved(id: RequestId, threadId: string): void {
    this.emit("notification", { method: "serverRequest/resolved", params: { threadId, requestId: id } });
  }

  startTurn(threadId: string, id: string): void {
    this.emit("notification", { method: "turn/started", params: { threadId, turn: { id } } });
  }

  finishTurn(threadId: string, id: string): void {
    this.emit("notification", { method: "turn/completed", params: { threadId, turn: { id, status: "interrupted" } } });
  }

  questions(threadId: string): void {
    const question = (suffix: string) => ({
      id: `${threadId}-${suffix}`,
      question: `${threadId}-${suffix}`,
      header: `${threadId}-${suffix}`,
      options: [{ label: `${threadId}-${suffix}-choice`, description: "fixture" }],
    });
    this.emit("request", {
      id: 42,
      method: "item/tool/requestUserInput",
      params: { threadId, questions: [question("first"), question("second")] },
    });
  }
}

const harness = (gitCwd?: string) => {
  const cwdA = gitCwd ?? "/fixture/A";
  const rpcA = new FakeRpc("A", cwdA);
  const rpcC = new FakeRpc("C");
  const manager = new SessionManager({
    frameMs: 1,
    createProvider: (spec) => new CodexProvider({ cwd: spec.cwd, rpc: spec.cwd === cwdA ? rpcA : rpcC }),
    ...(gitCwd ? {} : { readWorkspace: async () => ({ branch: "fixture", files: [] }) }),
  });
  const sessionA = manager.create({ agent: "codex", cwd: cwdA });
  const sessionC = manager.create({ agent: "codex", cwd: "/fixture/C" });
  const frames: string[] = [];
  const stdout = new Writable({ write(chunk, _encoding, callback) { frames.push(String(chunk)); callback(); } });
  Object.assign(stdout, { columns: 120, rows: 42, isTTY: true });
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const view = render(createElement(App, { manager }), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
    interactive: true,
  });
  const screen = () => frames.findLast((frame) => frame.includes("COCKPIT")) ?? "";
  const visible = (text: string) => vi.waitFor(() => expect(screen()).toContain(text));
  const press = (key: string) => stdin.write(key);
  return {
    manager, sessionA, sessionC, rpcA, rpcC, screen, visible, press,
    cleanup() { view.unmount(); manager.closeAll(); },
  };
};

describe("request ownership through the terminal", () => {
  it("keeps multi-question answers and free text isolated across same-ID sessions", async () => {
    const h = harness();
    try {
      await h.visible("1·codex·A");
      await vi.waitFor(() => expect(h.sessionA.starting || h.sessionC.starting).toBe(false));
      h.rpcA.questions("A");
      h.rpcC.questions("C");
      await h.visible("Pending: A-first");
      h.press("\x10"); // Ctrl-P focuses this exact request
      await h.visible("A-first (1/2)");
      h.press("1");
      await h.visible("A-second (2/2)");
      h.press("private-A-draft");
      await h.visible("private-A-draft");
      h.press("\x0f"); // Ctrl-O
      await h.visible("Pending: C-first");
      h.press("\x10");
      await h.visible("C-first (1/2)");
      expect(h.screen()).not.toContain("private-A-draft");
      h.press("1");
      await h.visible("C-second (2/2)");
      h.press("1");
      await vi.waitFor(() => expect(h.rpcC.responses).toHaveBeenCalledWith(42, {
        answers: { "C-first": { answers: ["C-first-choice"] }, "C-second": { answers: ["C-second-choice"] } },
      }));
      expect(h.rpcA.responses).not.toHaveBeenCalled();
      h.press("\x0f");
      await h.visible("Pending: A-first");
      h.press("\x10"); // Ctrl-P focuses this exact request
      await h.visible("A-first (1/2)");
      h.press("1");
      await h.visible("A-second (2/2)");
      h.press("1");
      await vi.waitFor(() => expect(h.rpcA.responses).toHaveBeenCalledWith(42, {
        answers: { "A-first": { answers: ["A-first-choice"] }, "A-second": { answers: ["A-second-choice"] } },
      }));
    } finally { h.cleanup(); }
  });

  it("never resumes a previous tab's thread from an open picker", async () => {
    const h = harness();
    try {
      await h.visible("1·codex·A");
      await vi.waitFor(() => expect(h.sessionA.starting || h.sessionC.starting).toBe(false));
      h.press("\x14");
      await h.visible("Project B");
      h.press("\x1b[<0;17;2M"); // click the second tab
      await vi.waitFor(() => expect(h.manager.activeId).toBe(h.sessionC.id));
      await vi.waitFor(() => expect(h.screen()).not.toContain("Project B"));
      h.press("draft");
      await h.visible("codex › draft");
      h.press("\r");
      await vi.waitFor(() => expect(h.rpcC.request).toHaveBeenCalledWith(
        "turn/start", expect.objectContaining({ threadId: "C" }),
      ));
      expect(h.rpcC.request.mock.calls.some(([method]) => method === "thread/resume")).toBe(false);
    } finally { h.cleanup(); }
  });

  it("retires interrupted approvals and filters delayed requests and resolutions after thread switching", async () => {
    const h = harness();
    try {
      await h.visible("1·codex·A");
      await vi.waitFor(() => expect(h.sessionA.starting).toBe(false));
      h.rpcA.startTurn("A", "old-turn");
      h.rpcA.approval(91, "A", "old-turn", "echo harmless-old-request");
      await h.visible("echo harmless-old-request");
      h.press("\x03"); // Ctrl-C
      await vi.waitFor(() => expect(h.rpcA.request).toHaveBeenCalledWith("turn/interrupt", { threadId: "A", turnId: "old-turn" }));
      h.rpcA.finishTurn("A", "old-turn");
      await vi.waitFor(() => expect(h.screen()).not.toContain("echo harmless-old-request"));
      h.rpcA.approval(92, "A", "old-turn", "echo late-completed-turn");
      expect(h.sessionA.model.pendingRequests).toHaveLength(0);
      h.press("\x14"); // Ctrl-T
      await h.visible("Project B");
      h.press("\r");
      await h.visible("1·codex·B");
      await h.visible("codex ›");
      h.rpcA.resolved(91, "A");
      h.rpcA.approval(93, "A", "old-turn", "echo foreign-thread");
      expect(h.sessionA.model.pendingRequests).toHaveLength(0);
      h.press("a");
      await h.visible("codex › a");
      expect(h.rpcA.responses).not.toHaveBeenCalled();
      h.rpcA.startTurn("B", "new-turn");
      h.rpcA.approval(91, "B", "new-turn", "echo genuine-new-approval");
      h.rpcA.resolved(91, "A"); // same ID on the old thread cannot remove the new request
      await h.visible("echo genuine-new-approval");
      h.press("\x10");
      await h.visible("[a] allow once");
      h.press("a");
      await vi.waitFor(() => expect(h.rpcA.responses).toHaveBeenCalledExactlyOnceWith(91, { decision: "accept" }));
    } finally { h.cleanup(); }
  });

  it("stages target-thread requests during resume and discards those whose turns finish first", async () => {
    const h = harness();
    try {
      await h.visible("1·codex·A");
      await vi.waitFor(() => expect(h.sessionA.starting).toBe(false));
      let completeResume!: () => void;
      h.rpcA.resumeBarrier = new Promise<void>((resolve) => { completeResume = resolve; });
      h.press("\x14");
      await h.visible("Project B");
      h.press("\r");
      await vi.waitFor(() => expect(h.rpcA.request).toHaveBeenCalledWith("thread/resume", { threadId: "B" }));
      h.rpcA.approval(12, "B", "finished-on-resume", "echo finished-on-resume");
      h.rpcA.finishTurn("B", "finished-on-resume");
      h.rpcA.approval(13, "B", "waiting-on-resume", "echo waiting-on-resume");
      expect(h.sessionA.model.pendingRequests).toHaveLength(0);
      completeResume();
      await h.visible("echo waiting-on-resume");
      expect(h.screen()).not.toContain("echo finished-on-resume");
      expect(h.sessionA.model.threadId).toBe("B");
      h.press("\x10");
      await h.visible("[a] allow once");
      h.press("d");
      await vi.waitFor(() => expect(h.rpcA.responses).toHaveBeenCalledExactlyOnceWith(13, { decision: "decline" }));
    } finally { h.cleanup(); }
  });

  it("preserves the prior thread's request if resume fails, then retires it on a successful switch", async () => {
    const h = harness();
    try {
      await h.visible("1·codex·A");
      await vi.waitFor(() => expect(h.sessionA.starting).toBe(false));
      // A missed turn notification can leave a request in an apparently idle thread.
      h.rpcA.approval(50, "A", "unobserved-turn", "echo original-approval");
      await h.visible("echo original-approval");
      let failResume!: (error: Error) => void;
      h.rpcA.resumeBarrier = new Promise<void>((_resolve, reject) => { failResume = reject; });
      h.press("\x14");
      await h.visible("Project B");
      h.press("\r");
      await vi.waitFor(() => expect(h.rpcA.request).toHaveBeenCalledWith("thread/resume", { threadId: "B" }));
      h.rpcA.approval(50, "B", "target-turn", "echo staged-approval");
      failResume(new Error("fixture resume failure"));
      await h.visible("fixture resume failure");
      h.press("\x1b"); // Escape
      await h.visible("echo original-approval");
      expect(h.sessionA.model.pendingRequests.map((request) => request.detail)).toEqual(["echo original-approval"]);
      h.rpcA.resumeBarrier = null;
      h.press("\x14");
      await h.visible("Project B");
      h.press("\r");
      await h.visible("1·codex·B");
      expect(h.sessionA.model.pendingRequests).toHaveLength(0);
      h.rpcA.emit("request", {
        id: 51, method: "item/commandExecution/requestApproval", params: { command: "echo unscoped" },
      });
      expect(h.sessionA.model.pendingRequests).toHaveLength(0);
      expect(h.rpcA.responses).not.toHaveBeenCalled();
      h.rpcA.approval(52, "B", "new-turn", "echo valid-approval");
      await h.visible("echo valid-approval");
      h.rpcA.emit("close", new Error("fixture disconnect"));
      await vi.waitFor(() => expect(h.screen()).not.toContain("echo valid-approval"));
      expect(h.sessionA.model.pendingRequests).toHaveLength(0);
      h.rpcA.approval(53, "B", "new-turn", "echo after-disconnect");
      expect(h.sessionA.model.pendingRequests).toHaveLength(0);
      expect(h.rpcA.responses).not.toHaveBeenCalled();
    } finally { h.cleanup(); }
  });

  it("keeps Git stage shortcuts and composer typing separate from an arriving approval until Ctrl-P", async () => {
    const git = promisify(execFile);
    const root = await mkdtemp(join(tmpdir(), "cockpit-focus-"));
    const sub = join(root, "sub");
    await mkdir(sub);
    await git("git", ["init", "-q"], { cwd: root });
    await writeFile(join(root, "note.txt"), "first\n");
    await writeFile(join(sub, "other.txt"), "second\n");
    const h = harness(sub);
    try {
      await vi.waitFor(() => expect(h.sessionA.starting).toBe(false));
      await h.manager.refreshWorkspace(h.sessionA.id);
      await h.visible("note.txt");
      h.press("\x07"); // Ctrl-G
      await h.visible("s stage · a all · u unstage");
      h.rpcA.approval(100, "A", "work", "echo needs consent");
      await h.visible("Ctrl-P review");
      h.press("s");
      await vi.waitFor(async () => expect((await git("git", ["ls-files", "-z"], { cwd: root })).stdout).toBe("note.txt\0"));
      await h.visible("Staged note.txt");
      await vi.waitFor(() => expect(h.screen()).not.toContain("Git operation running"));
      h.press("a");
      await vi.waitFor(async () => expect((await git("git", ["ls-files", "-z"], { cwd: root })).stdout).toBe("note.txt\0sub/other.txt\0"));
      await vi.waitFor(() => expect(h.screen()).not.toContain("Git operation running"));
      expect(h.rpcA.responses).not.toHaveBeenCalled();
      h.press("\x10"); // Ctrl-P
      await h.visible("[a] allow once");
      h.press("\x1b"); // leave review without answering
      await h.visible("Ctrl-P review");
      h.press("\x1b"); // leave Git focus
      await h.visible("Tab folds");
      h.press("s");
      await h.visible("codex › s");
      expect(h.rpcA.responses).not.toHaveBeenCalled();
      h.press("\x10");
      await h.visible("[a] allow once");
      h.press("a");
      await vi.waitFor(() => expect(h.rpcA.responses).toHaveBeenCalledExactlyOnceWith(100, { decision: "accept" }));
      await h.visible("codex › s"); // prior composer draft is preserved
    } finally { h.cleanup(); await rm(root, { recursive: true, force: true }); }
  });
});
