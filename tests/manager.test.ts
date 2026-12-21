import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AgentProvider,
  AgentThreadSummary,
  ProviderCapabilities,
  ProviderEvent,
} from "../src/protocol/types.js";
import type { AgentKind } from "../src/state/model.js";
import { SessionManager, sessionLabel, type SessionSpec } from "../src/session/manager.js";

class FakeProvider extends EventEmitter implements AgentProvider {
  readonly capabilities: ProviderCapabilities;
  readonly sent: string[] = [];
  readonly syncThread = vi.fn(async () => {});
  readonly refreshStatus = vi.fn(async () => {});
  readonly interrupt = vi.fn(async () => {});
  readonly resumeThread = vi.fn(async () => {});
  readonly setPermissionMode = vi.fn(async () => {});
  readonly resolveRequest = vi.fn((requestId: number | string, _decision: unknown) => {
    this.fire({ type: "request.resolved", requestId });
  });
  readonly close = vi.fn();
  readonly setReasoningEffort = vi.fn();
  startCalls = 0;
  failStart = false;

  constructor(
    readonly kind: AgentKind,
    readonly cwd = "/work/repo",
  ) {
    super();
    this.capabilities = {
      kind,
      reasoningEffort: true,
      threads: true,
      permissionModes: kind === "claude" ? ["default", "acceptEdits"] : [],
      interrupt: true,
    };
  }

  async start(): Promise<void> {
    this.startCalls += 1;
    if (this.failStart) throw new Error("agent binary missing");
    this.emit("event", {
      type: "session.ready",
      threadId: `${this.kind}-thread`,
      model: `${this.kind}-model`,
      cwd: this.cwd,
      approvalPolicy: "default",
      sandbox: "test",
      reasoningEffort: null,
    } satisfies ProviderEvent);
  }

  async send(text: string): Promise<void> {
    this.sent.push(text);
  }

  async listThreads(): Promise<AgentThreadSummary[]> {
    return [];
  }

  fire(event: ProviderEvent): void {
    this.emit("event", event);
  }
}

const workspace = async () => ({ branch: "main", files: [{ status: " M", path: "a.ts" }] });

const createManager = (): { manager: SessionManager; providers: Map<string, FakeProvider> } => {
  const providers = new Map<string, FakeProvider>();
  const manager = new SessionManager({
    frameMs: 1,
    readWorkspace: workspace as never,
    createProvider: (spec: SessionSpec) => {
      const provider = new FakeProvider(spec.agent, spec.cwd);
      providers.set(`${spec.agent}:${spec.cwd}`, provider);
      return provider;
    },
  });
  return { manager, providers };
};

let active: SessionManager | null = null;
afterEach(() => {
  active?.closeAll();
  active = null;
});

