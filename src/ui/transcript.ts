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
  page: number;
  pages: number;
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
  const pages = paginate(lines, rows);
  const maxOffset = Math.max(0, pages.length - 1);
  const offset = Math.min(Math.max(0, offsetFromBottom), maxOffset);
  const selected = pages[Math.max(0, pages.length - 1 - offset)] ?? {
    lines: [],
    start: 0,
    end: 0,
  };
  return {
    lines: selected.lines,
    start: selected.start,
    end: selected.end,
    total: lines.length,
    offset,
    maxOffset,
    page: pages.length ? pages.length - offset : 0,
    pages: pages.length,
  };
};

const paginate = (
  lines: TranscriptLine[],
  height: number,
): Array<{ lines: TranscriptLine[]; start: number; end: number }> => {
  const pages: Array<{ lines: TranscriptLine[]; start: number; end: number }> = [];
  let page: TranscriptLine[] = [];
  let pageStart = 0;
  let cursor = 0;

  const pushPage = () => {
    if (!page.length) return;
    pages.push({ lines: page, start: pageStart, end: pageStart + page.length });
    page = [];
  };

  while (cursor < lines.length) {
    const messageId = lines[cursor]?.messageId;
    let end = cursor;
    while (end < lines.length && lines[end]?.messageId === messageId) end += 1;
    const card = lines.slice(cursor, end);

    if (card.length <= height) {
      if (page.length && page.length + card.length > height) pushPage();
      if (!page.length) pageStart = cursor;
      page = [...page, ...card];
    } else {
      pushPage();
      for (let chunkStart = cursor; chunkStart < end; chunkStart += height) {
        const chunk = lines.slice(chunkStart, Math.min(end, chunkStart + height));
        pages.push({ lines: chunk, start: chunkStart, end: chunkStart + chunk.length });
      }
    }
    cursor = end;
  }
  pushPage();
  return pages;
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
