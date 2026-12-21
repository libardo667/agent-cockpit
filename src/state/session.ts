import type {
  HistoryTurn,
  NodeInput,
  PendingRequest,
  ProviderEvent,
} from "../protocol/types.js";
import {
  BODY_LIMITS,
  createNode,
  type AgentKind,
  type EffortOption,
  type NodeKind,
  type NodeStatus,
  type PlanStep,
  type RateLimits,
  type TokenUsage,
  type TranscriptNode,
  type Turn,
  type WorkspaceFile,
} from "./model.js";
import { TextBuffer } from "./text-buffer.js";

export interface DiffSummary {
  raw: string;
  files: string[];
  additions: number;
  deletions: number;
}

export interface SessionLimits {
  /** Characters of node bodies retained before older ones are evicted. */
  retainedChars: number;
  /** Transcript nodes retained before the oldest turns are dropped whole. */
  maxNodes: number;
  /** Warnings kept for the status panel. */
  maxWarnings: number;
}

export const DEFAULT_SESSION_LIMITS: SessionLimits = {
  retainedChars: 8_000_000,
  maxNodes: 20_000,
  maxWarnings: 12,
};

/** Kinds evicted first when the byte budget is exceeded, cheapest loss first. */
const EVICTION_ORDER: NodeKind[] = ["toolOutput", "file", "tool", "reasoning", "plan"];

export interface SessionDescriptor {
  id: string;
  agent: AgentKind;
  cwd: string;
  label: string;
}

/**
 * Mutable, id-indexed session state.
 *
 * The previous implementation rebuilt every array on every streamed token and
 * replayed the entire persisted history through that reducer twice a second,
 * which is quadratic in thread length — the actual source of the heap blowups.
 * This model mutates in place and publishes a revision counter, so a token
 * costs one map lookup and one counter bump regardless of thread size.
 */
export class SessionModel {
  readonly id: string;
  readonly agent: AgentKind;
  readonly limits: SessionLimits;

  cwd: string;
  label: string;

  readonly nodes = new Map<string, TranscriptNode>();
  readonly turns = new Map<string, Turn>();
  turnOrder: string[] = [];

  /** Provider ids that resolved onto an existing node during reconciliation. */
  readonly aliases = new Map<string, string>();

  threadId: string | null = null;
  model = "starting";
  reasoningEffort: string | null = null;
  reasoningEffortOptions: EffortOption[] = [];
  permissionMode: string | null = null;
  approvalPolicy = "loading";
  sandbox = "loading";
  transport: string | null = null;
  activeTurnId: string | null = null;
  turnStatus: "connecting" | "idle" | "running" | "failed" = "connecting";
  plan: PlanStep[] = [];
  planExplanation = "";
  pendingRequests: PendingRequest[] = [];
  diff: DiffSummary = { raw: "", files: [], additions: 0, deletions: 0 };
  tokenUsage: TokenUsage | null = null;
  rateLimits: RateLimits | null = null;
  totalCostUsd: number | null = null;
  warnings: string[] = [];
  /** Changes whenever a different thread or cwd owns workspace state. */
  workspaceEpoch = 0;
  workspaceBranch = "";
  workspaceFiles: WorkspaceFile[] = [];
  lastSyncedAt: number | null = null;
  lastActivityAt = Date.now();
  /** Set when a turn completes while this session is not the visible one. */
  unread = false;

  /** View state kept per session so switching sessions restores the view. */
  folds = new Set<string>();
  scrollOffset = 0;
  selectedNodeId: string | null = null;

  /** Bumped on any change a renderer must observe. */
  rev = 0;
  /** Bumped only on transcript structure/content change. */
  transcriptRev = 0;
  /** Bumped when fold state changes. */
  foldRev = 0;

  #seq = 0;
  #retainedChars = 0;
  #pendingTurnId: string | null = null;

  constructor(descriptor: SessionDescriptor, limits: SessionLimits = DEFAULT_SESSION_LIMITS) {
    this.id = descriptor.id;
    this.agent = descriptor.agent;
    this.cwd = descriptor.cwd;
    this.label = descriptor.label;
    this.limits = limits;
  }

  get retainedChars(): number {
    return this.#retainedChars;
  }

  get isBusy(): boolean {
    return this.turnStatus === "running";
  }

  // ---------------------------------------------------------------- events

