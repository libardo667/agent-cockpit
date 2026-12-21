import { EventEmitter } from "node:events";

import { asRecord } from "../protocol/json-rpc.js";
import {
  startCodexTransport,
  type CodexProcessTransport,
  type CodexTransportMode,
} from "../protocol/codex-process.js";
import type {
  AgentProvider,
  AgentThreadSummary,
  HistoryTurn,
  NodeInput,
  PendingRequest,
  ProviderCapabilities,
  ProviderEvent,
  RequestId,
  RpcNotification,
  RpcRequest,
  RpcTransport,
} from "../protocol/types.js";
import type {
  EffortOption,
  NodeStatus,
  PlanStep,
  RateLimits,
  ToolKind,
} from "../state/model.js";

export interface RawItem {
  id: string;
  type: string;
  turnId?: string;
  status?: string;
  text?: string;
  phase?: string;
  command?: string;
  cwd?: string;
  aggregatedOutput?: string;
  exitCode?: number | null;
  durationMs?: number | null;
  changes?: Array<{ path: string; kind: string; diff?: string }>;
  server?: string;
  tool?: string;
  query?: string;
  summary?: string[];
  content?: unknown[];
  newThreadId?: string;
  [key: string]: unknown;
}

interface CodexProviderOptions {
  cwd: string;
  codexBinary?: string;
  model?: string;
  effort?: string;
  transportMode?: CodexTransportMode;
  rpc?: RpcTransport;
}

interface ServerRequestRecord {
  method: string;
  params: Record<string, unknown>;
  request: PendingRequest;
  threadId: string;
  turnId: string | null;
}

export class CodexProvider extends EventEmitter implements AgentProvider {
  readonly kind = "codex" as const;
  readonly capabilities: ProviderCapabilities = {
    kind: "codex",
    reasoningEffort: true,
    threads: true,
    permissionModes: [],
    interrupt: true,
  };

  readonly #options: CodexProviderOptions;
  readonly #requests = new Map<RequestId, ServerRequestRecord>();
  readonly #finishedTurns = new Set<string>();
  #resumingThreadId: string | null = null;
  readonly #resumingRequests = new Map<RequestId, ServerRequestRecord>();
  readonly #resumingFinishedTurns = new Set<string>();
  #closed = false;
  #rpc: RpcTransport | null;
  #process: CodexProcessTransport | null = null;
  #threadId: string | null = null;
  #activeTurnId: string | null = null;
  #cwd: string;
  #model = "default";
  #reasoningEffort: string | null = null;
  #initialEffort: string | null = null;
  #reasoningEffortOptions: EffortOption[] = [];
  #transportKind: "shared" | "private" = "private";
  #started = false;
  #syncing = false;
  #hasPersistedThread = false;
  #lastSyncSignature = "";