describe("SessionManager", () => {
  it("runs a Codex and a Claude session side by side with separate state", async () => {
    const { manager, providers } = createManager();
    active = manager;
    const codex = manager.create({ agent: "codex", cwd: "/work/repo" });
    const claude = manager.create({ agent: "claude", cwd: "/work/other" });
    await Promise.resolve();

    providers.get("codex:/work/repo")?.fire({ type: "turn.started", turnId: "c1" });
    providers.get("codex:/work/repo")?.fire({
      type: "node",
      input: { id: "n1", turnId: "c1", kind: "assistantMessage", label: "MODEL", body: "codex says hi" },
    });
    providers.get("claude:/work/other")?.fire({ type: "turn.started", turnId: "k1" });
    providers.get("claude:/work/other")?.fire({
      type: "node",
      input: { id: "n1", turnId: "k1", kind: "assistantMessage", label: "CLAUDE", body: "claude says hi" },
    });

    expect(manager.sessions).toHaveLength(2);
    expect(codex.model.nodes.get("n1")?.body.toString()).toBe("codex says hi");
    expect(claude.model.nodes.get("n1")?.body.toString()).toBe("claude says hi");
    expect(codex.model.model).toBe("codex-model");
    expect(claude.model.model).toBe("claude-model");
    expect(manager.active?.id).toBe(codex.id);
  });

  it("keeps a hidden session streaming and flags it when its turn finishes", async () => {
    const { manager, providers } = createManager();
    active = manager;
    manager.create({ agent: "codex", cwd: "/work/repo" });
    const background = manager.create({ agent: "claude", cwd: "/work/other" });
    await Promise.resolve();

    const provider = providers.get("claude:/work/other");
    provider?.fire({ type: "turn.started", turnId: "k1" });
    provider?.fire({
      type: "node",
      input: { id: "x", turnId: "k1", kind: "assistantMessage", label: "CLAUDE", appendBody: "working" },
    });
    expect(background.model.unread).toBe(false);

    provider?.fire({ type: "turn.completed", turnId: "k1", status: "complete" });

    expect(background.model.nodes.get("x")?.body.toString()).toBe("working");
    expect(background.model.unread).toBe(true);

    manager.activate(background.id);
    expect(background.model.unread).toBe(false);
  });

  it("does not flag the visible session as unread", async () => {
    const { manager, providers } = createManager();
    active = manager;
    const session = manager.create({ agent: "codex", cwd: "/work/repo" });
    await Promise.resolve();
    providers.get("codex:/work/repo")?.fire({ type: "turn.started", turnId: "t" });
    providers.get("codex:/work/repo")?.fire({ type: "turn.completed", turnId: "t", status: "complete" });
    expect(session.model.unread).toBe(false);
  });

  it("cycles and closes sessions, keeping a valid active session", async () => {
    const { manager } = createManager();
    active = manager;
    const first = manager.create({ agent: "codex", cwd: "/a" });
    const second = manager.create({ agent: "claude", cwd: "/b" });
    const third = manager.create({ agent: "codex", cwd: "/c" });

    manager.activateOffset(1);
    expect(manager.active?.id).toBe(second.id);
    manager.activateOffset(-1);
    expect(manager.active?.id).toBe(first.id);
    manager.activateOffset(-1);
    expect(manager.active?.id).toBe(third.id);

    manager.close(third.id);
    expect(manager.sessions.map((session) => session.id)).toEqual([first.id, second.id]);
    expect(manager.active?.id).toBe(second.id);

    manager.close(first.id);
    manager.close(second.id);
    expect(manager.sessions).toHaveLength(0);
    expect(manager.active).toBeUndefined();
  });

  it("stops listening to a closed session's provider", async () => {
    const { manager, providers } = createManager();
    active = manager;
    const session = manager.create({ agent: "codex", cwd: "/work/repo" });
    await Promise.resolve();
    const provider = providers.get("codex:/work/repo") as FakeProvider;

    manager.close(session.id);
    provider.fire({ type: "node", input: { id: "late", kind: "assistantMessage", body: "too late" } });

    expect(provider.close).toHaveBeenCalled();
    expect(session.model.nodes.has("late")).toBe(false);
  });

  it("surfaces a session that fails to start instead of dying", async () => {
    const providers: FakeProvider[] = [];
    const manager = new SessionManager({
      frameMs: 1,
      readWorkspace: workspace as never,
      createProvider: () => {
        const provider = new FakeProvider("claude", "/missing");
        provider.failStart = true;
        providers.push(provider);
        return provider;
      },
    });
    active = manager;
    const session = manager.create({ agent: "claude", cwd: "/missing" });
    await vi.waitFor(() => expect(session.starting).toBe(false));

    expect(session.error).toBe("agent binary missing");
    expect(session.model.warnings).toContain("agent binary missing");
    expect(manager.sessions).toHaveLength(1);
  });

  it("coalesces a burst of events into a single notification", async () => {
    const { manager, providers } = createManager();
    active = manager;
    manager.create({ agent: "codex", cwd: "/work/repo" });
    await Promise.resolve();
    const provider = providers.get("codex:/work/repo") as FakeProvider;

    const listener = vi.fn();
    manager.subscribe(listener);
    for (let index = 0; index < 500; index += 1) {
      provider.fire({
        type: "node",
        input: { id: "stream", turnId: "t", kind: "assistantMessage", appendBody: "x" },
      });
    }
    expect(listener).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(listener).toHaveBeenCalled());
    expect(listener.mock.calls.length).toBeLessThan(5);
    expect(manager.snapshot()).toBeGreaterThan(500);
  });

  it("polls a busy session often and an idle one rarely", async () => {
    const { manager, providers } = createManager();
    active = manager;
    manager.create({ agent: "codex", cwd: "/work/repo" });
    await Promise.resolve();
    const provider = providers.get("codex:/work/repo") as FakeProvider;

    const start = 1_000_000;
    await manager.tick(start);
    await manager.tick(start + 3_000);
    expect(provider.syncThread).toHaveBeenCalledTimes(1);

    provider.fire({ type: "turn.started", turnId: "t1" });
    await manager.tick(start + 25_000);
    await manager.tick(start + 27_500);
    expect(provider.syncThread).toHaveBeenCalledTimes(3);
  });

  it("refreshes the workspace of the visible session far more often", async () => {
    const readWorkspace = vi.fn(workspace);
    const manager = new SessionManager({
      frameMs: 1,
      readWorkspace: readWorkspace as never,
      createProvider: (spec) => new FakeProvider(spec.agent, spec.cwd),
    });
    active = manager;
    manager.create({ agent: "codex", cwd: "/visible" });
    manager.create({ agent: "codex", cwd: "/hidden" });

    const start = 5_000_000;
    await manager.tick(start);
    readWorkspace.mockClear();
    await manager.tick(start + 3_000);

    expect(readWorkspace.mock.calls.map(([cwd]) => cwd)).toEqual(["/visible"]);
  });

  it("clears old workspace data and ignores stale refreshes after a thread or cwd change", async () => {
    const provider = new FakeProvider("codex", "/old");
    const reads: Array<{ cwd: string; resolve: (snapshot: Awaited<ReturnType<typeof workspace>>) => void }> = [];
    const manager = new SessionManager({
      createProvider: () => provider,
      readWorkspace: (cwd) => new Promise((resolve) => reads.push({ cwd, resolve })),
    });
    active = manager;
    const session = manager.create({ agent: "codex", cwd: "/old" });
    await Promise.resolve();
    session.model.applyWorkspace("old", [{ path: "old.txt", status: " M" }]);
    const old = manager.refreshWorkspace(session.id);
    provider.fire({ type: "session.location.updated", threadId: "new-thread", cwd: "/new" });
    expect(session.model.workspaceFiles).toEqual([]);
    const fresh = manager.refreshWorkspace(session.id);
    expect(reads.map((read) => read.cwd)).toEqual(["/old", "/new"]);
    reads[1]!.resolve({ branch: "new", files: [{ path: "new.txt", status: "??" }] });
    await fresh;
    reads[0]!.resolve({ branch: "old", files: [{ path: "old.txt", status: " M" }] });
    await old;
    expect(session.model.workspaceBranch).toBe("new");
    expect(session.model.workspaceFiles[0]?.path).toBe("new.txt");
    provider.fire({ type: "session.location.updated", threadId: "another-thread", cwd: "/new" });
    expect(session.model.workspaceFiles).toEqual([]);
    expect(session.model.workspaceBranch).toBe("");
  });

  it("routes an approval answer to the session that asked", async () => {
    const { manager, providers } = createManager();
    active = manager;
    const session = manager.create({ agent: "codex", cwd: "/work/repo" });
    await Promise.resolve();
    const provider = providers.get("codex:/work/repo") as FakeProvider;
    provider.fire({
      type: "request.received",
      request: { id: 7, kind: "commandApproval", title: "Run", detail: "rm", raw: {} },
    });
    expect(session.model.pendingRequests).toHaveLength(1);

    manager.resolveRequest(session.id, session.model.pendingRequests[0]!, "decline");

    expect(provider.resolveRequest).toHaveBeenCalledWith(7, "decline");
    expect(session.model.pendingRequests).toHaveLength(0);
  });

  it("cannot resolve a replacement request using an obsolete displayed request", async () => {
    const { manager, providers } = createManager();
    active = manager;
    const session = manager.create({ agent: "codex", cwd: "/work/repo" });
    await Promise.resolve();
    const provider = providers.get("codex:/work/repo")!;
    provider.fire({
      type: "request.received",
      request: { id: 7, kind: "commandApproval", title: "Run", detail: "first", raw: {} },
    });
    const obsolete = session.model.pendingRequests[0]!;
    provider.fire({
      type: "request.received",
      request: { id: 7, kind: "commandApproval", title: "Run", detail: "second", raw: {} },
    });
    manager.resolveRequest(session.id, obsolete, "accept");
    expect(provider.resolveRequest).not.toHaveBeenCalled();
    manager.resolveRequest(session.id, session.model.pendingRequests[0]!, "decline");
    expect(provider.resolveRequest).toHaveBeenCalledExactlyOnceWith(7, "decline");
  });

  it("labels sessions so two agents on one repo stay distinguishable", () => {
    expect(sessionLabel({ agent: "codex", cwd: "/home/me/projects/api" }, 1)).toBe("1·codex·api");
    expect(sessionLabel({ agent: "claude", cwd: "/home/me/projects/api" }, 2)).toBe("2·claude·api");
  });
});