  apply(event: ProviderEvent): void {
    switch (event.type) {
      case "session.ready": {
        const resumed = event.resumed === true;
        this.#adoptLocation(event.threadId, event.cwd);
        this.model = event.model;
        this.approvalPolicy = event.approvalPolicy;
        this.sandbox = event.sandbox;
        this.reasoningEffort = event.reasoningEffort;
        this.transport = event.transport ?? this.transport;
        this.turnStatus = "idle";
        this.activeTurnId = null;
        if (resumed) {
          this.pendingRequests = [];
          this.#clearTranscript();
        }
        break;
      }
      case "session.location.updated":
        this.#adoptLocation(event.threadId, event.cwd);
        break;
      case "turn.started": {
        this.#startTurn(event.turnId, event.title);
        this.turnStatus = "running";
        break;
      }
      case "turn.completed": {
        const turn = this.turns.get(event.turnId);
        if (turn) turn.status = event.status;
        if (!this.activeTurnId || this.activeTurnId === event.turnId) {
          this.activeTurnId = null;
          this.turnStatus = event.status === "failed" ? "failed" : "idle";
        }
        if (event.error) this.#warn(event.error);
        this.#bumpTranscript();
        break;
      }
      case "node":
        this.upsert(event.input);
        break;
      case "history":
        this.#applyHistory(event.turns, event.activeTurnId ?? null, event.replace === true);
        break;
      case "plan.updated": {
        this.plan = event.steps;
        this.planExplanation = event.explanation ?? this.planExplanation;
        const turnId = event.turnId ?? this.activeTurnId ?? undefined;
        this.upsert({
          id: `plan:${turnId ?? "session"}`,
          kind: "plan",
          ...(turnId === undefined ? {} : { turnId }),
          label: planLabel(event.steps),
          body: planBody(event.steps, event.explanation ?? ""),
          status: event.steps.every((step) => step.status === "completed") ? "complete" : "running",
        });
        break;
      }
      case "diff.updated":
        this.diff = summarizeDiff(event.diff);
        break;
      case "request.received":
        this.pendingRequests = [
          ...this.pendingRequests.filter((request) => request.id !== event.request.id),
          event.request,
        ];
        break;
      case "request.resolved":
        this.pendingRequests = this.pendingRequests.filter(
          (request) => request.id !== event.requestId,
        );
        break;
      case "token.updated":
        this.tokenUsage = event.usage;
        break;
      case "rateLimits.updated":
        this.rateLimits = event.rateLimits;
        break;
      case "effort.options":
        this.reasoningEffortOptions = event.options;
        break;
      case "settings.updated":
        this.model = event.model;
        this.reasoningEffort = event.reasoningEffort;
        break;
      case "cost.updated":
        this.totalCostUsd = event.totalUsd;
        break;
      case "permissionMode.updated":
        this.permissionMode = event.mode;
        break;
      case "synced":
        this.lastSyncedAt = event.at;
        break;
      case "warning":
      case "error":
      case "transport.closed":
        this.#warn(event.message);
        break;
    }
    this.lastActivityAt = Date.now();
    this.rev += 1;
  }

  /** Optimistic local echo of a prompt before the agent acknowledges it. */
  addLocalPrompt(text: string): string {
    const turnId = this.activeTurnId ?? this.#ensurePendingTurn();
    const id = `local-user:${this.#seq}`;
    this.upsert({ id, kind: "userMessage", turnId, label: "YOU", body: text, status: "complete" });
    return id;
  }

  applyWorkspace(branch: string, files: WorkspaceFile[]): void {
    this.workspaceBranch = branch;
    this.workspaceFiles = files;
    this.rev += 1;
  }

  // ----------------------------------------------------------------- nodes