  constructor(options: CodexProviderOptions) {
    super();
    this.#options = options;
    this.#rpc = options.rpc ?? null;
    this.#cwd = options.cwd;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    if (!this.#rpc) {
      this.#process = await startCodexTransport(
        this.#options.cwd,
        this.#options.codexBinary,
        this.#options.transportMode,
      );
      this.#rpc = this.#process.rpc;
      this.#transportKind = this.#process.kind;
    }
    const rpc = this.#rpc;
    this.#attach(rpc);

    await rpc.request("initialize", {
      clientInfo: { name: "agent_cockpit", title: "Agent Cockpit", version: "0.2.0" },
    });
    rpc.notify("initialized", {});

    const startParams: Record<string, unknown> = {
      cwd: this.#options.cwd,
      serviceName: "agent-cockpit",
    };
    if (this.#options.model) startParams.model = this.#options.model;
    const response = asRecord(await rpc.request("thread/start", startParams));
    this.#adoptThread(response, false);
    void this.refreshStatus();
  }

  async send(text: string): Promise<void> {
    const rpc = this.#requireRpc();
    if (!this.#threadId) throw new Error("Codex thread is not ready");
    const threadId = this.#threadId;
    if (this.#resumingThreadId) throw new Error("Wait for the thread switch to finish");
    const input = [{ type: "text", text }];
    if (this.#activeTurnId) {
      await rpc.request("turn/steer", {
        threadId: this.#threadId,
        expectedTurnId: this.#activeTurnId,
        input,
      });
      return;
    }
    const response = asRecord(
      await rpc.request("turn/start", {
        threadId: this.#threadId,
        cwd: this.#cwd,
        input,
        ...(this.#reasoningEffort ? { effort: this.#reasoningEffort } : {}),
      }),
    );
    if (this.#closed || this.#threadId !== threadId) return;
    this.#initialEffort = null;
    const turn = asRecord(response.turn);
    if (turn.id && !this.#isFinished(String(turn.id))) {
      this.#hasPersistedThread = true;
      const turnId = String(turn.id);
      this.#activateTurn(turnId);
      this.#emit({ type: "turn.started", turnId, title: text });
      for (const item of turnItems(turn, turnId)) {
        for (const node of nodeInputs(item, turnId, true)) {
          this.#emit({ type: "node", input: node });
        }
      }
    }
  }

  async interrupt(): Promise<void> {
    if (!this.#threadId || !this.#activeTurnId) return;
    await this.#requireRpc().request("turn/interrupt", {
      threadId: this.#threadId,
      turnId: this.#activeTurnId,
    });
  }

  async listThreads(): Promise<AgentThreadSummary[]> {
    const response = asRecord(
      await this.#requireRpc().request("thread/list", {
        limit: 40,
        sortKey: "recency_at",
        sortDirection: "desc",
        sourceKinds: ["cli", "vscode", "appServer", "unknown"],
      }),
    );
    const threads = Array.isArray(response.data) ? response.data : [];
    return threads.map((entry) => {
      const thread = asRecord(entry);
      const status = asRecord(thread.status);
      return {
        id: String(thread.id),
        name: typeof thread.name === "string" ? thread.name : null,
        preview: String(thread.preview ?? ""),
        cwd: String(thread.cwd ?? ""),
        updatedAt: Number(thread.updatedAt ?? thread.createdAt ?? 0),
        status: String(status.type ?? "notLoaded"),
        isPinned: thread.isPinned === true,
      };
    });
  }

  async resumeThread(threadId: string): Promise<void> {
    if (this.#activeTurnId) throw new Error("Interrupt the active turn before switching threads");
    if (threadId === this.#threadId) return;
    if (this.#resumingThreadId) throw new Error("A thread switch is already in progress");
    const rpc = this.#requireRpc();
    const priorThreadId = this.#threadId;
    this.#resumingThreadId = threadId;
    this.#resumingFinishedTurns.clear();
    try {
      const response = asRecord(await rpc.request("thread/resume", { threadId }));
      const thread = asRecord(response.thread);
      if (String(thread.id) !== threadId) throw new Error("Codex resumed an unexpected thread");
      if (priorThreadId) {
        await rpc.request("thread/unsubscribe", { threadId: priorThreadId }).catch(() => undefined);
      }
      if (this.#closed) throw new Error("Codex transport is closed");
      const turns = Array.isArray(thread.turns) ? thread.turns.map(asRecord) : [];
      const activeTurn = turns.findLast((turn) => turn.status === "inProgress");
      this.#lastSyncSignature = "";
      this.#requests.clear();
      this.#adoptThread(response, true);
      this.#rememberFinishedTurns(turns);
      for (const id of this.#resumingFinishedTurns) this.#finishTurn(id);
      this.#activeTurnId = activeTurn?.id && !this.#isFinished(String(activeTurn.id)) ? String(activeTurn.id) : null;
      this.#emit({
        type: "history",
        turns: turns.map(historyTurn),
        replace: true,
        activeTurnId: this.#activeTurnId,
      });
      if (this.#activeTurnId) this.#emit({ type: "turn.started", turnId: this.#activeTurnId });
      // Requests from the target can arrive before thread/resume returns.
      // Publish them only after the new thread and its history are adopted.
      for (const [id, request] of this.#resumingRequests) {
        request.turnId ??= this.#activeTurnId;
        if (this.#isFinished(request.turnId)) continue;
        if (request.turnId && this.#activeTurnId && request.turnId !== this.#activeTurnId) continue;
        this.#requests.set(id, request);
        this.#emit({ type: "request.received", request: request.request });
      }
      void this.refreshStatus();
    } finally {
      this.#resumingThreadId = null;
      this.#resumingFinishedTurns.clear();
      // A failed resume leaves the prior thread and its requests intact.
      this.#resumingRequests.clear();
    }
  }

  /**
   * Reconcile with the persisted thread.
   *
   * This runs on a timer so phone-authored prompts and missed notifications
   * converge, which means it must be cheap when nothing changed: a signature
   * over ids, statuses, and body lengths decides whether anything is emitted
   * at all. Previously every poll replayed the entire thread through the
   * reducer regardless.
   */
  async syncThread(): Promise<void> {
    if (this.#syncing || !this.#threadId || !this.#hasPersistedThread) return;
    const requestedThreadId = this.#threadId;
    this.#syncing = true;
    try {
      const response = asRecord(
        await this.#requireRpc().request("thread/read", {
          threadId: requestedThreadId,
          includeTurns: true,
        }),
      );
      if (this.#closed || this.#threadId !== requestedThreadId) return;
      const thread = asRecord(response.thread);
      const turns = Array.isArray(thread.turns) ? thread.turns.map(asRecord) : [];
      const activeTurn = turns.findLast((turn) => turn.status === "inProgress");
      this.#rememberFinishedTurns(turns);
      this.#activeTurnId = activeTurn?.id && !this.#isFinished(String(activeTurn.id)) ? String(activeTurn.id) : null;
      const history = turns.map(historyTurn);
      const signature = historySignature(history, this.#activeTurnId);
      this.#emit({ type: "synced", at: Date.now() });
      if (signature === this.#lastSyncSignature) return;
      this.#lastSyncSignature = signature;
      this.#emit({ type: "history", turns: history, activeTurnId: this.#activeTurnId });
    } finally {
      this.#syncing = false;
    }
  }

  async refreshStatus(): Promise<void> {
    const rpc = this.#requireRpc();
    await Promise.all([
      rpc
        .request("account/rateLimits/read", {})
        .then((response) => this.#emitRateLimits(asRecord(response)))
        .catch(() => undefined),
      rpc
        .request("model/list", { limit: 100, includeHidden: true })
        .then((response) => this.#emitEffortOptions(asRecord(response)))
        .catch(() => undefined),
    ]);
  }

  setReasoningEffort(effort: string): void {
    if (!this.#reasoningEffortOptions.length) {
      throw new Error("Reasoning effort choices are not available yet; run /sync and try again");
    }
    if (!this.#reasoningEffortOptions.some((option) => option.value === effort)) {
      throw new Error(`${effort} is not supported by ${this.#model}`);
    }
    this.#initialEffort = null;
    this.#reasoningEffort = effort;
    this.#emit({
      type: "settings.updated",
      model: this.#model,
      reasoningEffort: this.#reasoningEffort,
    });
  }

  async setPermissionMode(): Promise<void> {
    throw new Error("Codex approvals are driven by its own sandbox policy, not a cockpit mode");
  }

  resolveRequest(id: RequestId, decision: unknown): void {
    const pending = this.#requests.get(id);
    if (
      !pending || this.#closed || this.#resumingThreadId || pending.threadId !== this.#threadId ||
      this.#isFinished(pending.turnId) ||
      (pending.turnId && this.#activeTurnId && pending.turnId !== this.#activeTurnId)
    ) return;
    const rpc = this.#requireRpc();
    if (isCommandApproval(pending.method) || isFileApproval(pending.method)) {
      rpc.respond(id, { decision });
    } else if (pending.method === "item/permissions/requestApproval") {
      const accept = decision === "accept" || decision === "acceptForSession";
      const requested = asRecord(pending.params.permissions);
      rpc.respond(id, {
        permissions: accept ? grantedPermissions(requested) : {},
        scope: decision === "acceptForSession" ? "session" : "turn",
      });
    } else if (isUserInputRequest(pending.method)) {
      rpc.respond(id, normalizeAnswers(decision));
    } else {
      rpc.respondError(id, -32601, `Unsupported client request: ${pending.method}`);
    }
    this.#forgetRequest(id, pending);
  }

  close(): void {
    this.#closeRequests();
    this.#process?.stop();
    this.#rpc?.close();
  }

  #attach(rpc: RpcTransport): void {
    rpc.on("notification", (notification: RpcNotification) => this.#onNotification(notification));
    rpc.on("request", (request: RpcRequest) => this.#onRequest(request));
    rpc.on("protocolError", (error: Error) => this.#emit({ type: "error", message: error.message }));
    rpc.on("stderr", (message: string) => {
      const trimmed = message.trim();
      if (trimmed) this.#emit({ type: "warning", message: trimmed });
    });
    rpc.on("close", (error: Error) => {
      this.#closeRequests();
      this.#emit({ type: "transport.closed", message: error.message });
    });
  }

  #onNotification(notification: RpcNotification): void {
    if (this.#closed) return;
    const params = notification.params;
    if (notification.method === "serverRequest/resolved") {
      const id = params.requestId;
      if (typeof id !== "number" && typeof id !== "string") return;
      const owner = requestThreadId(params);
      const current = this.#requests.get(id);
      const staged = this.#resumingRequests.get(id);
      if (!owner && current && staged) return;
      const request = current && (!owner || owner === current.threadId) ? current
        : staged && (!owner || owner === staged.threadId) ? staged : undefined;
      if (!request) return;
      if (typeof params.turnId === "string" && request.turnId && params.turnId !== request.turnId) return;
      if (request === staged) this.#resumingRequests.delete(id);
      else this.#forgetRequest(id, request);
      return;
    }
    if (isThreadEvent(notification.method) && !this.#isCurrentThread(params)) {
      if (notification.method === "turn/completed" && params.threadId === this.#resumingThreadId) {
        const turnId = asRecord(params.turn).id;
        if (typeof turnId === "string") this.#resumingFinishedTurns.add(turnId);
      }
      return;
    }
    const turnId = notificationTurnId(params, this.#activeTurnId);
    switch (notification.method) {
      case "turn/started": {
        const turn = asRecord(params.turn);
        if (!turn.id || this.#isFinished(String(turn.id))) return;
        this.#hasPersistedThread = true;
        const turnId = String(turn.id);
        this.#activateTurn(turnId);
        this.#emit({ type: "turn.started", turnId });
        return;
      }
      case "turn/completed": {
        const turn = asRecord(params.turn);
        const id = String(turn.id ?? this.#activeTurnId ?? "unknown");
        const error = asRecord(turn.error);
        this.#finishTurn(id);
        if (this.#activeTurnId === id) this.#activeTurnId = null;
        this.#emit({
          type: "turn.completed",
          turnId: id,
          status: turnStatus(String(turn.status ?? "completed")),
          ...(error.message ? { error: String(error.message) } : {}),
        });
        return;
      }
      case "turn/plan/updated":
        this.#emit({
          type: "plan.updated",
          steps: Array.isArray(params.plan) ? (params.plan as PlanStep[]) : [],
          ...(typeof params.explanation === "string" ? { explanation: params.explanation } : {}),
          ...(turnId ? { turnId } : {}),
        });
        return;
      case "turn/diff/updated":
        this.#emit({ type: "diff.updated", diff: String(params.diff ?? "") });
        return;
      case "item/started":
      case "item/completed": {
        const item = asRecord(params.item) as RawItem;
        const completed = notification.method === "item/completed";
        for (const input of nodeInputs(item, turnId, completed)) {
          this.#emit({ type: "node", input });
        }
        return;
      }
      case "item/commandExecution/outputDelta":
        this.#emit({
          type: "node",
          input: {
            id: outputId(scopedId(turnId, String(params.itemId))),
            parentId: scopedId(turnId, String(params.itemId)),
            kind: "toolOutput",
            label: "output",
            ...(turnId ? { turnId } : {}),
            appendBody: String(params.delta ?? ""),
          },
        });
        return;
      case "item/plan/delta":
        this.#emit({
          type: "node",
          input: {
            id: scopedId(turnId, String(params.itemId)),
            kind: "plan",
            label: "PLAN",
            ...(turnId ? { turnId } : {}),
            appendBody: String(params.delta ?? ""),
          },
        });
        return;
      case "item/agentMessage/delta":
        this.#emit({
          type: "node",
          input: {
            id: scopedId(turnId, String(params.itemId)),
            kind: "assistantMessage",
            label: messageLabel(typeof params.phase === "string" ? params.phase : undefined),
            ...(turnId ? { turnId } : {}),
            appendBody: String(params.delta ?? ""),
          },
        });
        return;
      case "item/reasoning/summaryTextDelta":
        this.#emit({
          type: "node",
          input: {
            id: scopedId(turnId, String(params.itemId)),
            kind: "reasoning",
            label: "THINKING",
            ...(turnId ? { turnId } : {}),
            appendBody: String(params.delta ?? ""),
          },
        });
        return;
      case "item/reasoning/summaryPartAdded":
        this.#emit({
          type: "node",
          input: {
            id: scopedId(turnId, String(params.itemId)),
            kind: "reasoning",
            label: "THINKING",
            ...(turnId ? { turnId } : {}),
            appendBody: "\n\n",
          },
        });
        return;
      case "thread/tokenUsage/updated": {
        const usage = asRecord(params.tokenUsage);
        const last = asRecord(usage.last);
        this.#emit({
          type: "token.updated",
          usage: {
            used: Number(last.totalTokens ?? 0),
            contextWindow:
              typeof usage.modelContextWindow === "number" ? usage.modelContextWindow : null,
          },
        });
        return;
      }
      case "thread/settings/updated": {
        const settings = asRecord(params.threadSettings);
        const priorModel = this.#model;
        if (typeof settings.cwd === "string" && settings.cwd && settings.cwd !== this.#cwd && this.#threadId) {
          this.#cwd = settings.cwd;
          this.#emit({ type: "session.location.updated", threadId: this.#threadId, cwd: this.#cwd });
        }
        this.#model = String(settings.model ?? this.#model);
        if (!this.#initialEffort && Object.hasOwn(settings, "effort")) {
          this.#reasoningEffort = typeof settings.effort === "string" ? settings.effort : null;
        }
        this.#emit({
          type: "settings.updated",
          model: this.#model,
          reasoningEffort: this.#reasoningEffort,
        });
        if (this.#model !== priorModel) void this.refreshStatus();
        return;
      }
      case "account/rateLimits/updated":
        void this.#requireRpc()
          .request("account/rateLimits/read", {})
          .then((response) => this.#emitRateLimits(asRecord(response)))
          .catch(() => undefined);
        return;
      case "warning":
      case "configWarning":
        this.#emit({
          type: "warning",
          message: String(params.message ?? params.summary ?? "Codex warning"),
        });
        return;
      case "error": {
        const error = asRecord(params.error);
        this.#emit({ type: "error", message: String(error.message ?? "Codex error") });
      }
    }
  }

  #onRequest(request: RpcRequest): void {
    if (this.#closed) return;
    const threadId = requestThreadId(request.params);
    if (threadId && threadId !== this.#threadId && threadId !== this.#resumingThreadId) return;
    if (isSupportedRequest(request.method)) {
      // A reply carries only the RPC id, so an unscoped approval cannot be
      // safely attributed to the visible thread after a switch.
      if (!threadId) {
        this.#emit({ type: "warning", message: "An unscoped App Server request cannot be answered safely here." });
        return;
      }
      const turnId = typeof request.params.turnId === "string"
        ? request.params.turnId
        : threadId === this.#threadId ? this.#activeTurnId : null;
      if (threadId === this.#threadId && this.#isFinished(turnId)) return;
      if (threadId === this.#threadId && turnId && this.#activeTurnId && turnId !== this.#activeTurnId) return;
      if (threadId === this.#resumingThreadId && turnId && this.#resumingFinishedTurns.has(turnId)) return;
      const record: ServerRequestRecord = {
        method: request.method,
        params: request.params,
        request: pendingRequest(request),
        threadId,
        turnId,
      };
      if (threadId === this.#threadId) {
        this.#requests.set(request.id, record);
        this.#emit({ type: "request.received", request: record.request });
      } else {
        this.#resumingRequests.set(request.id, record);
      }
      return;
    }
    if (request.method === "mcpServer/elicitation/request") {
      this.#requireRpc().respond(request.id, { action: "cancel", content: null });
      this.#emit({
        type: "warning",
        message: "An MCP elicitation was cancelled because the cockpit cannot render its form yet.",
      });
      return;
    }
    this.#requireRpc().respondError(
      request.id,
      -32601,
      `Unsupported client request: ${request.method}`,
    );
    this.#emit({ type: "warning", message: `Unsupported App Server request: ${request.method}` });
  }

  #isFinished(turnId: string | null): boolean {
    return turnId !== null && this.#finishedTurns.has(turnId);
  }

  #forgetRequest(id: RequestId, request: ServerRequestRecord): void {
    this.#requests.delete(id);
    if (request.threadId === this.#threadId) this.#emit({ type: "request.resolved", requestId: id });
  }

  #activateTurn(turnId: string): void {
    this.#activeTurnId = turnId;
    for (const [id, request] of this.#requests) {
      request.turnId ??= turnId;
      if (request.turnId !== turnId) this.#forgetRequest(id, request);
    }
  }

  #finishTurn(turnId: string): void {
    if (this.#finishedTurns.has(turnId)) return;
    this.#finishedTurns.add(turnId);
    for (const [id, request] of this.#requests) {
      if (request.threadId !== this.#threadId) continue;
      if (request.turnId === turnId || (!request.turnId && this.#activeTurnId === turnId)) {
        this.#forgetRequest(id, request);
      }
    }
  }

  #rememberFinishedTurns(turns: Record<string, unknown>[]): void {
    for (const turn of turns) {
      const status = turnStatus(String(turn.status ?? "completed"));
      if (turn.id && status !== "running" && status !== "pending") this.#finishTurn(String(turn.id));
    }
  }

  #closeRequests(): void {
    this.#closed = true;
    this.#resumingRequests.clear();
    for (const [id, request] of this.#requests) this.#forgetRequest(id, request);
  }

  #requireRpc(): RpcTransport {
    if (!this.#rpc) throw new Error("Codex transport is not started");
    return this.#rpc;
  }

  #isCurrentThread(params: Record<string, unknown>): boolean {
    const threadId = requestThreadId(params);
    return !threadId || !this.#threadId || threadId === this.#threadId;
  }

  #adoptThread(response: Record<string, unknown>, resumed: boolean): void {
    const thread = asRecord(response.thread);
    this.#threadId = String(thread.id);
    this.#finishedTurns.clear();
    this.#cwd = String(response.cwd ?? thread.cwd ?? this.#cwd);
    this.#activeTurnId = null;
    this.#hasPersistedThread = resumed;
    this.#model = String(response.model ?? this.#options.model ?? "default");
    this.#initialEffort = !resumed ? this.#options.effort ?? null : null;
    this.#reasoningEffort = this.#initialEffort ??
      (typeof response.reasoningEffort === "string" ? response.reasoningEffort : null);
    this.#emit({
      type: "session.ready",
      threadId: this.#threadId,
      model: this.#model,
      cwd: this.#cwd,
      approvalPolicy: String(response.approvalPolicy ?? "default"),
      sandbox: sandboxName(response.sandbox),
      reasoningEffort: this.#reasoningEffort,
      transport: this.#transportKind,
      resumed,
    });
  }

  #emitRateLimits(response: Record<string, unknown>): void {
    const value = rateLimitsFrom(response.rateLimits);
    if (value) this.#emit({ type: "rateLimits.updated", rateLimits: value });
  }

  #emitEffortOptions(response: Record<string, unknown>): void {
    const models = Array.isArray(response.data) ? response.data.map(asRecord) : [];
    const model = models.find((entry) => String(entry.model ?? entry.id ?? "") === this.#model);
    const rawOptions =
      model && Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [];
    this.#reasoningEffortOptions = rawOptions.map((entry) => {
      const option = asRecord(entry);
      return {
        value: String(option.reasoningEffort),
        description: String(option.description ?? ""),
      };
    });
    if (!this.#reasoningEffort && typeof model?.defaultReasoningEffort === "string") {
      this.#reasoningEffort = model.defaultReasoningEffort;
      this.#emit({
        type: "settings.updated",
        model: this.#model,
        reasoningEffort: this.#reasoningEffort,
      });
    }
    this.#emit({ type: "effort.options", options: this.#reasoningEffortOptions });
  }

  #emit(event: ProviderEvent): void {
    this.emit("event", event);
  }
}

