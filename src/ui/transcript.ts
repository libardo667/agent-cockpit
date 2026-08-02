import type { Activity, ChatMessage, CockpitState, TurnPlan } from "../state/reducer.js";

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
  messages: ChatMessage[];
  activities: Activity[];
  plan: TurnPlan | null;
}

export const buildTranscriptLines = (
  state: CockpitState,
  width: number,
  collapsed: ReadonlySet<string> = new Set(),
): TranscriptLine[] => {
  const cardWidth = Math.max(20, width);
  return turnCards(state).flatMap((card, index) =>
    cardLines(card, index, cardWidth, collapsed),
  );
};

export const transcriptToggleKeys = (lines: TranscriptLine[]): string[] =>
  lines.flatMap((line) => (line.toggleKey ? [line.toggleKey] : []));

const turnCards = (state: CockpitState): TurnCard[] => {
  const discovered = [
    ...state.messages.flatMap((message) => (message.turnId ? [message.turnId] : [])),
    ...state.activities.flatMap((activity) => (activity.turnId ? [activity.turnId] : [])),
    ...Object.keys(state.turnPlans),
  ];
  const turnIds = unique([...state.turnOrder, ...discovered]);
  const cards = turnIds.map((turnId) => ({
    id: turnId,
    status: turnId === state.activeTurnId ? "running" : "complete",
    messages: state.messages.filter((message) => message.turnId === turnId),
    activities: state.activities.filter((activity) => activity.turnId === turnId),
    plan: state.turnPlans[turnId] ?? null,
  }));
  const unassignedMessages = state.messages.filter((message) => !message.turnId);
  const unassignedActivities = state.activities.filter((activity) => !activity.turnId);
  if (unassignedMessages.length || unassignedActivities.length) {
    cards.push({
      id: "pending-turn",
      status: state.activeTurnId ? "running" : "pending",
      messages: unassignedMessages,
      activities: unassignedActivities,
      plan: state.activeTurnId ? null : state.plan.length
        ? { steps: state.plan, explanation: state.planExplanation }
        : null,
    });
  }
  return cards.filter(
    (card) => card.messages.length || card.activities.length || Boolean(card.plan),
  );
};

const cardLines = (
  card: TurnCard,
  index: number,
  width: number,
  collapsed: ReadonlySet<string>,
): TranscriptLine[] => {
  const lines: TranscriptLine[] = [
    line(card, "top", borderTop(`TURN ${index + 1} · ${card.status.toUpperCase()}`, width), "muted"),
  ];
  const userMessages = card.messages.filter((message) => message.role === "user");
  const assistantMessages = card.messages.filter((message) => message.role === "assistant");
  const planItems = card.activities.filter((activity) => activity.kind === "plan");
  const reasoning = card.activities.filter((activity) => activity.kind === "reasoning");
  const activity = card.activities.filter(
    (entry) => entry.kind !== "reasoning" && entry.kind !== "plan",
  );

  if (userMessages.length) {
    pushSection(lines, card, "prompt", "YOU", messageText(userMessages), "user", width, collapsed);
  }
  if (card.plan || planItems.length) {
    const completed = card.plan?.steps.filter((step) => step.status === "completed").length ?? 0;
    const content = [
      ...(card.plan?.explanation ? [card.plan.explanation, ""] : []),
      ...(card.plan?.steps.map((step) => `${planGlyph(step.status)} ${step.step}`) ?? []),
      ...planItems.flatMap((item) => splitLines(item.output || item.detail)),
    ];
    pushSection(
      lines,
      card,
      "plan",
      card.plan ? `PLAN ${completed}/${card.plan.steps.length}` : "PLAN",
      content,
      "plan",
      width,
      collapsed,
    );
  }
  if (reasoning.length) {
    pushSection(
      lines,
      card,
      "reasoning",
      "REASONING SUMMARY",
      reasoning.flatMap((item) => splitLines(item.detail || item.output)),
      "reasoning",
      width,
      collapsed,
    );
  }
  if (activity.length) {
    pushSection(
      lines,
      card,
      "activity",
      `ACTIVITY ${activity.length}`,
      activity.flatMap(activityText),
      "activity",
      width,
      collapsed,
    );
  }
  if (assistantMessages.length) {
    pushSection(
      lines,
      card,
      "messages",
      `MESSAGES ${assistantMessages.length}`,
      assistantMessages.flatMap((message, messageIndex) => [
        ...(assistantMessages.length > 1
          ? [`${phaseLabel(message.phase)}${messageIndex + 1 < assistantMessages.length ? "" : ""}`]
          : []),
        ...splitLines(message.text),
        ...(messageIndex + 1 < assistantMessages.length ? [""] : []),
      ]),
      "assistant",
      width,
      collapsed,
    );
  }
  lines.push(line(card, "bottom", borderBottom(width), "muted"));
  return lines;
};

const pushSection = (
  lines: TranscriptLine[],
  card: TurnCard,
  section: string,
  label: string,
  content: string[],
  tone: TranscriptTone,
  width: number,
  collapsed: ReadonlySet<string>,
) => {
  const toggleKey = `${card.id}:${section}`;
  const isCollapsed = collapsed.has(toggleKey);
  lines.push({
    ...line(card, "section", `├─ [${isCollapsed ? "+" : "−"}] ${label}`, tone),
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

const activityText = (activity: Activity): string[] => {
  const duration = activity.durationMs === null ? "" : ` · ${formatDuration(activity.durationMs)}`;
  const heading = `${activityGlyph(activity)} ${activity.label}${duration}`;
  return [
    heading,
    ...(activity.detail ? splitLines(activity.detail) : []),
    ...(activity.output ? splitLines(activity.output) : []),
    "",
  ];
};

const messageText = (messages: ChatMessage[]): string[] =>
  messages.flatMap((message, index) => [
    ...splitLines(message.text),
    ...(index + 1 < messages.length ? [""] : []),
  ]);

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

const phaseLabel = (phase: string | undefined): string => {
  if (phase === "commentary") return "WORKING";
  if (phase === "final_answer") return "FINAL";
  return phase ? phase.replaceAll("_", " ").toUpperCase() : "RESPONSE";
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
