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

export type TranscriptEntryKind =
  | "message"
  | "turnPlan"
  | "plan"
  | "reasoning"
  | "activity"
  | "activityOutput";

export interface TranscriptEntry {
  id: string;
  sourceId: string;
  turnId: string | null;
  kind: TranscriptEntryKind;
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
  transcriptEntries: TranscriptEntry[];
  itemAliases: Record<string, string>;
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
  transcriptEntries: [],
  itemAliases: {},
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
        transcriptEntries: state.transcriptEntries.map((entry) =>
          entry.turnId === null && entry.sourceId.startsWith("local-user-")
            ? { ...entry, turnId: event.turnId }
            : entry,
        ),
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
              transcriptEntries: appendTranscriptEntry(
                state.transcriptEntries,
                "turnPlan",
                turnId,
                turnId,
              ),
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
    case "item.output": {
      const turnId = event.turnId ?? state.activeTurnId ?? activityTurnId(state.activities, event.itemId);
      const sourceId = resolveItemId(state.itemAliases, scopedItemId(turnId, event.itemId));
      return {
        ...state,
        activities: state.activities.map((activity) =>
          activity.id === sourceId
            ? {
                ...activity,
                turnId: event.turnId ?? activity.turnId,
                output: `${activity.output}${event.delta}`,
              }
            : activity,
        ),
        transcriptEntries: appendTranscriptEntry(
          state.transcriptEntries,
          "activityOutput",
          sourceId,
          turnId,
        ),
        turnOrder: appendTurn(state.turnOrder, turnId),
      };
    }
    case "plan.delta": {
      const turnId = event.turnId ?? state.activeTurnId ?? activityTurnId(state.activities, event.itemId);
      const sourceId = resolveItemId(state.itemAliases, scopedItemId(turnId, event.itemId));
      return {
        ...state,
        activities: state.activities.map((activity) =>
          activity.id === sourceId
            ? {
                ...activity,
                turnId: turnId ?? activity.turnId,
                output: `${activity.output}${event.delta}`,
              }
            : activity,
        ),
        transcriptEntries: appendTranscriptEntry(
          state.transcriptEntries,
          "plan",
          sourceId,
          turnId,
        ),
        turnOrder: appendTurn(state.turnOrder, turnId),
      };
    }
    case "message.delta": {
      const turnId = event.turnId ?? state.activeTurnId;
      const sourceId = resolveItemId(state.itemAliases, scopedItemId(turnId, event.itemId));
      return {
        ...state,
        messages: upsertMessage(
          state.messages,
          sourceId,
          "assistant",
          event.delta,
          event.phase,
          turnId,
        ),
        transcriptEntries: appendTranscriptEntry(
          state.transcriptEntries,
          "message",
          sourceId,
          turnId,
        ),
        turnOrder: appendTurn(state.turnOrder, turnId),
      };
    }
    case "reasoning.delta": {
      const turnId = event.turnId ?? state.activeTurnId;
      const sourceId = resolveItemId(state.itemAliases, scopedItemId(turnId, event.itemId));
      return {
        ...state,
        reasoning: `${state.reasoning}${event.delta}`,
        activities: upsertReasoningActivity(
          state.activities,
          sourceId,
          event.delta,
          turnId,
        ),
        transcriptEntries: appendTranscriptEntry(
          state.transcriptEntries,
          "reasoning",
          sourceId,
          turnId,
        ),
        turnOrder: appendTurn(state.turnOrder, turnId),
      };
    }
    case "reasoning.part": {
      const turnId = event.turnId ?? state.activeTurnId;
      const sourceId = resolveItemId(state.itemAliases, scopedItemId(turnId, event.itemId));
      return {
        ...state,
        activities: addReasoningBoundary(
          state.activities,
          sourceId,
          turnId,
        ),
      };
    }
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

export const addUserMessage = (state: CockpitState, text: string): CockpitState => {
  const id = `local-user-${Date.now()}-${state.messages.length}`;
  return {
    ...state,
    messages: [...state.messages, { id, turnId: state.activeTurnId, role: "user", text }],
    transcriptEntries: appendTranscriptEntry(
      state.transcriptEntries,
      "message",
      id,
      state.activeTurnId,
    ),
  };
};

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
  authoritativeIds: ReadonlySet<string> = new Set(),
): CockpitState => {
  const turnId = item.turnId ?? state.activeTurnId;
  const sourceId = resolveItemId(state.itemAliases, scopedItemId(turnId, item.id));
  const storedItem = sourceId === item.id ? item : { ...item, id: sourceId };
  if (item.type === "agentMessage") {
    const incomingText = item.text ?? "";
    const existing = state.messages.find((message) => message.id === sourceId);
    const aliasIds = preserveNewer
      ? messageAliasIds(
          state.messages,
          sourceId,
          turnId,
          "assistant",
          item.phase,
          incomingText,
          authoritativeIds,
        )
      : [];
    const aliases = state.messages.filter((message) => aliasIds.includes(message.id));
    const text = preserveNewer
      ? longestValue([incomingText, existing?.text ?? "", ...aliases.map((message) => message.text)])
      : incomingText;
    const withoutAliases = state.messages.filter((message) => !aliasIds.includes(message.id));
    const messages = existing
      ? withoutAliases.map((message) =>
          message.id === sourceId
            ? item.phase === undefined
              ? { ...message, text, turnId: turnId ?? message.turnId }
              : { ...message, text, phase: item.phase, turnId: turnId ?? message.turnId }
            : message,
        )
      : [...withoutAliases, message(sourceId, "assistant", text, item.phase, turnId)];
    const transcriptEntries = appendTranscriptEntry(
      coalesceTranscriptSources(state.transcriptEntries, aliasIds, sourceId, turnId),
      "message",
      sourceId,
      turnId,
    );
    return {
      ...state,
      messages,
      transcriptEntries,
      itemAliases: addItemAliases(state.itemAliases, aliasIds, sourceId),
      turnOrder: appendTurn(state.turnOrder, turnId),
    };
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
    const aliasIds = unique([
      ...(optimistic ? [optimistic.id] : []),
      ...(preserveNewer
        ? messageAliasIds(
            state.messages,
            sourceId,
            turnId,
            "user",
            undefined,
            text,
            authoritativeIds,
          )
        : []),
    ]);
    const existing = state.messages.find((entry) => entry.id === sourceId);
    const withoutAliases = state.messages.filter((entry) => !aliasIds.includes(entry.id));
    const messages = existing
      ? withoutAliases.map((entry) =>
          entry.id === sourceId ? { ...entry, text, turnId: turnId ?? entry.turnId } : entry,
        )
      : [...withoutAliases, message(sourceId, "user", text, undefined, turnId)];
    const transcriptEntries = appendTranscriptEntry(
      coalesceTranscriptSources(state.transcriptEntries, aliasIds, sourceId, turnId),
      "message",
      sourceId,
      turnId,
    );
    return {
      ...state,
      messages,
      transcriptEntries,
      itemAliases: addItemAliases(state.itemAliases, aliasIds, sourceId),
      turnOrder: appendTurn(state.turnOrder, turnId),
    };
  }

  const next = activityFromItem(storedItem, completed);
  const prior = state.activities.find((activity) => activity.id === sourceId);
  const aliasIds = preserveNewer
    ? activityAliasIds(state.activities, sourceId, next, authoritativeIds)
    : [];
  const aliases = state.activities.filter((activity) => aliasIds.includes(activity.id));
  const merged = prior || aliases.length
    ? {
        ...(prior ?? (aliases[0] as Activity)),
        ...next,
        detail: preserveNewer
          ? longestValue([
              next.detail,
              prior?.detail ?? "",
              ...aliases.map((activity) => activity.detail),
            ])
          : next.detail,
        output: preserveNewer
          ? longestValue([
              next.output,
              prior?.output ?? "",
              ...aliases.map((activity) => activity.output),
            ])
          : item.type === "plan" && completed
            ? next.output
            : longestValue([next.output, prior?.output ?? ""]),
      }
    : next;
  const withoutAliases = state.activities.filter((activity) => !aliasIds.includes(activity.id));
  const activities = prior
    ? withoutAliases.map((activity) => (activity.id === sourceId ? merged : activity))
    : [...withoutAliases, merged];
  const entryKind: TranscriptEntryKind = item.type === "plan"
    ? "plan"
    : item.type === "reasoning"
      ? "reasoning"
      : "activity";
  let transcriptEntries = appendTranscriptEntry(
    coalesceTranscriptSources(state.transcriptEntries, aliasIds, sourceId, turnId),
    entryKind,
    sourceId,
    turnId,
  );
  if (entryKind === "activity" && merged.output) {
    transcriptEntries = appendTranscriptEntry(
      transcriptEntries,
      "activityOutput",
      sourceId,
      turnId,
    );
  }
  return {
    ...state,
    activities,
    transcriptEntries,
    itemAliases: addItemAliases(state.itemAliases, aliasIds, sourceId),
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
    transcriptEntries: [],
    itemAliases: {},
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
  const authoritativeIds = new Set(items.map((item) => scopedItemId(item.turnId, item.id)));
  for (const item of items) {
    next = applyItem(next, item, item.status !== "inProgress", true, authoritativeIds);
  }
  const storedOrder = items.flatMap((item) => (item.turnId ? [item.turnId] : []));
  const reconciledOrder = [
    ...new Set(storedOrder),
    ...next.turnOrder.filter((turnId) => !storedOrder.includes(turnId)),
  ];
  const itemOrder = items.map((item) => scopedItemId(item.turnId, item.id));
  const transcriptOrder = items.flatMap(transcriptEntryIdsForItem);
  return {
    ...next,
    messages: orderByIds(next.messages, itemOrder),
    activities: orderByIds(next.activities, itemOrder),
    transcriptEntries: reconcileTranscriptEntries(
      state.transcriptEntries,
      next.transcriptEntries,
      transcriptOrder,
    ),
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

const appendTranscriptEntry = (
  entries: TranscriptEntry[],
  kind: TranscriptEntryKind,
  sourceId: string,
  turnId: string | null | undefined,
): TranscriptEntry[] => {
  const id = transcriptEntryId(kind, sourceId);
  const existing = entries.find((entry) => entry.id === id);
  if (!existing) return [...entries, { id, sourceId, turnId: turnId ?? null, kind }];
  if (!existing.turnId && turnId) {
    return entries.map((entry) => entry.id === id ? { ...entry, turnId } : entry);
  }
  return entries;
};

const transcriptEntryId = (kind: TranscriptEntryKind, sourceId: string): string =>
  `${kind === "turnPlan" ? "turn-plan" : kind === "activityOutput" ? "activity-output" : kind}:${sourceId}`;

const transcriptEntryIdsForItem = (item: RawItem): string[] => {
  const sourceId = scopedItemId(item.turnId, item.id);
  if (item.type === "userMessage" || item.type === "agentMessage") {
    return [transcriptEntryId("message", sourceId)];
  }
  if (item.type === "plan") return [transcriptEntryId("plan", sourceId)];
  if (item.type === "reasoning") return [transcriptEntryId("reasoning", sourceId)];
  return [
    transcriptEntryId("activity", sourceId),
    ...(item.aggregatedOutput ? [transcriptEntryId("activityOutput", sourceId)] : []),
  ];
};

const activityTurnId = (activities: Activity[], id: string): string | null =>
  activities.findLast(
    (activity) => activity.id === id || activity.id.endsWith(`::${id}`),
  )?.turnId ?? null;

const appendTurn = (turnOrder: string[], turnId: string | null | undefined): string[] =>
  turnId ? appendUnique(turnOrder, turnId) : turnOrder;

const appendUnique = (values: string[], value: string): string[] =>
  values.includes(value) ? values : [...values, value];

const unique = (values: string[]): string[] => [...new Set(values)];

// `thread/resume` uses turn-local item ids while `thread/read` can assign new
// persisted ids to those same entries. The turn scope prevents item-N from one
// turn overwriting item-N from another before the two representations converge.
const scopedItemId = (turnId: string | null | undefined, itemId: string): string =>
  turnId ? `${turnId}::${itemId}` : itemId;

const resolveItemId = (aliases: Record<string, string>, itemId: string): string => {
  let resolved = itemId;
  const visited = new Set<string>();
  while (aliases[resolved] && !visited.has(resolved)) {
    visited.add(resolved);
    resolved = aliases[resolved] as string;
  }
  return resolved;
};

const normalizedText = (value: string): string => value.replace(/\s+/gu, " ").trim();

const compatibleText = (left: string, right: string): boolean => {
  const normalizedLeft = normalizedText(left);
  const normalizedRight = normalizedText(right);
  if (!normalizedLeft || !normalizedRight) return false;
  return normalizedLeft === normalizedRight
    || normalizedLeft.includes(normalizedRight)
    || normalizedRight.includes(normalizedLeft);
};

const messageAliasIds = (
  messages: ChatMessage[],
  sourceId: string,
  turnId: string | null | undefined,
  role: ChatMessage["role"],
  phase: string | undefined,
  text: string,
  authoritativeIds: ReadonlySet<string>,
): string[] => {
  const candidates = messages.filter((candidate) =>
    candidate.id !== sourceId
    && !authoritativeIds.has(candidate.id)
    && candidate.turnId === (turnId ?? null)
    && candidate.role === role
    && candidate.phase === phase
    && compatibleText(candidate.text, text),
  );
  const exact = candidates.find(
    (candidate) => normalizedText(candidate.text) === normalizedText(text),
  );
  const alias = exact ?? candidates.at(-1);
  return alias ? [alias.id] : [];
};

const activityBody = (activity: Activity): string =>
  [activity.detail, activity.output].filter(Boolean).join("\n");

const activityAliasIds = (
  activities: Activity[],
  sourceId: string,
  incoming: Activity,
  authoritativeIds: ReadonlySet<string>,
): string[] => {
  const candidates = activities.filter((candidate) =>
    candidate.id !== sourceId
    && !authoritativeIds.has(candidate.id)
    && candidate.turnId === incoming.turnId
    && candidate.kind === incoming.kind
    && compatibleText(activityBody(candidate), activityBody(incoming)),
  );
  if (incoming.kind === "reasoning") return candidates.map((candidate) => candidate.id);
  const exact = candidates.find(
    (candidate) => normalizedText(activityBody(candidate)) === normalizedText(activityBody(incoming)),
  );
  const alias = exact ?? candidates.at(-1);
  return alias ? [alias.id] : [];
};

const longestValue = (values: string[]): string =>
  values.reduce((longest, value) => value.length > longest.length ? value : longest, "");

const coalesceTranscriptSources = (
  entries: TranscriptEntry[],
  aliasIds: string[],
  sourceId: string,
  turnId: string | null | undefined,
): TranscriptEntry[] => {
  let next = entries;
  for (const aliasId of aliasIds) {
    for (const aliasEntry of next.filter((entry) => entry.sourceId === aliasId)) {
      const targetId = transcriptEntryId(aliasEntry.kind, sourceId);
      const targetExists = next.some(
        (entry) => entry.id === targetId && entry.id !== aliasEntry.id,
      );
      next = targetExists
        ? next.filter((entry) => entry.id !== aliasEntry.id)
        : next.map((entry) => entry.id === aliasEntry.id
          ? {
              ...entry,
              id: targetId,
              sourceId,
              turnId: turnId ?? entry.turnId,
            }
          : entry);
    }
  }
  const emitted = new Set<string>();
  return next.filter((entry) => {
    if (emitted.has(entry.id)) return false;
    emitted.add(entry.id);
    return true;
  });
};

const addItemAliases = (
  aliases: Record<string, string>,
  aliasIds: string[],
  sourceId: string,
): Record<string, string> => {
  if (!aliasIds.length) return aliases;
  const aliasSet = new Set(aliasIds);
  const next = { ...aliases };
  for (const aliasId of aliasIds) next[aliasId] = sourceId;
  for (const [itemId, targetId] of Object.entries(next)) {
    if (aliasSet.has(targetId)) next[itemId] = sourceId;
  }
  return next;
};

const orderByIds = <T extends { id: string }>(values: T[], ids: string[]): T[] => {
  const rank = new Map(ids.map((id, index) => [id, index]));
  return values
    .map((value, index) => ({ value, index, rank: rank.get(value.id) ?? Number.MAX_SAFE_INTEGER }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ value }) => value);
};

const reconcileTranscriptEntries = (
  prior: TranscriptEntry[],
  next: TranscriptEntry[],
  authoritativeIds: string[],
): TranscriptEntry[] => {
  if (!authoritativeIds.length) return next;
  const authoritative = new Set(authoritativeIds);
  const nextById = new Map(next.map((entry) => [entry.id, entry]));
  const priorIds = prior.map((entry) => entry.id);
  const before = new Map<string, string[]>();
  const after = new Map<string, string[]>();
  const lastAuthoritativeId = authoritativeIds.at(-1) as string;

  for (let index = 0; index < prior.length; index += 1) {
    const entry = prior[index];
    if (!entry || authoritative.has(entry.id) || !nextById.has(entry.id)) continue;
    const preceding = priorIds.slice(0, index).findLast((id) => authoritative.has(id));
    if (preceding) {
      appendBucket(after, preceding, entry.id);
      continue;
    }
    const following = priorIds.slice(index + 1).find((id) => authoritative.has(id));
    if (following) appendBucket(before, following, entry.id);
    else appendBucket(after, lastAuthoritativeId, entry.id);
  }

  const priorSet = new Set(priorIds);
  for (const entry of next) {
    if (!authoritative.has(entry.id) && !priorSet.has(entry.id)) {
      appendBucket(after, lastAuthoritativeId, entry.id);
    }
  }

  const orderedIds = authoritativeIds.flatMap((id) => [
    ...(before.get(id) ?? []),
    id,
    ...(after.get(id) ?? []),
  ]);
  const emitted = new Set(orderedIds);
  return [
    ...orderedIds.flatMap((id) => nextById.get(id) ? [nextById.get(id) as TranscriptEntry] : []),
    ...next.filter((entry) => !emitted.has(entry.id)),
  ];
};

const appendBucket = (buckets: Map<string, string[]>, anchor: string, id: string): void => {
  buckets.set(anchor, [...(buckets.get(anchor) ?? []), id]);
};