// ------------------------------------------------------------- item mapping

const scopedId = (turnId: string | null | undefined, itemId: string): string =>
  turnId ? `${turnId}::${itemId}` : itemId;

const outputId = (nodeId: string): string => `${nodeId}::out`;

export const turnStatus = (status: string): NodeStatus => {
  if (status === "inProgress" || status === "active") return "running";
  if (status === "failed" || status === "error") return "failed";
  if (status === "declined" || status === "rejected") return "declined";
  if (status === "pending" || status === "queued") return "pending";
  return "complete";
};

const messageLabel = (phase: string | undefined): string => {
  if (phase === "commentary") return "MODEL · working";
  if (phase === "final_answer") return "MODEL · answer";
  return phase ? `MODEL · ${phase.replaceAll("_", " ")}` : "MODEL";
};

const userInputText = (content: unknown[] | undefined): string =>
  (content ?? [])
    .map((entry) => {
      if (typeof entry !== "object" || entry === null) return "";
      const input = entry as Record<string, unknown>;
      if (input.type === "text") return String(input.text ?? "");
      if (input.type === "image" || input.type === "localImage") return "[image]";
      if (input.type === "audio" || input.type === "localAudio") return "[audio]";
      if (input.type === "skill") return `[skill: ${String(input.name ?? "unknown")}]`;
      return "";
    })
    .filter(Boolean)
    .join("\n");

