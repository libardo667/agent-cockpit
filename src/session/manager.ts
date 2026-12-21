import { EventEmitter } from "node:events";

import type { AgentProvider, PendingRequest, ProviderEvent } from "../protocol/types.js";
import type { CodexTransportMode } from "../protocol/codex-process.js";
import { ClaudeProvider } from "../providers/claude.js";
import { CodexProvider } from "../providers/codex.js";
import type { AgentKind } from "../state/model.js";
import { SessionModel, type SessionLimits } from "../state/session.js";
import { readWorkspaceSnapshot } from "../workspace/git.js";
import { workspaceName } from "../ui/presentation.js";

export interface SessionSpec {
  agent: AgentKind;
  cwd: string;
  model?: string;
  transportMode?: CodexTransportMode;
  effort?: string;
  permissionMode?: string;
}

export interface ManagerOptions {
  limits?: SessionLimits;
  /** Injected in tests so no agent process is spawned. */
  createProvider?: (spec: SessionSpec) => AgentProvider;
  /** Injected in tests to avoid touching git. */
  readWorkspace?: typeof readWorkspaceSnapshot;
  /** Milliseconds between coalesced notifications to the UI. */
  frameMs?: number;
}

export interface CockpitSession {
  readonly id: string;
  readonly spec: SessionSpec;
  readonly model: SessionModel;
  readonly provider: AgentProvider;
  startedAt: number;
  error: string | null;
  starting: boolean;
  lastSyncAttempt: number;
  lastWorkspaceRefresh: number;
  workspaceRefreshId: number;
}

const ACTIVE_SYNC_MS = 2_000;
const IDLE_SYNC_MS = 20_000;
const ACTIVE_WORKSPACE_MS = 2_500;
const BACKGROUND_WORKSPACE_MS = 30_000;

/**
 * Owns every live agent session and the single clock that services them.
 *
 * Sessions apply their provider events immediately — that is now O(1) per
 * event — but subscribers are notified on a coalesced frame, so a thousand
 * streamed tokens cost one render rather than a thousand. Background sessions
 * keep working while hidden; only the visible one gets fast polling.
 */
export class SessionManager extends EventEmitter {
  readonly sessions: CockpitSession[] = [];
  activeId = "";

  readonly #options: ManagerOptions;
  readonly #listeners = new Set<() => void>();
  readonly #frameMs: number;
  #revision = 0;
  #dirty = false;
  #frame: NodeJS.Timeout | null = null;
  #clock: NodeJS.Timeout | null = null;
  #counter = 0;
  #closed = false;

  constructor(options: ManagerOptions = {}) {
    super();
    this.#options = options;
    this.#frameMs = options.frameMs ?? 40;
  }

  get active(): CockpitSession | undefined {
    return this.sessions.find((session) => session.id === this.activeId) ?? this.sessions[0];
  }

  session(id: string): CockpitSession | undefined {
    return this.sessions.find((entry) => entry.id === id);
  }

