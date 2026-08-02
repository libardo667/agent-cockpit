import type {
  Activity,
  ChatMessage,
  CockpitState,
  TranscriptEntry,
  TurnPlan,
} from "../state/reducer.js";

export type TranscriptTone = "user" | "assistant" | "plan" | "reasoning" | "activity" | "muted";

export interface TranscriptLine {
  id: string;
  cardId: string;
  kind: "top" | "section" | "content" | "bottom";
  text: string;
  tone: TranscriptTone;
  toggleKey?: string;
}

export interface TranscriptViewport {
  lines: TranscriptLine[];
  start: number;
  end: number;
  total: number;
  offset: number;
  maxOffset: number;
  bottomStart: number;
}

interface TurnCard {
  id: string;
  status: string;
  entries: TranscriptEntry[];
}

export const buildTranscriptLines = (
  state: CockpitState,
  width: number,
  foldToggles: ReadonlySet<string> = new Set(),
): TranscriptLine[] => {
  const cardWidth = Math.max(20, width);
  return turnCards(state).flatMap((card, index) =>
    cardLines(state, card, index, cardWidth, foldToggles),
  );
};

export const transcriptToggleKeys = (lines: TranscriptLine[]): string[] =>
  lines.flatMap((line) => (line.toggleKey ? [line.toggleKey] : []));

const turnCards = (state: CockpitState): TurnCard[] => {
  const discovered = state.transcriptEntries.flatMap((entry) => entry.turnId ? [entry.turnId] : []);
  const turnIds = unique([...state.turnOrder, ...discovered]);
  const cards = turnIds.map((turnId) => ({
    id: turnId,
    status: turnId === state.activeTurnId ? "running" : "complete",
    entries: state.transcriptEntries.filter((entry) => entry.turnId === turnId),
  }));
  const unassignedEntries = state.transcriptEntries.filter((entry) => !entry.turnId);
  if (unassignedEntries.length) {
    cards.push({
      id: "pending-turn",
      status: state.activeTurnId ? "running" : "pending",
      entries: unassignedEntries,
    });
  }
  return cards.filter((card) => card.entries.length);
};

const cardLines = (
  state: CockpitState,
  card: TurnCard,
  index: number,
  width: number,
  foldToggles: ReadonlySet<string>,
): TranscriptLine[] => {
  const lines: TranscriptLine[] = [
    line(card, "top", borderTop(`TURN ${index + 1} · ${card.status.toUpperCase()}`, width), "muted"),
  ];
  for (const entry of card.entries) pushEntry(lines, state, card, entry, width, foldToggles);
  lines.push(line(card, "bottom", borderBottom(width), "muted"));
  return lines;
};

const pushEntry = (
  lines: TranscriptLine[],
  state: CockpitState,
  card: TurnCard,
  entry: TranscriptEntry,
  width: number,
  foldToggles: ReadonlySet<string>,
) => {
  if (entry.kind === "message") {
    const message = state.messages.find((candidate) => candidate.id === entry.sourceId);
    if (!message) return;
    pushSection(
      lines,
      card,
      entry.id,
      messageLabel(message),
      splitLines(message.text),
      message.role === "user" ? "user" : "assistant",
      width,
      foldToggles,
      false,
    );
    return;
  }
  if (entry.kind === "turnPlan") {
    const plan = state.turnPlans[entry.sourceId];
    if (!plan) return;
    const completed = plan.steps.filter((step) => step.status === "completed").length;
    pushSection(
      lines,
      card,
      entry.id,
      `PLAN ${completed}/${plan.steps.length}`,
      planText(plan),
      "plan",
      width,
      foldToggles,
      false,
    );
    return;
  }
  const activity = state.activities.find((candidate) => candidate.id === entry.sourceId);
  if (!activity) return;
  if (entry.kind === "plan") {
    pushSection(lines, card, entry.id, "PLAN", splitLines(activity.output || activity.detail), "plan", width, foldToggles, false);
    return;
  }
  if (entry.kind === "reasoning") {
    pushSection(lines, card, entry.id, "REASONING SUMMARY", splitLines(activity.detail || activity.output), "reasoning", width, foldToggles, false);
    return;
  }
  if (entry.kind === "activityOutput") {
    pushSection(
      lines,
      card,
      entry.id,
      `ACTIVITY: OUTPUT · ${activityGlyph(activity)}`,
      splitLines(activity.output),
      "activity",
      width,
      foldToggles,
      true,
    );
    return;
  }
  pushSection(
    lines,
    card,
    entry.id,
    `${activityLabel(activity)} · ${activityGlyph(activity)}`,
    activityDescription(activity),
    "activity",
    width,
    foldToggles,
    true,
  );
};

