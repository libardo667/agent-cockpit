import type { ChatMessage } from "../state/reducer.js";

export interface TranscriptLine {
  id: string;
  messageId: string;
  role: ChatMessage["role"];
  kind: "top" | "content" | "bottom";
  text: string;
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

export const buildTranscriptLines = (
  messages: ChatMessage[],
  width: number,
): TranscriptLine[] => {
  const cardWidth = Math.max(16, width);
  const contentWidth = Math.max(8, cardWidth - 4);
  return messages.flatMap((entry) => {
    const label = entry.role === "user" ? "YOU" : `CODEX${entry.phase ? ` · ${phaseLabel(entry.phase)}` : ""}`;
    const wrapped = wrapText(entry.text, contentWidth);
    return [
      { id: `${entry.id}-top`, messageId: entry.id, role: entry.role, kind: "top" as const, text: borderTop(label, cardWidth) },
      ...wrapped.map((text, index) => ({
        id: `${entry.id}-content-${index}`,
        messageId: entry.id,
        role: entry.role,
        kind: "content" as const,
        text,
      })),
      { id: `${entry.id}-bottom`, messageId: entry.id, role: entry.role, kind: "bottom" as const, text: borderBottom(cardWidth) },
    ];
  });
};

const phaseLabel = (phase: string): string => {
  if (phase === "commentary") return "WORKING";
  if (phase === "final_answer") return "FINAL";
  return phase.replaceAll("_", " ").toUpperCase();
};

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
    const messageId = lines[start - 1]?.messageId;
    let cardStart = start - 1;
    while (cardStart > 0 && lines[cardStart - 1]?.messageId === messageId) cardStart -= 1;
    if (lines.length - cardStart > height) {
      return start === lines.length ? Math.max(0, lines.length - height) : start;
    }
    start = cardStart;
  }
  return 0;
};

export const wrapText = (value: string, width: number): string[] => {
  const lineWidth = Math.max(1, width);
  const paragraphs = value.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  const lines = paragraphs.flatMap((paragraph) => wrapParagraph(paragraph, lineWidth));
  return lines.length ? lines : [""];
};

const wrapParagraph = (paragraph: string, width: number): string[] => {
  if (!paragraph) return [""];
  const words = paragraph.trimEnd().split(/\s+/u);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const chunks = hardChunks(word, width);
    for (const chunk of chunks) {
      if (!current) {
        current = chunk;
      } else if (codePointLength(current) + 1 + codePointLength(chunk) <= width) {
        current = `${current} ${chunk}`;
      } else {
        lines.push(current);
        current = chunk;
      }
      if (codePointLength(current) === width) {
        lines.push(current);
        current = "";
      }
    }
  }
  if (current || !lines.length) lines.push(current);
  return lines;
};

const hardChunks = (value: string, width: number): string[] => {
  const characters = Array.from(value);
  const chunks: string[] = [];
  for (let index = 0; index < characters.length; index += width) {
    chunks.push(characters.slice(index, index + width).join(""));
  }
  return chunks.length ? chunks : [""];
};

const codePointLength = (value: string) => Array.from(value).length;

const borderTop = (label: string, width: number): string => {
  const prefix = `╭─ ${label} `;
  return `${prefix}${"─".repeat(Math.max(0, width - codePointLength(prefix) - 1))}╮`;
};

const borderBottom = (width: number): string => `╰${"─".repeat(Math.max(0, width - 2))}╯`;