  upsert(input: NodeInput): TranscriptNode {
    const id = this.aliases.get(input.id) ?? input.id;
    const existing = this.nodes.get(id);
    if (existing) {
      this.#update(existing, input);
      return existing;
    }
    const turnId = this.#resolveTurnId(input.turnId ?? this.activeTurnId ?? undefined);
    const node = createNode(id, input.kind, turnId, null, this.#seq++);
    this.nodes.set(id, node);
    this.#attach(node, input);
    this.#update(node, input);
    this.#enforceNodeCap();
    return node;
  }

  node(id: string): TranscriptNode | undefined {
    return this.nodes.get(this.aliases.get(id) ?? id);
  }

  children(node: TranscriptNode): TranscriptNode[] {
    return node.childIds.flatMap((id) => {
      const child = this.nodes.get(id);
      return child ? [child] : [];
    });
  }

  roots(turn: Turn): TranscriptNode[] {
    return turn.rootIds.flatMap((id) => {
      const node = this.nodes.get(id);
      return node ? [node] : [];
    });
  }

  orderedTurns(): Turn[] {
    return this.turnOrder.flatMap((id) => {
      const turn = this.turns.get(id);
      return turn && turn.rootIds.length ? [turn] : [];
    });
  }

  // ----------------------------------------------------------------- folds

  toggleFold(nodeId: string): void {
    if (this.folds.has(nodeId)) this.folds.delete(nodeId);
    else this.folds.add(nodeId);
    this.foldRev += 1;
    this.rev += 1;
  }

  setFoldAll(collapsed: boolean): void {
    this.folds = new Set<string>();
    for (const node of this.nodes.values()) {
      if (node.collapsedByDefault !== collapsed) this.folds.add(node.id);
    }
    this.foldRev += 1;
    this.rev += 1;
  }

  isCollapsed(node: TranscriptNode): boolean {
    return node.collapsedByDefault !== this.folds.has(node.id);
  }

  // --------------------------------------------------------------- private

  #adoptLocation(threadId: string, cwd: string): void {
    if (this.threadId !== threadId || this.cwd !== cwd) {
      this.workspaceEpoch += 1;
      this.workspaceBranch = "";
      this.workspaceFiles = [];
    }
    this.threadId = threadId;
    this.cwd = cwd;
  }