const pushSection = (
  lines: TranscriptLine[],
  card: TurnCard,
  section: string,
  label: string,
  content: string[],
  tone: TranscriptTone,
  width: number,
  foldToggles: ReadonlySet<string>,
  collapsedByDefault: boolean,
) => {
  const toggleKey = `${card.id}:${section}`;
  const isCollapsed = collapsedByDefault !== foldToggles.has(toggleKey);
  lines.push({
    ...line(card, "section", `├─ [${isCollapsed ? "+" : "−"}] ${label}`, tone),
    id: `${toggleKey}:section`,
    toggleKey,
  });
  if (isCollapsed) return;
  const contentWidth = Math.max(8, width - 5);
  let row = 0;
  for (const raw of content.length ? content : [""]) {
    for (const wrapped of wrapText(raw, contentWidth)) {
      lines.push({
        id: `${card.id}-${section}-${row++}`,
        cardId: card.id,
        kind: "content",
        text: `│  │ ${wrapped}`,
        tone,
      });
    }
  }
};

const activityDescription = (activity: Activity): string[] => {
  const duration = activity.durationMs === null ? "" : ` · ${formatDuration(activity.durationMs)}`;
  return [
    `${activity.label}${duration}`,
    ...(activity.detail ? splitLines(activity.detail) : []),
  ];
};

const activityLabel = (activity: Activity): string => {
  if (activity.kind === "command") return "ACTIVITY: COMMAND";
  if (activity.kind === "file") return "ACTIVITY: FILE CHANGE";
  if (activity.kind === "tool") return "ACTIVITY: TOOL";
  if (activity.kind === "search") return "ACTIVITY: SEARCH";
  if (activity.kind === "agent") return "ACTIVITY: AGENT";
  return "ACTIVITY: OTHER";
};

const planText = (plan: TurnPlan): string[] => [
  ...(plan.explanation ? [plan.explanation, ""] : []),
  ...plan.steps.map((step) => `${planGlyph(step.status)} ${step.step}`),
];

const splitLines = (value: string): string[] =>
  value ? value.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n") : [];

const line = (
  card: TurnCard,
  kind: TranscriptLine["kind"],
  text: string,
  tone: TranscriptTone,
): TranscriptLine => ({
  id: `${card.id}-${kind}-${text}`,
  cardId: card.id,
  kind,
  text,
  tone,
});

const messageLabel = (message: ChatMessage): string => {
  if (message.role === "user") return "YOU";
  if (message.phase === "commentary") return "MODEL: WORKING";
  if (message.phase === "final_answer") return "MODEL: FINAL";
  return message.phase
    ? `MODEL: ${message.phase.replaceAll("_", " ").toUpperCase()}`
    : "MODEL RESPONSE";
};

const planGlyph = (status: string): string =>
  status === "completed" ? "✓" : status === "inProgress" ? "●" : "○";

const activityGlyph = (activity: Activity): string => {
  if (activity.status === "failed" || (activity.exitCode !== null && activity.exitCode !== 0)) {
    return "✗";
  }
  return activity.status === "completed" ? "✓" : activity.status === "declined" ? "⊘" : "●";
};

const formatDuration = (milliseconds: number): string =>
  milliseconds < 1_000 ? `${milliseconds}ms` : `${(milliseconds / 1_000).toFixed(1)}s`;

export const transcriptViewport = (
  lines: TranscriptLine[],
  height: number,
  offsetFromBottom: number,
): TranscriptViewport => {
  const rows = Math.max(1, height);
  const bottomStart = bottomAlignedStart(lines, rows);
  const maxOffset = bottomStart;
  const offset = Math.min(Math.max(0, offsetFromBottom), maxOffset);
  const start = Math.max(0, bottomStart - offset);
  const end = Math.min(lines.length, start + rows);
  return {
    lines: lines.slice(start, end),
    start,
    end,
    total: lines.length,
    offset,
    maxOffset,
    bottomStart,
  };
};

const bottomAlignedStart = (lines: TranscriptLine[], height: number): number => {
  let start = lines.length;
  while (start > 0) {
    const cardId = lines[start - 1]?.cardId;
    let cardStart = start - 1;
    while (cardStart > 0 && lines[cardStart - 1]?.cardId === cardId) cardStart -= 1;
    if (lines.length - cardStart > height) {
      return start === lines.length ? Math.max(0, lines.length - height) : start;
    }
    start = cardStart;
  }
  return 0;
};

export const wrapText = (value: string, width: number): string[] => {
  const lineWidth = Math.max(1, width);
  const characters = Array.from(value);
  if (!characters.length) return [""];
  const lines: string[] = [];
  let remaining = characters;
  while (remaining.length > lineWidth) {
    let split = lineWidth;
    for (let index = lineWidth; index > 0; index -= 1) {
      if (/\s/u.test(remaining[index - 1] ?? "")) {
        split = index;
        break;
      }
    }
    lines.push(remaining.slice(0, split).join(""));
    remaining = remaining.slice(split);
  }
  lines.push(remaining.join(""));
  return lines;
};

const borderTop = (label: string, width: number): string => {
  const prefix = `╭─ ${label} `;
  return `${prefix}${"─".repeat(Math.max(0, width - Array.from(prefix).length - 1))}╮`;
};

const borderBottom = (width: number): string => `╰${"─".repeat(Math.max(0, width - 2))}╯`;

const unique = (values: string[]): string[] => [...new Set(values)];