/**
 * One Codex item becomes one node — plus children when the item genuinely
 * contains sub-parts (a command's output, a patch's individual files). That
 * containment is what the transcript renders as nesting.
 */
export const nodeInputs = (
  item: RawItem,
  turnId: string | null | undefined,
  completed: boolean,
): NodeInput[] => {
  const id = scopedId(turnId ?? item.turnId, item.id);
  const turn = turnId ?? item.turnId;
  const status = turnStatus(item.status ?? (completed ? "completed" : "inProgress"));
  const base = { id, ...(turn ? { turnId: turn } : {}), status };

  switch (item.type) {
    case "userMessage": {
      const text = userInputText(item.content);
      if (!text) return [];
      return [{ ...base, kind: "userMessage", label: "YOU", body: text, status: "complete" }];
    }
    case "agentMessage":
      return [
        { ...base, kind: "assistantMessage", label: messageLabel(item.phase), body: item.text ?? "" },
      ];
    case "reasoning":
      return [
        { ...base, kind: "reasoning", label: "THINKING", body: item.summary?.join("\n\n") ?? "" },
      ];
    case "plan":
      return [{ ...base, kind: "plan", label: "PLAN", body: item.text ?? "" }];
    case "commandExecution": {
      const nodes: NodeInput[] = [
        {
          ...base,
          kind: "tool",
          toolKind: "command",
          label: `$ ${firstLine(item.command ?? "command")}`,
          detail: item.cwd ?? "",
          exitCode: item.exitCode ?? null,
          durationMs: item.durationMs ?? null,
          status: item.exitCode ? "failed" : status,
        },
      ];
      if (item.aggregatedOutput) {
        nodes.push({
          id: outputId(id),
          parentId: id,
          kind: "toolOutput",
          label: "output",
          ...(turn ? { turnId: turn } : {}),
          body: item.aggregatedOutput,
          status,
        });
      }
      return nodes;
    }
    case "fileChange": {
      const changes = item.changes ?? [];
      const nodes: NodeInput[] = [
        {
          ...base,
          kind: "tool",
          toolKind: "edit",
          label: `edit ${changes.length} file${changes.length === 1 ? "" : "s"}`,
        },
      ];
      changes.forEach((change, index) => {
        nodes.push({
          id: `${id}::file:${index}`,
          parentId: id,
          kind: "file",
          label: `${change.kind} ${change.path}`,
          ...(turn ? { turnId: turn } : {}),
          body: change.diff ?? "",
          status,
          collapsedByDefault: true,
        });
      });
      return nodes;
    }
    case "mcpToolCall":
    case "dynamicToolCall":
      return [
        {
          ...base,
          kind: "tool",
          toolKind: "mcp",
          label: [item.server, item.tool].filter(Boolean).join(" · ") || "tool call",
        },
      ];
    case "collabToolCall":
      return [
        {
          ...base,
          kind: "tool",
          toolKind: "subagent",
          label: item.tool ?? "agent",
          detail: item.newThreadId ?? "",
        },
      ];
    case "webSearch":
      return [
        { ...base, kind: "tool", toolKind: "web", label: "web search", detail: item.query ?? "" },
      ];
    default:
      return [{ ...base, kind: "tool", toolKind: "other", label: item.type }];
  }
};

