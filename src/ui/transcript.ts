import { nodeTone, statusGlyph, type Tone, type TranscriptNode, type Turn } from "../state/model.js";
import type { SessionModel } from "../state/session.js";

export type LineKind = "turnTop" | "turnBottom" | "header" | "body";

export interface TranscriptLine {
  id: string;
  nodeId: string | null;
  kind: LineKind;
  depth: number;
  text: string;
  tone: Tone;
  toggleKey?: string;
}

interface Block {
  key: string;
  node: TranscriptNode | null;
  turn: Turn;
  kind: "turnTop" | "turnBottom" | "node";
  depth: number;
  collapsed: boolean;
  expandable: boolean;
  /** Composed body text; sliced by `spans` to build visible lines. */
  text: string;
  /** Wrapped body line boundaries as flat (start, end) pairs. */
  spans: Uint32Array;
  height: number;
}

export interface TranscriptLayout {
  blocks: Block[];
  /** Absolute first line of each block; one extra entry holds the total. */
  starts: number[];
  total: number;
  width: number;
  /** Node ids carrying a fold toggle, in display order. */
  toggles: string[];
  transcriptRev: number;
  foldRev: number;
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

const INDENT = 2;
const EMPTY = new Uint32Array(0);

interface CacheEntry {
  rev: number;
  width: number;
  depth: number;
  text: string;
  spans: Uint32Array;
}

/**
 * Turns the session tree into terminal lines without ever materialising the
 * whole transcript.
 *
 * Layout is O(visible nodes) and allocates no strings: each node's wrapped
 * body is described by cached (start, end) offset pairs recomputed only when
 * that node's content, depth, or the terminal width changes. Line objects are
 * built for the visible window alone, so a thread with a million lines costs
 * the same per frame as a thread with fifty.
 */
export class TranscriptRenderer {
  #cache = new Map<string, CacheEntry>();
  #layout: TranscriptLayout | null = null;
  #layoutSessionId: string | null = null;
  /** Counts full layout walks; asserted against in the complexity tests. */
  layoutCount = 0;

