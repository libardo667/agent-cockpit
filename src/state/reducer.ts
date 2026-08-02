import type {
  PendingRequest,
  PlanStep,
  ProviderEvent,
  RawItem,
  RequestId,
  RateLimits,
  ReasoningEffortOption,
  TokenUsage,
} from "../protocol/types.js";

export interface Activity {
  id: string;
  turnId: string | null;
  kind: "command" | "file" | "tool" | "search" | "agent" | "plan" | "reasoning" | "other";
  label: string;
  detail: string;
  output: string;
  status: string;
  exitCode: number | null;
  durationMs: number | null;
}

export interface ChatMessage {
  id: string;
  turnId: string | null;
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

export interface TurnPlan {
  steps: PlanStep[];
  explanation: string;
}

export interface CockpitState {
  cwd: string;
  threadId: string | null;
  model: string;
  reasoningEffort: string | null;
  reasoningEffortOptions: ReasoningEffortOption[];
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
  turnOrder: string[];
  turnPlans: Record<string, TurnPlan>;
  pendingRequests: PendingRequest[];
  diff: DiffSummary;
  tokenUsage: TokenUsage | null;
  rateLimits: RateLimits | null;
  warnings: string[];
  workspaceBranch: string;
  workspaceFiles: WorkspaceFile[];
  lastSyncedAt: number | null;
}

export const createInitialState = (cwd: string): CockpitState => ({
  cwd,
  threadId: null,
  model: "starting",
  reasoningEffort: null,
  reasoningEffortOptions: [],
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
  turnOrder: [],
  turnPlans: {},
  pendingRequests: [],
  diff: { raw: "", files: [], additions: 0, deletions: 0 },
  tokenUsage: null,
  rateLimits: null,
  warnings: [],
  workspaceBranch: "",
  workspaceFiles: [],
  lastSyncedAt: null,
});

export const reduceEvent = (state: CockpitState, event: ProviderEvent): CockpitState => {
  switch (event.type) {
    case "session.ready":
      return {
        ...createInitialState(event.cwd),
        threadId: event.threadId,
        model: event.model,
        reasoningEffort: event.reasoningEffort,
        approvalPolicy: event.approvalPolicy,
        sandbox: event.sandbox,
        transport: event.transport ?? state.transport,
        turnStatus: "idle",
      };
    case "history.loaded":
      return loadHistory(state, event.items);
    case "history.synced":
      return syncHistory(state, event.items, event.activeTurnId, event.status, event.syncedAt);
    case "turn.started": {
      const messages = state.messages.map((entry) =>
        entry.turnId === null && entry.id.startsWith("local-user-")
          ? { ...entry, turnId: event.turnId }
          : entry,
      );
      return {
        ...state,
        messages,
        activeTurnId: event.turnId,
        turnStatus: "inProgress",
        reasoning: "",
        turnOrder: appendUnique(state.turnOrder, event.turnId),
      };
    }
    case "turn.completed":
      return {
        ...state,
        activeTurnId: null,
        turnStatus: event.status,
        warnings: event.error ? [...state.warnings, event.error] : state.warnings,
      };
    case "plan.updated": {
      const turnId = event.turnId ?? state.activeTurnId;
      return {
        ...state,
        plan: event.steps,
        planExplanation: event.explanation ?? state.planExplanation,
        ...(turnId
          ? {
              turnOrder: appendUnique(state.turnOrder, turnId),
              turnPlans: {
                ...state.turnPlans,
                [turnId]: {
                  steps: event.steps,
                  explanation: event.explanation ?? state.turnPlans[turnId]?.explanation ?? "",
                },
              },
            }
          : {}),
      };
    }
    case "diff.updated":
      return { ...state, diff: summarizeDiff(event.diff) };
    case "item.started":
    case "item.completed":
      return applyItem(
        state,
        event.turnId ? { ...event.item, turnId: event.turnId } : event.item,
        event.type === "item.completed",
      );
    case "item.output":
    case "plan.delta":
      return {
        ...state,
        activities: state.activities.map((activity) =>
          activity.id === event.itemId
            ? {
                ...activity,
                turnId: event.turnId ?? activity.turnId,
                output: `${activity.output}${event.delta}`,
              }
            : activity,
        ),
      };
    case "message.delta":
      return {
        ...state,
        messages: upsertMessage(
          state.messages,
          event.itemId,
          "assistant",
          event.delta,
          event.phase,
          event.turnId ?? state.activeTurnId,
        ),
        turnOrder: appendTurn(state.turnOrder, event.turnId ?? state.activeTurnId),
      };
    case "reasoning.delta":
      return {
        ...state,
        reasoning: `${state.reasoning}${event.delta}`,
        activities: upsertReasoningActivity(
          state.activities,
          event.itemId,
          event.delta,
          event.turnId ?? state.activeTurnId,
        ),
        turnOrder: appendTurn(state.turnOrder, event.turnId ?? state.activeTurnId),
      };
    case "reasoning.part":
      return {
        ...state,
        activities: addReasoningBoundary(
          state.activities,
          event.itemId,
          event.turnId ?? state.activeTurnId,
        ),
      };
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
    case "rateLimits.updated":
      return { ...state, rateLimits: event.rateLimits };
    case "effort.options":
      return { ...state, reasoningEffortOptions: event.options };
    case "settings.updated":
      return {
        ...state,
        model: event.model,
        reasoningEffort: event.reasoningEffort,
      };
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
    {
      id: `local-user-${Date.now()}-${state.messages.length}`,
      turnId: state.activeTurnId,
      role: "user",
      text,
    },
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

const applyItem = (
  state: CockpitState,
  item: RawItem,
  completed: boolean,
  preserveNewer = false,
): CockpitState => {
  const turnId = item.turnId ?? state.activeTurnId;
  if (item.type === "agentMessage") {
    const incomingText = item.text ?? "";
    const existing = state.messages.find((message) => message.id === item.id);
    const text = existing && preserveNewer ? longer(incomingText, existing.text) : incomingText;
    const messages = existing
      ? state.messages.map((message) =>
          message.id === item.id
            ? item.phase === undefined
              ? { ...message, text, turnId: turnId ?? message.turnId }
              : { ...message, text, phase: item.phase, turnId: turnId ?? message.turnId }
            : message,
        )
      : [...state.messages, message(item.id, "assistant", text, item.phase, turnId)];
    return { ...state, messages, turnOrder: appendTurn(state.turnOrder, turnId) };
  }
  if (item.type === "userMessage") {
    const text = userInputText(item.content);
    if (!text) return state;
    const optimistic = state.messages.find(
      (entry) =>
        entry.id.startsWith("local-user-") &&
        entry.role === "user" &&
        entry.text === text &&
        (entry.turnId === null || entry.turnId === turnId),
    );
    const messages = optimistic
      ? state.messages.map((entry) =>
          entry.id === optimistic.id
            ? { ...entry, id: item.id, turnId: turnId ?? entry.turnId }
            : entry,
        )
      : state.messages.some((entry) => entry.id === item.id)
        ? state.messages.map((entry) =>
            entry.id === item.id ? { ...entry, text, turnId: turnId ?? entry.turnId } : entry,
          )
        : [...state.messages, message(item.id, "user", text, undefined, turnId)];
    return { ...state, messages, turnOrder: appendTurn(state.turnOrder, turnId) };
  }

  const next = activityFromItem(item, completed);
  const prior = state.activities.find((activity) => activity.id === item.id);
  const merged = prior
    ? {
        ...prior,
        ...next,
        output:
          item.type === "plan" && completed
            ? next.output
            : longer(item.aggregatedOutput ?? "", prior.output),
      }
    : next;
  const activities = prior
    ? state.activities.map((activity) => (activity.id === item.id ? merged : activity))
    : [...state.activities, merged];
  return {
    ...state,
    activities,
    turnOrder: appendTurn(state.turnOrder, turnId),
  };
};

const loadHistory = (state: CockpitState, items: RawItem[]): CockpitState => {
  let next: CockpitState = {
    ...state,
    messages: [],
    activities: [],
    reasoning: "",
    turnOrder: [],
    turnPlans: {},
  };
  for (const item of items) {
    next = applyItem(next, item, true);
  }
  return next;
};

const syncHistory = (
  state: CockpitState,
  items: RawItem[],
  activeTurnId: string | null,
  status: string,
  syncedAt: number,
): CockpitState => {
  let next = state;
  for (const item of items) {
    next = applyItem(next, item, item.status !== "inProgress", true);
  }
  const storedOrder = items.flatMap((item) => (item.turnId ? [item.turnId] : []));
  const reconciledOrder = [
    ...new Set(storedOrder),
    ...next.turnOrder.filter((turnId) => !storedOrder.includes(turnId)),
  ];
  const itemOrder = items.map((item) => item.id);
  return {
    ...next,
    messages: orderByIds(next.messages, itemOrder),
    activities: orderByIds(next.activities, itemOrder),
    activeTurnId,
    turnStatus: activeTurnId ? "inProgress" : status,
    lastSyncedAt: syncedAt,
    turnOrder: appendTurn(reconciledOrder, activeTurnId),
  };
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
    return baseActivity(
      item,
      "reasoning",
      "reasoning summary",
      item.summary?.join("\n\n") ?? "",
      status,
    );
  }
  if (item.type === "plan") {
    return { ...baseActivity(item, "plan", "plan", "", status), output: item.text ?? "" };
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
  turnId: item.turnId ?? null,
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
  turnId?: string | null,
): ChatMessage[] => {
  const existing = messages.find((entry) => entry.id === id);
  if (!existing) return [...messages, message(id, role, delta, phase, turnId)];
  return messages.map((entry) =>
    entry.id === id
      ? phase === undefined
        ? { ...entry, text: `${entry.text}${delta}`, turnId: turnId ?? entry.turnId }
        : { ...entry, text: `${entry.text}${delta}`, phase, turnId: turnId ?? entry.turnId }
      : entry,
  );
};

const message = (
  id: string,
  role: ChatMessage["role"],
  text: string,
  phase?: string,
  turnId?: string | null,
): ChatMessage =>
  phase === undefined
    ? { id, turnId: turnId ?? null, role, text }
    : { id, turnId: turnId ?? null, role, text, phase };

const upsertReasoningActivity = (
  activities: Activity[],
  id: string,
  delta: string,
  turnId: string | null,
): Activity[] => {
  const prior = activities.find((activity) => activity.id === id);
  if (!prior) {
    return [
      ...activities,
      {
        id,
        turnId,
        kind: "reasoning",
        label: "reasoning summary",
        detail: "",
        output: delta,
        status: "inProgress",
        exitCode: null,
        durationMs: null,
      },
    ];
  }
  return activities.map((activity) =>
    activity.id === id
      ? { ...activity, turnId: turnId ?? activity.turnId, output: `${activity.output}${delta}` }
      : activity,
  );
};

const addReasoningBoundary = (
  activities: Activity[],
  id: string,
  turnId: string | null,
): Activity[] =>
  activities.map((activity) =>
    activity.id === id && activity.kind === "reasoning" && activity.output
      ? {
          ...activity,
          turnId: turnId ?? activity.turnId,
          output: `${activity.output.replace(/[\n\s]+$/u, "")}\n\n`,
        }
      : activity,
  );

const appendTurn = (turnOrder: string[], turnId: string | null | undefined): string[] =>
  turnId ? appendUnique(turnOrder, turnId) : turnOrder;

const appendUnique = (values: string[], value: string): string[] =>
  values.includes(value) ? values : [...values, value];

const longer = (candidate: string, current: string): string =>
  candidate.length >= current.length ? candidate : current;

const orderByIds = <T extends { id: string }>(values: T[], ids: string[]): T[] => {
  const rank = new Map(ids.map((id, index) => [id, index]));
  return values
    .map((value, index) => ({ value, index, rank: rank.get(value.id) ?? Number.MAX_SAFE_INTEGER }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ value }) => value);
};