const turnItems = (turn: Record<string, unknown>, fallbackTurnId?: string): RawItem[] => {
  const turnId = turn.id ? String(turn.id) : fallbackTurnId;
  return Array.isArray(turn.items)
    ? turn.items.map((item) => {
        const value = asRecord(item) as RawItem;
        return turnId ? { ...value, turnId } : value;
      })
    : [];
};

const historyTurn = (turn: Record<string, unknown>): HistoryTurn => {
  const id = String(turn.id ?? "");
  const items = turnItems(turn, id);
  const inputs = items.flatMap((item) => nodeInputs(item, id, item.status !== "inProgress"));
  const firstUser = items.find((item) => item.type === "userMessage");
  return {
    id,
    status: turnStatus(String(turn.status ?? "completed")),
    ...(firstUser ? { title: firstLine(userInputText(firstUser.content)) } : {}),
    inputs,
  };
};

/** Cheap change detector so an unchanged poll costs nothing downstream. */
export const historySignature = (turns: HistoryTurn[], activeTurnId: string | null): string => {
  const parts: string[] = [activeTurnId ?? ""];
  for (const turn of turns) {
    parts.push(turn.id, turn.status, String(turn.inputs.length));
    for (const input of turn.inputs) {
      parts.push(input.id, input.status ?? "", String(input.body?.length ?? 0));
    }
  }
  return parts.join("\0");
};