  layout(model: SessionModel, width: number): TranscriptLayout {
    const cached = this.#layout;
    if (
      cached &&
      this.#layoutSessionId === model.id &&
      cached.width === width &&
      cached.transcriptRev === model.transcriptRev &&
      cached.foldRev === model.foldRev
    ) {
      return cached;
    }
    if (cached && (cached.width !== width || this.#layoutSessionId !== model.id)) {
      this.#cache.clear();
    }
    this.layoutCount += 1;

    const blocks: Block[] = [];
    const starts: number[] = [];
    const toggles: string[] = [];
    let total = 0;

    const push = (block: Block) => {
      starts.push(total);
      blocks.push(block);
      total += block.height;
    };

    const walk = (node: TranscriptNode, turn: Turn, depth: number) => {
      const children = model.children(node);
      // An agent can open a reasoning or message item and never put anything in
      // it. A header with nothing under it is noise, so it waits until it has
      // something to say.
      if (!children.length && isSilent(node)) return;
      const collapsed = model.isCollapsed(node);
      const entry = collapsed ? null : this.#entry(node, width, depth);
      const spans = entry?.spans ?? EMPTY;
      push({
        key: node.id,
        node,
        turn,
        kind: "node",
        depth,
        collapsed,
        expandable: children.length > 0 || !node.body.isEmpty || node.detail.length > 0,
        text: entry?.text ?? "",
        spans,
        height: 1 + spans.length / 2,
      });
      toggles.push(node.id);
      if (collapsed) return;
      for (const child of children) walk(child, turn, depth + 1);
    };

    for (const turn of model.orderedTurns()) {
      push(decoration(`${turn.id}:top`, turn, "turnTop"));
      for (const root of model.roots(turn)) walk(root, turn, 0);
      push(decoration(`${turn.id}:bottom`, turn, "turnBottom"));
    }
    starts.push(total);

    if (this.#cache.size > model.nodes.size * 2 + 64) this.#prune(model);
    const layout: TranscriptLayout = {
      blocks,
      starts,
      total,
      width,
      toggles,
      transcriptRev: model.transcriptRev,
      foldRev: model.foldRev,
    };
    this.#layout = layout;
    this.#layoutSessionId = model.id;
    return layout;
  }

  /** Materialise exactly the lines in [start, start + rows). */
  slice(layout: TranscriptLayout, start: number, rows: number): TranscriptLine[] {
    const from = Math.max(0, Math.min(start, layout.total));
    const to = Math.min(layout.total, from + Math.max(0, rows));
    const lines: TranscriptLine[] = [];
    let index = findBlock(layout, from);
    while (index < layout.blocks.length && (layout.starts[index] as number) < to) {
      const block = layout.blocks[index] as Block;
      const blockStart = layout.starts[index] as number;
      const localFrom = Math.max(0, from - blockStart);
      const localTo = Math.min(block.height, to - blockStart);
      for (let local = localFrom; local < localTo; local += 1) {
        lines.push(renderLine(block, local, layout.width));
      }
      index += 1;
    }
    return lines;
  }

  viewport(
    model: SessionModel,
    width: number,
    rows: number,
    offsetFromBottom: number,
  ): TranscriptViewport {
    const layout = this.layout(model, width);
    const height = Math.max(1, rows);
    const bottomStart = Math.max(0, layout.total - height);
    const offset = Math.min(Math.max(0, offsetFromBottom), bottomStart);
    const start = bottomStart - offset;
    const end = Math.min(layout.total, start + height);
    return {
      lines: this.slice(layout, start, height),
      start,
      end,
      total: layout.total,
      offset,
      maxOffset: bottomStart,
      bottomStart,
    };
  }

  /** First line of the block rendering this node, or -1 when it is hidden. */
  lineOf(layout: TranscriptLayout, nodeId: string): number {
    const index = layout.blocks.findIndex((block) => block.node?.id === nodeId);
    return index < 0 ? -1 : (layout.starts[index] as number);
  }

  #entry(node: TranscriptNode, width: number, depth: number): CacheEntry {
    const cached = this.#cache.get(node.id);
    if (cached && cached.rev === node.rev && cached.width === width && cached.depth === depth) {
      return cached;
    }
    const text = bodyText(node);
    const entry: CacheEntry = {
      rev: node.rev,
      width,
      depth,
      text,
      spans: wrapSpans(text, bodyWidth(width, depth)),
    };
    this.#cache.set(node.id, entry);
    return entry;
  }

  #prune(model: SessionModel): void {
    for (const id of this.#cache.keys()) {
      if (!model.nodes.has(id)) this.#cache.delete(id);
    }
  }
}

const decoration = (key: string, turn: Turn, kind: "turnTop" | "turnBottom"): Block => ({
  key,
  node: null,
  turn,
  kind,
  depth: 0,
  collapsed: false,
  expandable: false,
  text: "",
  spans: EMPTY,
  height: 1,
});

const CONTENT_KINDS = new Set(["reasoning", "assistantMessage", "userMessage", "plan", "note"]);

const isSilent = (node: TranscriptNode): boolean =>
  CONTENT_KINDS.has(node.kind) && node.body.isEmpty && !node.detail;

const bodyText = (node: TranscriptNode): string => {
  const body = node.body.toDisplayString();
  if (!node.detail) return body;
  return body ? `${node.detail}\n${body}` : node.detail;
};

const bodyWidth = (width: number, depth: number): number =>
  Math.max(8, width - 5 - depth * INDENT);

const findBlock = (layout: TranscriptLayout, line: number): number => {
  let low = 0;
  let high = layout.blocks.length - 1;
  let found = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((layout.starts[middle] as number) <= line) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
};

const renderLine = (block: Block, local: number, width: number): TranscriptLine => {
  if (block.kind === "turnTop") {
    return {
      id: `${block.key}`,
      nodeId: null,
      kind: "turnTop",
      depth: 0,
      text: turnTopText(block.turn, width),
      tone: "muted",
    };
  }
  if (block.kind === "turnBottom") {
    return {
      id: `${block.key}`,
      nodeId: null,
      kind: "turnBottom",
      depth: 0,
      text: `╰${"─".repeat(Math.max(0, width - 2))}╯`,
      tone: "muted",
    };
  }
  const node = block.node as TranscriptNode;
  const tone = nodeTone(node);
  if (local === 0) {
    return {
      id: `${node.id}:h`,
      nodeId: node.id,
      kind: "header",
      depth: block.depth,
      text: headerText(node, block),
      tone,
      toggleKey: node.id,
    };
  }
  const span = (local - 1) * 2;
  return {
    id: `${node.id}:${local}`,
    nodeId: node.id,
    kind: "body",
    depth: block.depth,
    text: `│ ${guide(block.depth)}│ ${block.text.slice(
      block.spans[span] as number,
      block.spans[span + 1] as number,
    )}`,
    tone,
  };
};

const guide = (depth: number): string => "│ ".repeat(depth);

const turnTopText = (turn: Turn, width: number): string => {
  const title = turn.title ? ` · ${oneLine(turn.title).slice(0, 42)}` : "";
  const prefix = `╭─ TURN ${turn.index} · ${turn.status.toUpperCase()}${title} `;
  return `${prefix}${"─".repeat(Math.max(0, width - prefix.length - 1))}╮`;
};

const headerText = (node: TranscriptNode, block: Block): string => {
  const marker = !block.expandable ? "·" : block.collapsed ? "+" : "−";
  const suffix = [
    node.exitCode !== null && node.exitCode !== 0 ? `exit ${node.exitCode}` : "",
    node.durationMs === null ? "" : formatDuration(node.durationMs),
  ]
    .filter(Boolean)
    .join(" · ");
  return `│ ${guide(block.depth)}${block.depth ? "└" : "├"}─[${marker}] ${statusGlyph(
    node.status,
  )} ${node.label}${suffix ? ` · ${suffix}` : ""}`;
};

const formatDuration = (milliseconds: number): string =>
  milliseconds < 1_000 ? `${milliseconds}ms` : `${(milliseconds / 1_000).toFixed(1)}s`;

const oneLine = (value: string): string => value.replaceAll(/\s+/gu, " ").trim();

/**
 * Wrapped line boundaries as flat (start, end) pairs.
 *
 * Offsets rather than substrings: a body only pays for the characters actually
 * on screen, and the boundaries survive in cache across frames.
 */
export const wrapSpans = (text: string, width: number): Uint32Array => {
  if (!text) return EMPTY;
  const lineWidth = Math.max(1, width);
  const spans: number[] = [];
  let cursor = 0;
  for (;;) {
    const newline = text.indexOf("\n", cursor);
    const segmentEnd = newline === -1 ? text.length : newline;
    let start = cursor;
    while (segmentEnd - start > lineWidth) {
      let split = start + lineWidth;
      for (let index = split; index > start; index -= 1) {
        if (isSpace(text.charCodeAt(index - 1))) {
          split = index;
          break;
        }
      }
      if (split === start + lineWidth && isLowSurrogate(text.charCodeAt(split))) split -= 1;
      spans.push(start, split);
      start = split;
    }
    spans.push(start, segmentEnd);
    if (newline === -1) break;
    cursor = newline + 1;
  }
  return Uint32Array.from(spans);
};

/** Convenience wrapper for panels rendering short, static text. */
export const wrapText = (value: string, width: number): string[] => {
  if (!value) return [""];
  const spans = wrapSpans(value, width);
  const lines: string[] = [];
  for (let index = 0; index < spans.length; index += 2) {
    lines.push(value.slice(spans[index] as number, spans[index + 1] as number));
  }
  return lines.length ? lines : [""];
};

const isSpace = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;

const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
