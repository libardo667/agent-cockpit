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
  PendingRequest,
  PlanStep,
  ProviderEvent,
  RateLimits,
  ReasoningEffortOption,
  RawItem,
  RequestId,
  RpcNotification,
  RpcRequest,
  RpcTransport,
} from "../protocol/types.js";

interface CodexProviderOptions {
  cwd: string;
  codexBinary?: string;
  model?: string;
  transportMode?: CodexTransportMode;
  rpc?: RpcTransport;
}

interface ServerRequestRecord {
  method: string;
  params: Record<string, unknown>;
}

export class CodexProvider extends EventEmitter implements AgentProvider {
  readonly #options: CodexProviderOptions;
  readonly #requests = new Map<RequestId, ServerRequestRecord>();
  #rpc: RpcTransport | null;
  #process: CodexProcessTransport | null = null;
  #threadId: string | null = null;
  #activeTurnId: string | null = null;
  #cwd: string;
  #model = "default";
  #reasoningEffort: string | null = null;
  #reasoningEffortOptions: ReasoningEffortOption[] = [];
  #transportKind: "shared" | "private" = "private";
  #started = false;
  #syncing = false;
  #hasPersistedThread = false;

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
      clientInfo: {
        name: "agent_cockpit",
        title: "Agent Cockpit",
        version: "0.1.0",
      },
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
    const turn = asRecord(response.turn);
    if (turn.id) {
      this.#hasPersistedThread = true;
      this.#activeTurnId = String(turn.id);
      this.#emit({ type: "turn.started", turnId: this.#activeTurnId });
      for (const item of turnItems(turn, this.#activeTurnId)) {
        this.#emit({ type: "item.completed", item, turnId: this.#activeTurnId });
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
    const rpc = this.#requireRpc();
    const priorThreadId = this.#threadId;
    const response = asRecord(await rpc.request("thread/resume", { threadId }));
    if (priorThreadId) {
      await rpc.request("thread/unsubscribe", { threadId: priorThreadId }).catch(() => undefined);
    }
    this.#adoptThread(response, true);
    void this.refreshStatus();

    const thread = asRecord(response.thread);
    const turns = Array.isArray(thread.turns) ? thread.turns.map(asRecord) : [];
    const items = turns.flatMap((turn) => turnItems(turn));
    this.#emit({ type: "history.loaded", items });

    const activeTurn = turns.findLast((turn) => turn.status === "inProgress");
    if (activeTurn?.id) {
      this.#activeTurnId = String(activeTurn.id);
      this.#emit({ type: "turn.started", turnId: this.#activeTurnId });
    }
  }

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
      if (this.#threadId !== requestedThreadId) return;
      const thread = asRecord(response.thread);
      const turns = Array.isArray(thread.turns) ? thread.turns.map(asRecord) : [];
      const activeTurn = turns.findLast((turn) => turn.status === "inProgress");
      this.#activeTurnId = activeTurn?.id ? String(activeTurn.id) : null;
      const runtimeStatus = String(asRecord(thread.status).type ?? "idle");
      this.#emit({
        type: "history.synced",
        items: turns.flatMap((turn) => turnItems(turn)),
        activeTurnId: this.#activeTurnId,
        status: runtimeStatus === "active" ? "inProgress" : runtimeStatus,
        syncedAt: Date.now(),
      });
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
    this.#reasoningEffort = effort;
    this.#emit({
      type: "settings.updated",
      model: this.#model,
      reasoningEffort: this.#reasoningEffort,
    });
  }

  resolveRequest(id: RequestId, decision: unknown): void {
    const pending = this.#requests.get(id);
    if (!pending) return;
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
    this.#requests.delete(id);
    this.#emit({ type: "request.resolved", requestId: id });
  }

  close(): void {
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
    rpc.on("close", (error: Error) =>
      this.#emit({ type: "transport.closed", message: error.message }),
    );
  }

  #onNotification(notification: RpcNotification): void {
    const params = notification.params;
    if (isThreadEvent(notification.method) && !this.#isCurrentThread(params)) return;
    switch (notification.method) {
      case "turn/started": {
        const turn = asRecord(params.turn);
        if (!turn.id) return;
        this.#hasPersistedThread = true;
        this.#activeTurnId = String(turn.id);
        this.#emit({ type: "turn.started", turnId: this.#activeTurnId });
        return;
      }
      case "turn/completed": {
        const turn = asRecord(params.turn);
        const turnId = String(turn.id ?? this.#activeTurnId ?? "unknown");
        const error = asRecord(turn.error);
        this.#activeTurnId = null;
        const event: ProviderEvent = error.message
          ? {
              type: "turn.completed",
              turnId,
              status: String(turn.status ?? "failed"),
              error: String(error.message),
            }
          : { type: "turn.completed", turnId, status: String(turn.status ?? "completed") };
        this.#emit(event);
        return;
      }
      case "turn/plan/updated":
        this.#emit({
          type: "plan.updated",
          steps: Array.isArray(params.plan) ? (params.plan as PlanStep[]) : [],
          ...(typeof params.explanation === "string" ? { explanation: params.explanation } : {}),
          ...(params.turnId ? { turnId: String(params.turnId) } : {}),
        });
        return;
      case "turn/diff/updated":
        this.#emit({ type: "diff.updated", diff: String(params.diff ?? "") });
        return;
      case "item/started": {
        const turnId = notificationTurnId(params, this.#activeTurnId);
        this.#emit({ type: "item.started", item: withTurn(params.item, turnId), ...(turnId ? { turnId } : {}) });
        return;
      }
      case "item/completed": {
        const turnId = notificationTurnId(params, this.#activeTurnId);
        this.#emit({ type: "item.completed", item: withTurn(params.item, turnId), ...(turnId ? { turnId } : {}) });
        return;
      }
      case "item/commandExecution/outputDelta":
        this.#emit({
          type: "item.output",
          itemId: String(params.itemId),
          delta: String(params.delta ?? ""),
          ...(notificationTurnId(params, this.#activeTurnId)
            ? { turnId: notificationTurnId(params, this.#activeTurnId) as string }
            : {}),
        });
        return;
      case "item/plan/delta":
        this.#emit({
          type: "plan.delta",
          itemId: String(params.itemId),
          delta: String(params.delta ?? ""),
          ...(notificationTurnId(params, this.#activeTurnId)
            ? { turnId: notificationTurnId(params, this.#activeTurnId) as string }
            : {}),
        });
        return;
      case "item/agentMessage/delta":
        this.#emit({
          type: "message.delta",
          itemId: String(params.itemId),
          delta: String(params.delta ?? ""),
          ...(typeof params.phase === "string" ? { phase: params.phase } : {}),
          ...(notificationTurnId(params, this.#activeTurnId)
            ? { turnId: notificationTurnId(params, this.#activeTurnId) as string }
            : {}),
        });
        return;
      case "item/reasoning/summaryTextDelta":
        this.#emit({
          type: "reasoning.delta",
          itemId: String(params.itemId),
          delta: String(params.delta ?? ""),
          ...(notificationTurnId(params, this.#activeTurnId)
            ? { turnId: notificationTurnId(params, this.#activeTurnId) as string }
            : {}),
        });
        return;
      case "item/reasoning/summaryPartAdded":
        this.#emit({
          type: "reasoning.part",
          itemId: String(params.itemId),
          ...(notificationTurnId(params, this.#activeTurnId)
            ? { turnId: notificationTurnId(params, this.#activeTurnId) as string }
            : {}),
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
        this.#model = String(settings.model ?? this.#model);
        if (Object.hasOwn(settings, "effort")) {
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
      case "serverRequest/resolved":
        if (typeof params.requestId === "number" || typeof params.requestId === "string") {
          this.#requests.delete(params.requestId);
          this.#emit({ type: "request.resolved", requestId: params.requestId });
        }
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
    if (isSupportedRequest(request.method)) {
      this.#requests.set(request.id, { method: request.method, params: request.params });
      this.#emit({ type: "request.received", request: pendingRequest(request) });
      return;
    }
    if (request.method === "mcpServer/elicitation/request") {
      this.#requireRpc().respond(request.id, { action: "cancel", content: null });
      this.#emit({
        type: "warning",
        message: "An MCP elicitation was cancelled because this MVP cannot render its form yet.",
      });
      return;
    }
    this.#requireRpc().respondError(request.id, -32601, `Unsupported client request: ${request.method}`);
    this.#emit({ type: "warning", message: `Unsupported App Server request: ${request.method}` });
  }

  #requireRpc(): RpcTransport {
    if (!this.#rpc) throw new Error("Codex transport is not started");
    return this.#rpc;
  }

  #isCurrentThread(params: Record<string, unknown>): boolean {
    return !params.threadId || !this.#threadId || String(params.threadId) === this.#threadId;
  }

  #adoptThread(response: Record<string, unknown>, persisted: boolean): void {
    const thread = asRecord(response.thread);
    this.#threadId = String(thread.id);
    this.#cwd = String(response.cwd ?? thread.cwd ?? this.#cwd);
    this.#activeTurnId = null;
    this.#hasPersistedThread = persisted;
    this.#model = String(response.model ?? this.#options.model ?? "default");
    this.#reasoningEffort =
      typeof response.reasoningEffort === "string" ? response.reasoningEffort : null;
    this.#emit({
      type: "session.ready",
      threadId: this.#threadId,
      model: this.#model,
      cwd: this.#cwd,
      approvalPolicy: String(response.approvalPolicy ?? "default"),
      sandbox: sandboxName(response.sandbox),
      reasoningEffort: this.#reasoningEffort,
      transport: this.#transportKind,
    });
  }

  #emitRateLimits(response: Record<string, unknown>): void {
    const value = rateLimitsFrom(response.rateLimits);
    if (value) this.#emit({ type: "rateLimits.updated", rateLimits: value });
  }

  #emitEffortOptions(response: Record<string, unknown>): void {
    const models = Array.isArray(response.data) ? response.data.map(asRecord) : [];
    const model = models.find(
      (entry) => String(entry.model ?? entry.id ?? "") === this.#model,
    );
    const rawOptions = model && Array.isArray(model.supportedReasoningEfforts)
      ? model.supportedReasoningEfforts
      : [];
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

const turnItems = (turn: Record<string, unknown>, fallbackTurnId?: string): RawItem[] => {
  const turnId = turn.id ? String(turn.id) : fallbackTurnId;
  return Array.isArray(turn.items)
    ? turn.items.map((item) => withTurn(item, turnId))
    : [];
};

const withTurn = (value: unknown, turnId?: string | null): RawItem => {
  const item = asRecord(value) as RawItem;
  return turnId ? { ...item, turnId } : item;
};

const notificationTurnId = (
  params: Record<string, unknown>,
  fallback: string | null,
): string | null => (params.turnId ? String(params.turnId) : fallback);

const isThreadEvent = (method: string): boolean =>
  method.startsWith("turn/") ||
  method.startsWith("item/") ||
  method.startsWith("thread/tokenUsage/") ||
  method === "thread/settings/updated" ||
  method === "serverRequest/resolved";

const rateLimitsFrom = (value: unknown): RateLimits | null => {
  const rateLimits = asRecord(value);
  if (!Object.keys(rateLimits).length) return null;
  return {
    limitId: typeof rateLimits.limitId === "string" ? rateLimits.limitId : null,
    limitName: typeof rateLimits.limitName === "string" ? rateLimits.limitName : null,
    primary: rateLimitWindow(rateLimits.primary),
    secondary: rateLimitWindow(rateLimits.secondary),
    planType: typeof rateLimits.planType === "string" ? rateLimits.planType : null,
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
  if (requested.network !== null && requested.network !== undefined) granted.network = requested.network;
  if (requested.fileSystem !== null && requested.fileSystem !== undefined) {
    granted.fileSystem = requested.fileSystem;
  }
  return granted;
};

const normalizeAnswers = (decision: unknown): Record<string, unknown> => {
  const value = asRecord(decision);
  return "answers" in value ? value : { answers: {} };
};