const firstLine = (value: string): string => {
  const line = value.split("\n", 1)[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
};

const notificationTurnId = (
  params: Record<string, unknown>,
  fallback: string | null,
): string | null => (params.turnId ? String(params.turnId) : fallback);

const requestThreadId = (params: Record<string, unknown>): string | null => {
  const id = params.threadId ?? params.conversationId;
  return typeof id === "string" ? id : null;
};

const isThreadEvent = (method: string): boolean =>
  method.startsWith("turn/") ||
  method.startsWith("item/") ||
  method.startsWith("thread/tokenUsage/") ||
  method === "thread/settings/updated";

const rateLimitsFrom = (value: unknown): RateLimits | null => {
  const rateLimits = asRecord(value);
  if (!Object.keys(rateLimits).length) return null;
  return {
    limitName: typeof rateLimits.limitName === "string" ? rateLimits.limitName : null,
    primary: rateLimitWindow(rateLimits.primary),
    secondary: rateLimitWindow(rateLimits.secondary),
    planType: typeof rateLimits.planType === "string" ? rateLimits.planType : null,
    status: null,
    resetsAt: null,
  };
};

const rateLimitWindow = (value: unknown): RateLimits["primary"] => {
  const window = asRecord(value);
  if (typeof window.usedPercent !== "number") return null;
  return {
    usedPercent: window.usedPercent,
    windowDurationMins:
      typeof window.windowDurationMins === "number" ? window.windowDurationMins : null,
    resetsAt: typeof window.resetsAt === "number" ? window.resetsAt : null,
  };
};

const sandboxName = (sandbox: unknown): string => {
  const value = asRecord(sandbox);
  return String(value.type ?? sandbox ?? "default");
};

const isCommandApproval = (method: string): boolean =>
  method === "item/commandExecution/requestApproval" || method === "execCommandApproval";

const isFileApproval = (method: string): boolean =>
  method === "item/fileChange/requestApproval" || method === "applyPatchApproval";

const isUserInputRequest = (method: string): boolean =>
  method === "item/tool/requestUserInput" || method === "tool/requestUserInput";

const isSupportedRequest = (method: string): boolean =>
  isCommandApproval(method) ||
  isFileApproval(method) ||
  isUserInputRequest(method) ||
  method === "item/permissions/requestApproval";

const pendingRequest = (request: RpcRequest): PendingRequest => {
  const params = request.params;
  if (isCommandApproval(request.method)) {
    return {
      id: request.id,
      kind: "commandApproval",
      title: params.networkApprovalContext ? "Allow network access" : "Run command",
      detail: String(params.command ?? params.reason ?? "Command approval requested"),
      raw: params,
    };
  }
  if (isFileApproval(request.method)) {
    return {
      id: request.id,
      kind: "fileApproval",
      title: "Apply file changes",
      detail: String(params.reason ?? params.grantRoot ?? "File approval requested"),
      raw: params,
    };
  }
  if (request.method === "item/permissions/requestApproval") {
    return {
      id: request.id,
      kind: "permissionApproval",
      title: "Grant additional permissions",
      detail: String(params.reason ?? JSON.stringify(params.permissions ?? {})),
      raw: params,
    };
  }
  const questions = Array.isArray(params.questions) ? params.questions : [];
  const first = asRecord(questions[0]);
  return {
    id: request.id,
    kind: "userInput",
    title: String(first.header ?? "Question"),
    detail: String(first.question ?? "Codex needs your input"),
    raw: params,
  };
};

const grantedPermissions = (requested: Record<string, unknown>): Record<string, unknown> => {
  const granted: Record<string, unknown> = {};
  if (requested.network !== null && requested.network !== undefined) {
    granted.network = requested.network;
  }
  if (requested.fileSystem !== null && requested.fileSystem !== undefined) {
    granted.fileSystem = requested.fileSystem;
  }
  return granted;
};

const normalizeAnswers = (decision: unknown): Record<string, unknown> => {
  const value = asRecord(decision);
  return "answers" in value ? value : { answers: {} };
};

export type { ToolKind };
