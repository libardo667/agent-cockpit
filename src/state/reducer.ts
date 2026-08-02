import type {
  PendingRequest,
  PlanStep,
  ProviderEvent,
  RawItem,
  RequestId,
  TokenUsage,
} from "../protocol/types.js";

export interface Activity {
  id: string;
  kind: "command" | "file" | "tool" | "search" | "agent" | "reasoning" | "other";
  label: string;
  detail: string;
  output: string;
  status: string;
  exitCode: number | null;
  durationMs: number | null;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  phase?: string;
}

export interface DiffSummary {
  raw: string;
  files: string[];
  additions: number;
  deletions: number;
}

export interface WorkspaceFile {
  path: string;
  status: string;
}

export interface CockpitState {
  cwd: string;
  threadId: string | null;
  model: string;
  approvalPolicy: string;
  sandbox: string;
  transport: "shared" | "private" | null;
  activeTurnId: string | null;
  turnStatus: string;
  plan: PlanStep[];
  planExplanation: string;
  activities: Activity[];
  messages: ChatMessage[];
  reasoning: string;
  pendingRequests: PendingRequest[];
  diff: DiffSummary;
  tokenUsage: TokenUsage | null;
  warnings: string[];
  workspaceBranch: string;
  workspaceFiles: WorkspaceFile[];
}

export const createInitialState = (cwd: string): CockpitState => ({
  cwd,
  threadId: null,
  model: "starting",
  approvalPolicy: "loading",
  sandbox: "loading",
  transport: null,
  activeTurnId: null,
  turnStatus: "connecting",
  plan: [],
  planExplanation: "",
  activities: [],
  messages: [],
  reasoning: "",
  pendingRequests: [],
  diff: { raw: "", files: [], additions: 0, deletions: 0 },
  tokenUsage: null,
  warnings: [],
  workspaceBranch: "",
  workspaceFiles: [],
});

export const reduceEvent = (state: CockpitState, event: ProviderEvent): CockpitState => {
  switch (event.type) {
    case "session.ready":
      return {
        ...createInitialState(event.cwd),
        threadId: event.threadId,
        model: event.model,
        approvalPolicy: event.approvalPolicy,
        sandbox: event.sandbox,
        transport: event.transport ?? state.transport,
        turnStatus: "idle",
      };
    case "history.loaded":
      return loadHistory(state, event.items);
    case "turn.started":
      return { ...state, activeTurnId: event.turnId, turnStatus: "inProgress", reasoning: "" };
    case "turn.completed":
      return {
        ...state,
        activeTurnId: null,
        turnStatus: event.status,
        warnings: event.error ? [...state.warnings, event.error] : state.warnings,
      };
    case "plan.updated":
      return {
        ...state,
        plan: event.steps,
        planExplanation: event.explanation ?? state.planExplanation,
      };
    case "diff.updated":
      return { ...state, diff: summarizeDiff(event.diff) };
    case "item.started":
    case "item.completed":
      return applyItem(state, event.item, event.type === "item.completed");
    case "item.output":
      return {
        ...state,
        activities: state.activities.map((activity) =>
          activity.id === event.itemId
            ? { ...activity, output: `${activity.output}${event.delta}` }
            : activity,
        ),
      };
    case "message.delta":
      return {
        ...state,
        messages: upsertMessage(state.messages, event.itemId, "assistant", event.delta, event.phase),
      };
    case "reasoning.delta":
      return { ...state, reasoning: `${state.reasoning}${event.delta}` };
    case "request.received":
      return {
        ...state,
        pendingRequests: [
          ...state.pendingRequests.filter((request) => request.id !== event.request.id),
          event.request,
        ],
      };
    case "request.resolved":
      return {
        ...state,
        pendingRequests: state.pendingRequests.filter((request) => request.id !== event.requestId),
      };
    case "token.updated":
      return { ...state, tokenUsage: event.usage };
    case "warning":
    case "error":
    case "transport.closed":
      return { ...state, warnings: [...state.warnings, event.message].slice(-8) };
  }
};

export const addUserMessage = (state: CockpitState, text: string): CockpitState => ({
  ...state,
  messages: [
    ...state.messages,
    { id: `user-${Date.now()}-${state.messages.length}`, role: "user", text },
  ],
});