  /** Snapshot for `useSyncExternalStore`: any change bumps the revision. */
  snapshot = (): number => this.#revision;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    this.#ensureClock();
    return () => {
      this.#listeners.delete(listener);
    };
  };

  create(spec: SessionSpec): CockpitSession {
    this.#counter += 1;
    const id = `s${this.#counter}`;
    const provider = this.#options.createProvider
      ? this.#options.createProvider(spec)
      : createProvider(spec);
    const model = new SessionModel(
      { id, agent: spec.agent, cwd: spec.cwd, label: sessionLabel(spec, this.#counter) },
      this.#options.limits,
    );
    const session: CockpitSession = {
      id,
      spec,
      model,
      provider,
      startedAt: Date.now(),
      error: null,
      starting: true,
      lastSyncAttempt: 0,
      lastWorkspaceRefresh: 0,
      workspaceRefreshId: 0,
    };
    provider.on("event", (event: ProviderEvent) => {
      const workspaceEpoch = model.workspaceEpoch;
      model.apply(event);
      if (workspaceEpoch !== model.workspaceEpoch) session.lastWorkspaceRefresh = 0;
      if (event.type === "turn.completed" && this.activeId !== id) model.unread = true;
      this.#touch();
    });
    this.sessions.push(session);
    if (!this.activeId) this.activeId = id;
    void provider
      .start()
      .then(() => {
        session.starting = false;
        this.#touch();
      })
      .catch((error: unknown) => {
        session.starting = false;
        session.error = errorMessage(error);
        model.apply({ type: "error", message: session.error });
        this.#touch();
      });
    this.#ensureClock();
    this.#touch();
    return session;
  }

  activate(id: string): void {
    const session = this.session(id);
    if (!session) return;
    this.activeId = id;
    session.model.unread = false;
    session.lastWorkspaceRefresh = 0;
    this.#touch();
  }

  activateOffset(offset: number): void {
    if (this.sessions.length < 2) return;
    const index = this.sessions.findIndex((session) => session.id === this.activeId);
    const next = (index + offset + this.sessions.length) % this.sessions.length;
    this.activate(this.sessions[next]?.id ?? this.activeId);
  }

  close(id: string): void {
    const index = this.sessions.findIndex((session) => session.id === id);
    if (index < 0) return;
    const [session] = this.sessions.splice(index, 1);
    session?.provider.removeAllListeners();
    session?.provider.close();
    if (this.activeId === id) {
      this.activeId = this.sessions[Math.min(index, this.sessions.length - 1)]?.id ?? "";
    }
    this.#touch();
  }

  resolveRequest(sessionId: string, request: PendingRequest, decision: unknown): void {
    const session = this.session(sessionId);
    if (!session?.model.pendingRequests.includes(request)) return;
    session.provider.resolveRequest(request.id, decision);
  }

  /** Force a redraw after view-only state (folds, scrolling) changes. */
  touch(): void {
    this.#touch();
  }

  closeAll(): void {
    this.#closed = true;
    if (this.#clock) clearInterval(this.#clock);
    if (this.#frame) clearTimeout(this.#frame);
    this.#clock = null;
    this.#frame = null;
    for (const session of this.sessions) {
      session.provider.removeAllListeners();
      session.provider.close();
    }
    this.sessions.length = 0;
  }

  async refreshWorkspace(sessionId: string, now = Date.now()): Promise<void> {
    const session = this.session(sessionId);
    if (!session) return;
    const { model } = session;
    const epoch = model.workspaceEpoch;
    const refreshId = ++session.workspaceRefreshId;
    session.lastWorkspaceRefresh = now;
    const readWorkspace = this.#options.readWorkspace ?? readWorkspaceSnapshot;
    const snapshot = await readWorkspace(model.cwd);
    if (this.session(sessionId) !== session || model.workspaceEpoch !== epoch || session.workspaceRefreshId !== refreshId) return;
    model.applyWorkspace(snapshot.branch, snapshot.files);
    this.#touch();
  }

  /** Exposed for tests: run one servicing pass immediately. */
  async tick(now = Date.now()): Promise<void> {
    for (const session of this.sessions) {
      const isActive = session.id === this.activeId;
      const model = session.model;

      const workspaceInterval = isActive ? ACTIVE_WORKSPACE_MS : BACKGROUND_WORKSPACE_MS;
      if (now - session.lastWorkspaceRefresh >= workspaceInterval) {
        void this.refreshWorkspace(session.id, now).catch(() => undefined);
      }

      const syncInterval = model.isBusy ? ACTIVE_SYNC_MS : IDLE_SYNC_MS;
      if (!session.starting && now - session.lastSyncAttempt >= syncInterval) {
        session.lastSyncAttempt = now;
        void session.provider.syncThread().catch((error: unknown) => {
          model.apply({ type: "warning", message: errorMessage(error) });
          this.#touch();
        });
      }
    }
  }

  #ensureClock(): void {
    if (this.#clock || this.#closed) return;
    this.#clock = setInterval(() => void this.tick(), 1_000);
    this.#clock.unref?.();
  }

  #touch(): void {
    this.#revision += 1;
    this.#dirty = true;
    if (this.#frame || this.#closed) return;
    this.#frame = setTimeout(() => {
      this.#frame = null;
      if (!this.#dirty) return;
      this.#dirty = false;
      for (const listener of this.#listeners) listener();
    }, this.#frameMs);
    this.#frame.unref?.();
  }
}

export const createProvider = (spec: SessionSpec): AgentProvider => {
  if (spec.agent === "claude") {
    return new ClaudeProvider({
      cwd: spec.cwd,
      ...(spec.model === undefined ? {} : { model: spec.model }),
      ...(spec.effort === undefined ? {} : { effort: spec.effort }),
      ...(spec.permissionMode === undefined ? {} : { permissionMode: spec.permissionMode }),
    });
  }
  return new CodexProvider({
    cwd: spec.cwd,
    transportMode: spec.transportMode ?? "auto",
    ...(spec.effort === undefined ? {} : { effort: spec.effort }),
    ...(spec.model === undefined ? {} : { model: spec.model }),
  });
};

export const sessionLabel = (spec: SessionSpec, index: number): string =>
  `${index}·${spec.agent === "claude" ? "claude" : "codex"}·${workspaceName(spec.cwd)}`;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
