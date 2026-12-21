import { TextBuffer, type TextBufferLimits } from "./text-buffer.js";

export type AgentKind = "codex" | "claude";

export type NodeKind =
  | "userMessage"
  | "assistantMessage"
  | "reasoning"
  | "plan"
  | "tool"
  | "toolOutput"
  | "file"
  | "note";

export type ToolKind =
  | "command"
  | "edit"
  | "read"
  | "search"
  | "web"
  | "subagent"
  | "mcp"
  | "todo"
  | "other";

export type NodeStatus = "pending" | "running" | "complete" | "failed" | "declined";

export type Tone = "user" | "assistant" | "plan" | "reasoning" | "activity" | "error" | "muted";

/**
 * One node of the transcript tree. Bodies are bounded; `rev` is bumped on
 * every content change so the renderer can cache wrapped heights per node
 * instead of re-wrapping the whole thread on every streamed token.
 */
export interface TranscriptNode {
  id: string;
  kind: NodeKind;
  toolKind: ToolKind | null;
  turnId: string;
  parentId: string | null;
  childIds: string[];
  label: string;
  detail: string;
  body: TextBuffer;
  status: NodeStatus;
  exitCode: number | null;
  durationMs: number | null;
  /** Bumped whenever label/detail/body/status change. */
  rev: number;
  /** Monotonic insertion order, used for stable sorting after a resync. */
  seq: number;
  collapsedByDefault: boolean;
}

export interface Turn {
  id: string;
  index: number;
  status: NodeStatus;
  rootIds: string[];
  title: string;
  startedAt: number;
  seq: number;
}

export interface PlanStep {
  step: string;
  status: "pending" | "inProgress" | "completed";
}

export interface WorkspaceFile {
  path: string;
  status: string;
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
  limitName: string | null;
  primary: RateLimitWindow | null;
  secondary: RateLimitWindow | null;
  planType: string | null;
  /** Textual status for agents that report a state rather than a percentage. */
  status: string | null;
  /** Seconds since the epoch, when the agent reports a single reset time. */
  resetsAt: number | null;
}

export interface EffortOption {
  value: string;
  description: string;
}

export const BODY_LIMITS: Record<NodeKind, TextBufferLimits> = {
  userMessage: { head: 64_000, tail: 16_000 },
  assistantMessage: { head: 96_000, tail: 32_000 },
  reasoning: { head: 48_000, tail: 16_000 },
  plan: { head: 16_000, tail: 4_000 },
  tool: { head: 8_000, tail: 4_000 },
  toolOutput: { head: 24_000, tail: 24_000 },
  file: { head: 4_000, tail: 1_000 },
  note: { head: 4_000, tail: 1_000 },
};

export const createNode = (
  id: string,
  kind: NodeKind,
  turnId: string,
  parentId: string | null,
  seq: number,
): TranscriptNode => ({
  id,
  kind,
  toolKind: null,
  turnId,
  parentId,
  childIds: [],
  label: "",
  detail: "",
  body: new TextBuffer(BODY_LIMITS[kind]),
  status: "running",
  exitCode: null,
  durationMs: null,
  rev: 0,
  seq,
  collapsedByDefault: kind === "toolOutput",
});

export const nodeTone = (node: TranscriptNode): Tone => {
  if (node.status === "failed") return "error";
  switch (node.kind) {
    case "userMessage":
      return "user";
    case "assistantMessage":
      return "assistant";
    case "reasoning":
      return "reasoning";
    case "plan":
      return "plan";
    case "note":
      return "muted";
    default:
      return "activity";
  }
};

export const statusGlyph = (status: NodeStatus): string => {
  switch (status) {
    case "complete":
      return "✓";
    case "failed":
      return "✗";
    case "declined":
      return "⊘";
    case "pending":
      return "○";
    default:
      return "●";
  }
};