export const resolvePendingRequest = (state: CockpitState, id: RequestId): CockpitState => ({
  ...state,
  pendingRequests: state.pendingRequests.filter((request) => request.id !== id),
});

export const applyWorkspaceSnapshot = (
  state: CockpitState,
  branch: string,
  files: WorkspaceFile[],
): CockpitState => ({ ...state, workspaceBranch: branch, workspaceFiles: files });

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

const applyItem = (state: CockpitState, item: RawItem, completed: boolean): CockpitState => {
  if (item.type === "agentMessage") {
    const text = item.text ?? "";
    const existing = state.messages.find((message) => message.id === item.id);
    const messages = existing
      ? state.messages.map((message) =>
          message.id === item.id
            ? item.phase === undefined
              ? { ...message, text }
              : { ...message, text, phase: item.phase }
            : message,
        )
      : [...state.messages, message(item.id, "assistant", text, item.phase)];
    return { ...state, messages };
  }
  if (item.type === "userMessage") return state;

  const next = activityFromItem(item, completed);
  const prior = state.activities.find((activity) => activity.id === item.id);
  const merged = prior
    ? {
        ...prior,
        ...next,
        output: item.aggregatedOutput ?? prior.output,
      }
    : next;
  const activities = prior
    ? state.activities.map((activity) => (activity.id === item.id ? merged : activity))
    : [...state.activities, merged];
  return { ...state, activities: activities.slice(-100) };
};

const loadHistory = (state: CockpitState, items: RawItem[]): CockpitState => {
  let next: CockpitState = { ...state, messages: [], activities: [], reasoning: "" };
  for (const item of items) {
    if (item.type === "userMessage") {
      const text = userInputText(item.content);
      if (text) next = { ...next, messages: [...next.messages, message(item.id, "user", text)] };
      continue;
    }
    next = applyItem(next, item, true);
  }
  return next;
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

const activityFromItem = (item: RawItem, completed: boolean): Activity => {
  const status = item.status ?? (completed ? "completed" : "inProgress");
  if (item.type === "commandExecution") {
    return baseActivity(item, "command", item.command ?? "command", item.cwd ?? "", status);
  }
  if (item.type === "fileChange") {
    const paths = item.changes?.map((change) => change.path) ?? [];
    return baseActivity(
      item,
      "file",
      `edit ${paths.length} file${paths.length === 1 ? "" : "s"}`,
      paths.join("\n"),
      status,
    );
  }
  if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
    return baseActivity(
      item,
      "tool",
      [item.server, item.tool].filter(Boolean).join(" · ") || "tool call",
      "",
      status,
    );
  }
  if (item.type === "collabToolCall") {
    return baseActivity(item, "agent", item.tool ?? "agent activity", item.newThreadId ?? "", status);
  }
  if (item.type === "webSearch") {
    return baseActivity(item, "search", "web search", item.query ?? "", status);
  }
  if (item.type === "reasoning") {
    return baseActivity(item, "reasoning", "reasoning summary", item.summary?.join("") ?? "", status);
  }
  return baseActivity(item, "other", item.type, "", status);
};

const baseActivity = (
  item: RawItem,
  kind: Activity["kind"],
  label: string,
  detail: string,
  status: string,
): Activity => ({
  id: item.id,
  kind,
  label,
  detail,
  output: item.aggregatedOutput ?? "",
  status,
  exitCode: item.exitCode ?? null,
  durationMs: item.durationMs ?? null,
});

const upsertMessage = (
  messages: ChatMessage[],
  id: string,
  role: ChatMessage["role"],
  delta: string,
  phase?: string,
): ChatMessage[] => {
  const existing = messages.find((entry) => entry.id === id);
  if (!existing) return [...messages, message(id, role, delta, phase)];
  return messages.map((entry) =>
    entry.id === id
      ? phase === undefined
        ? { ...entry, text: `${entry.text}${delta}` }
        : { ...entry, text: `${entry.text}${delta}`, phase }
      : entry,
  );
};

const message = (
  id: string,
  role: ChatMessage["role"],
  text: string,
  phase?: string,
): ChatMessage => (phase === undefined ? { id, role, text } : { id, role, text, phase });
