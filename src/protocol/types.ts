import type { EventEmitter } from "node:events";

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

export type PlanStatus = "pending" | "inProgress" | "completed";

export interface PlanStep {
  step: string;
  status: PlanStatus;
}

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
  senderThreadId?: string;
  receiverThreadId?: string;
  newThreadId?: string;
  [key: string]: unknown;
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

export interface TokenUsage {
  used: number;
  contextWindow: number | null;
}

export interface RateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface RateLimits {
  limitId: string | null;
  limitName: string | null;
  primary: RateLimitWindow | null;
  secondary: RateLimitWindow | null;
  planType: string | null;
}

export interface ReasoningEffortOption {
  value: string;
  description: string;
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
      transport?: "shared" | "private";
    }
  | { type: "history.loaded"; items: RawItem[] }
  | {
      type: "history.synced";
      items: RawItem[];
      activeTurnId: string | null;
      status: string;
      syncedAt: number;
    }
  | { type: "turn.started"; turnId: string }
  | { type: "turn.completed"; turnId: string; status: string; error?: string }
  | { type: "plan.updated"; steps: PlanStep[]; explanation?: string; turnId?: string }
  | { type: "diff.updated"; diff: string }
  | { type: "item.started"; item: RawItem; turnId?: string }
  | { type: "item.completed"; item: RawItem; turnId?: string }
  | { type: "item.output"; itemId: string; delta: string; turnId?: string }
  | { type: "plan.delta"; itemId: string; delta: string; turnId?: string }
  | { type: "message.delta"; itemId: string; delta: string; phase?: string; turnId?: string }
  | { type: "reasoning.delta"; itemId: string; delta: string; turnId?: string }
  | { type: "reasoning.part"; itemId: string; turnId?: string }
  | { type: "request.received"; request: PendingRequest }
  | { type: "request.resolved"; requestId: RequestId }
  | { type: "token.updated"; usage: TokenUsage }
  | { type: "rateLimits.updated"; rateLimits: RateLimits }
  | { type: "effort.options"; options: ReasoningEffortOption[] }
  | { type: "settings.updated"; model: string; reasoningEffort: string | null }
  | { type: "warning"; message: string }
  | { type: "error"; message: string }
  | { type: "transport.closed"; message: string };

export interface AgentProvider extends EventEmitter {
  start(): Promise<void>;
  send(text: string): Promise<void>;
  interrupt(): Promise<void>;
  listThreads(): Promise<AgentThreadSummary[]>;
  resumeThread(threadId: string): Promise<void>;
  syncThread(): Promise<void>;
  refreshStatus(): Promise<void>;
  setReasoningEffort(effort: string): void;
  resolveRequest(id: RequestId, decision: unknown): void;
  close(): void;
}
