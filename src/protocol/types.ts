import type { EventEmitter } from "node:events";

import type {
  AgentKind,
  EffortOption,
  NodeKind,
  NodeStatus,
  PlanStep,
  RateLimits,
  TokenUsage,
  ToolKind,
} from "../state/model.js";

export type RequestId = number | string;

export interface RpcRequest {
  id: RequestId;
  method: string;
  params: Record<string, unknown>;
}

export interface RpcNotification {
  method: string;
  params: Record<string, unknown>;
}

export interface RpcTransport extends Pick<EventEmitter, "on"> {
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): void;
  respond(id: RequestId, result: unknown): void;
  respondError(id: RequestId, code: number, message: string): void;
  close(error?: Error): void;
}

/**
 * A create-or-update for one transcript node. Providers translate their native
 * protocol into these; the tree shape, ordering, and memory bounds are decided
 * once in the session model rather than per provider.
 *
 * `parentId` is the provider's chance to express real nesting it already knows
 * about — a tool result under its call, a subagent's work under the Task that
 * spawned it. When it is omitted the model infers a parent from the turn's
 * current context.
 */
export interface NodeInput {
  id: string;
  kind: NodeKind;
  turnId?: string | null;
  parentId?: string | null;
  label?: string;
  detail?: string;
  /** Authoritative full body; replaces whatever was there. */
  body?: string;
  /** Streamed fragment appended to the body. */
  appendBody?: string;
  status?: NodeStatus;
  toolKind?: ToolKind;
  exitCode?: number | null;
  durationMs?: number | null;
  collapsedByDefault?: boolean;
}

export interface HistoryTurn {
  id: string;
  status: NodeStatus;
  title?: string;
  inputs: NodeInput[];
}

export type PendingRequestKind =
  | "commandApproval"
  | "fileApproval"
  | "permissionApproval"
  | "userInput";

export interface PendingRequest {
  id: RequestId;
  kind: PendingRequestKind;
  title: string;
  detail: string;
  raw: Record<string, unknown>;
}

export interface AgentThreadSummary {
  id: string;
  name: string | null;
  preview: string;
  cwd: string;
  updatedAt: number;
  status: string;
  isPinned: boolean;
}

export type ProviderEvent =
  | {
      type: "session.ready";
      threadId: string;
      model: string;
      cwd: string;
      approvalPolicy: string;
      sandbox: string;
      reasoningEffort: string | null;
      transport?: string;
      resumed?: boolean;
    }
  | { type: "session.location.updated"; threadId: string; cwd: string }
  | { type: "turn.started"; turnId: string; title?: string }
  | { type: "turn.completed"; turnId: string; status: NodeStatus; error?: string }
  | { type: "node"; input: NodeInput }
  /**
   * Authoritative turn contents. `replace` discards the existing transcript
   * first (thread resume); otherwise each turn is reconciled in place, which
   * is how a persisted read converges with what the live stream already built.
   */
  | {
      type: "history";
      turns: HistoryTurn[];
      activeTurnId?: string | null;
      replace?: boolean;
    }
  | { type: "plan.updated"; steps: PlanStep[]; explanation?: string; turnId?: string }
  | { type: "diff.updated"; diff: string }
  | { type: "request.received"; request: PendingRequest }
  | { type: "request.resolved"; requestId: RequestId }
  | { type: "token.updated"; usage: TokenUsage }
  | { type: "rateLimits.updated"; rateLimits: RateLimits }
  | { type: "effort.options"; options: EffortOption[] }
  | { type: "settings.updated"; model: string; reasoningEffort: string | null }
  | { type: "cost.updated"; totalUsd: number }
  | { type: "permissionMode.updated"; mode: string }
  | { type: "synced"; at: number }
  | { type: "warning"; message: string }
  | { type: "error"; message: string }
  | { type: "transport.closed"; message: string };

export interface ProviderCapabilities {
  kind: AgentKind;
  /** Reasoning-effort levels can be chosen at runtime. */
  reasoningEffort: boolean;
  /** Past threads can be listed and resumed. */
  threads: boolean;
  /** Permission modes this agent accepts, empty when it has none. */
  permissionModes: string[];
  /** Turn interruption is supported. */
  interrupt: boolean;
}

export interface AgentProvider extends EventEmitter {
  readonly kind: AgentKind;
  readonly capabilities: ProviderCapabilities;
  start(): Promise<void>;
  send(text: string): Promise<void>;
  interrupt(): Promise<void>;
  listThreads(): Promise<AgentThreadSummary[]>;
  resumeThread(threadId: string): Promise<void>;
  syncThread(): Promise<void>;
  refreshStatus(): Promise<void>;
  setReasoningEffort(effort: string): void;
  setPermissionMode(mode: string): Promise<void>;
  resolveRequest(id: RequestId, decision: unknown): void;
  close(): void;
}