  #warn(message: string): void {
    const trimmed = message.trim();
    if (!trimmed) return;
    if (this.warnings.at(-1) === trimmed) return;
    this.warnings = [...this.warnings, trimmed].slice(-this.limits.maxWarnings);
  }

  #bumpTranscript(): void {
    this.transcriptRev += 1;
  }

  #clearTranscript(): void {
    this.nodes.clear();
    this.turns.clear();
    this.aliases.clear();
    this.turnOrder = [];
    this.folds.clear();
    this.selectedNodeId = null;
    this.scrollOffset = 0;
    this.#retainedChars = 0;
    this.#pendingTurnId = null;
    this.#bumpTranscript();
    this.foldRev += 1;
  }

  #ensurePendingTurn(): string {
    if (this.#pendingTurnId && this.turns.has(this.#pendingTurnId)) return this.#pendingTurnId;
    const id = `pending:${this.#seq}`;
    this.#pendingTurnId = id;
    this.#createTurn(id);
    return id;
  }

  #createTurn(id: string, title = ""): Turn {
    const turn: Turn = {
      id,
      index: this.turnOrder.length + 1,
      status: "running",
      rootIds: [],
      title,
      startedAt: Date.now(),
      seq: this.#seq++,
    };
    this.turns.set(id, turn);
    this.turnOrder.push(id);
    this.#bumpTranscript();
    return turn;
  }

  /**
   * A prompt is echoed before the agent names its turn. When the real id
   * arrives the pending turn is renamed rather than duplicated, so the user's
   * own message stays at the top of the turn it started.
   */
  #startTurn(turnId: string, title?: string): void {
    this.activeTurnId = turnId;
    const existing = this.turns.get(turnId);
    if (existing) {
      existing.status = "running";
      if (title) existing.title = title;
      this.#bumpTranscript();
      return;
    }
    const pendingId = this.#pendingTurnId;
    const pending = pendingId ? this.turns.get(pendingId) : undefined;
    if (pending && pendingId) {
      this.turns.delete(pendingId);
      this.turns.set(turnId, { ...pending, id: turnId, status: "running", ...(title ? { title } : {}) });
      this.turnOrder = this.turnOrder.map((id) => (id === pendingId ? turnId : id));
      for (const node of this.nodes.values()) {
        if (node.turnId === pendingId) node.turnId = turnId;
      }
      this.#pendingTurnId = null;
      this.#bumpTranscript();
      return;
    }
    this.#createTurn(turnId, title ?? "");
  }

  #resolveTurnId(turnId: string | undefined): string {
    if (turnId && this.turns.has(turnId)) return turnId;
    if (turnId) {
      this.#createTurn(turnId);
      return turnId;
    }
    if (this.activeTurnId && this.turns.has(this.activeTurnId)) return this.activeTurnId;
    return this.#ensurePendingTurn();
  }

  /**
   * Where a new node hangs. Explicit parents win — providers know that a tool
   * result belongs to its call and that a subagent's work belongs to the task
   * that spawned it. Otherwise a tool attaches to the thought or message that
   * preceded it in the same turn, which is what makes the transcript read as
   * "the model decided X, then did A, B, C" instead of a flat event log.
   */
  #attach(node: TranscriptNode, input: NodeInput): void {
    const turn = this.turns.get(node.turnId);
    if (!turn) return;
    const explicit = input.parentId ? this.node(input.parentId) : undefined;
    const parent = explicit ?? this.#inferParent(node, turn);
    if (parent && parent.id !== node.id && parent.turnId === node.turnId) {
      node.parentId = parent.id;
      parent.childIds.push(node.id);
    } else {
      node.parentId = null;
      turn.rootIds.push(node.id);
    }
    this.#bumpTranscript();
  }

  #inferParent(node: TranscriptNode, turn: Turn): TranscriptNode | undefined {
    if (node.kind !== "tool") return undefined;
    for (let index = turn.rootIds.length - 1; index >= 0; index -= 1) {
      const candidate = this.nodes.get(turn.rootIds[index] as string);
      if (!candidate) continue;
      if (candidate.kind === "reasoning" || candidate.kind === "assistantMessage") return candidate;
      if (candidate.kind === "userMessage") return undefined;
    }
    return undefined;
  }

  #update(node: TranscriptNode, input: NodeInput, converge = false): void {
    let changed = false;
    if (input.label !== undefined && input.label !== node.label) {
      node.label = input.label;
      changed = true;
    }
    if (input.detail !== undefined && input.detail !== node.detail) {
      node.detail = input.detail;
      changed = true;
    }
    if (input.toolKind !== undefined && input.toolKind !== node.toolKind) {
      node.toolKind = input.toolKind;
      changed = true;
    }
    if (input.status !== undefined && input.status !== node.status) {
      node.status = input.status;
      changed = true;
    }
    if (input.exitCode !== undefined && input.exitCode !== node.exitCode) {
      node.exitCode = input.exitCode;
      changed = true;
    }
    if (input.durationMs !== undefined && input.durationMs !== node.durationMs) {
      node.durationMs = input.durationMs;
      changed = true;
    }
    if (input.collapsedByDefault !== undefined) node.collapsedByDefault = input.collapsedByDefault;
    if (input.body !== undefined) {
      changed = this.#writeBody(node, input.body, false, converge) || changed;
    }
    if (input.appendBody) changed = this.#writeBody(node, input.appendBody, true, false) || changed;
    if (changed) {
      node.rev += 1;
      this.#bumpTranscript();
    }
  }

  /**
   * A persisted read repeats the whole body of an item the live stream already
   * streamed. Rewriting it would be wasted work and would fight truncation, so
   * a replacement that is not longer than what is already retained is ignored.
   */
  #writeBody(node: TranscriptNode, value: string, append: boolean, converge: boolean): boolean {
    const before = node.body.retainedLength;
    let changed: boolean;
    if (append) {
      changed = node.body.append(value);
    } else if (converge && node.body.sourceLength > 0 && value.length <= node.body.sourceLength) {
      changed = false;
    } else {
      changed = node.body.replace(value);
    }
    this.#retainedChars += node.body.retainedLength - before;
    if (this.#retainedChars > this.limits.retainedChars) this.#evict(node.id);
    return changed;
  }

  /**
   * Reclaim body text from the oldest, least valuable nodes until the session
   * is back inside its budget. Nodes stay in the tree with their headers and
   * an explicit "elided" marker; nothing disappears silently.
   *
   * Insertion order means the newest work is reached last, so a turn that is
   * still streaming keeps what it just produced — but it is not exempt: one
   * turn that dumps a gigabyte of build output must not be able to outgrow the
   * budget just because it is the current one.
   */
  #evict(protectedId?: string): void {
    const target = Math.floor(this.limits.retainedChars * 0.8);
    for (const kind of EVICTION_ORDER) {
      for (const node of this.nodes.values()) {
        if (this.#retainedChars <= target) return;
        if (node.kind !== kind || node.id === protectedId) continue;
        const reclaimed = node.body.evict();
        if (!reclaimed) continue;
        this.#retainedChars -= reclaimed;
        node.rev += 1;
        this.#bumpTranscript();
      }
    }
  }

  /** Drop whole oldest turns when the node count itself becomes the problem. */
  #enforceNodeCap(): void {
    while (this.nodes.size > this.limits.maxNodes && this.turnOrder.length > 1) {
      const oldest = this.turnOrder[0] as string;
      if (oldest === this.activeTurnId) return;
      this.turnOrder.shift();
      const turn = this.turns.get(oldest);
      this.turns.delete(oldest);
      if (!turn) continue;
      for (const [id, node] of this.nodes) {
        if (node.turnId !== oldest) continue;
        this.#retainedChars -= node.body.retainedLength;
        this.nodes.delete(id);
        this.folds.delete(id);
      }
      for (const [alias, target] of this.aliases) {
        if (!this.nodes.has(target)) this.aliases.delete(alias);
      }
      this.#bumpTranscript();
    }
  }

  #applyHistory(turns: HistoryTurn[], activeTurnId: string | null, replace: boolean): void {
    if (replace) this.#clearTranscript();
    for (const turn of turns) this.#reconcileTurn(turn);
    if (turns.length) {
      const order = turns.map((turn) => turn.id);
      const known = new Set(order);
      this.turnOrder = [...order, ...this.turnOrder.filter((id) => !known.has(id))];
      this.turnOrder.forEach((id, index) => {
        const turn = this.turns.get(id);
        if (turn) turn.index = index + 1;
      });
    }
    this.activeTurnId = activeTurnId;
    this.turnStatus = activeTurnId ? "running" : this.turnStatus === "failed" ? "failed" : "idle";
    this.#bumpTranscript();
  }

  /**
   * Align a persisted turn with what the live stream already built.
   *
   * Codex hands out turn-local item ids while streaming and different persisted
   * ids when the same turn is read back, so matching by id duplicates every
   * item. Within one turn the two representations agree on order, so they are
   * paired positionally per kind: an authoritative item updates the live node
   * it corresponds to, and its id is remembered as an alias.
   */
  #reconcileTurn(history: HistoryTurn): void {
    const turnId = this.#resolveTurnId(history.id);
    const turn = this.turns.get(turnId);
    if (!turn) return;
    turn.status = history.status;
    if (history.title) turn.title = history.title;

    const existing = this.#turnNodesInOrder(turnId);
    const used = new Set<string>();
    for (const input of history.inputs) {
      const direct = this.node(input.id);
      if (direct && direct.turnId === turnId) {
        used.add(direct.id);
        this.#update(direct, input, true);
        continue;
      }
      const expectedParent = input.parentId ? (this.node(input.parentId)?.id ?? null) : undefined;
      const match = existing.find(
        (candidate) =>
          !used.has(candidate.id) &&
          candidate.kind === input.kind &&
          (expectedParent === undefined || candidate.parentId === expectedParent),
      );
      if (match) {
        used.add(match.id);
        this.aliases.set(input.id, match.id);
        this.#update(match, input, true);
        continue;
      }
      this.upsert({ ...input, turnId });
    }
  }

  #turnNodesInOrder(turnId: string): TranscriptNode[] {
    const nodes: TranscriptNode[] = [];
    for (const node of this.nodes.values()) {
      if (node.turnId === turnId) nodes.push(node);
    }
    return nodes.sort((left, right) => left.seq - right.seq);
  }
}

export const summarizeDiff = (diff: string): DiffSummary => {
  const files = new Set<string>();
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) files.add(line.slice(6));
    else if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { raw: diff, files: [...files], additions, deletions };
};

const planLabel = (steps: PlanStep[]): string =>
  `PLAN ${steps.filter((step) => step.status === "completed").length}/${steps.length}`;

const planBody = (steps: PlanStep[], explanation: string): string =>
  [
    ...(explanation ? [explanation, ""] : []),
    ...steps.map(
      (step) =>
        `${step.status === "completed" ? "✓" : step.status === "inProgress" ? "●" : "○"} ${step.step}`,
    ),
  ].join("\n");

export type { NodeStatus, TranscriptNode, Turn, WorkspaceFile };
