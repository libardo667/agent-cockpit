import { describe, expect, it } from "vitest";

import type { NodeInput } from "../src/protocol/types.js";
import { SessionModel } from "../src/state/session.js";
import { TranscriptRenderer, wrapSpans, wrapText } from "../src/ui/transcript.js";

const createModel = (): SessionModel =>
  new SessionModel({ id: "s1", agent: "codex", cwd: "/work/repo", label: "1·codex·repo" });

const node = (model: SessionModel, input: NodeInput) => model.apply({ type: "node", input });

const sliceText = (text: string, spans: Uint32Array): string[] => {
  const lines: string[] = [];
  for (let index = 0; index < spans.length; index += 2) {
    lines.push(text.slice(spans[index] as number, spans[index + 1] as number));
  }
  return lines;
};

describe("wrapping", () => {
  it("reconstructs the original text exactly from its spans", () => {
    const samples = [
      "short",
      "a much longer line that certainly has to be broken across several rows",
      "line one\nline two\n\nline four",
      "supercalifragilisticexpialidociousandthensomemoreletters",
      "trailing newline\n",
      "  leading spaces preserved",
      "tabs\tand\tmore\ttabs in a long enough line to force a wrap somewhere",
    ];
    for (const sample of samples) {
      for (const width of [1, 5, 12, 40]) {
        const rebuilt = sliceText(sample, wrapSpans(sample, width)).join("\n");
        expect(collapse(rebuilt)).toBe(collapse(sample));
      }
    }
  });

  it("never emits a row wider than the width unless a single word cannot fit", () => {
    const text = "the quick brown fox jumps over the lazy dog repeatedly and often";
    for (const width of [4, 7, 10, 25]) {
      for (const line of sliceText(text, wrapSpans(text, width))) {
        expect(line.length).toBeLessThanOrEqual(width);
      }
    }
  });

  it("breaks at whitespace when one is available in range", () => {
    expect(sliceText("alpha beta gamma", wrapSpans("alpha beta gamma", 11))).toEqual([
      "alpha beta ",
      "gamma",
    ]);
  });

  it("keeps surrogate pairs intact when hard-splitting", () => {
    const text = "😀".repeat(20);
    for (const line of sliceText(text, wrapSpans(text, 7))) {
      expect(line).toBe(Array.from(line).join(""));
      expect(line.length % 2).toBe(0);
    }
  });

  it("returns a single empty line for empty input", () => {
    expect(wrapText("", 10)).toEqual([""]);
    expect(wrapSpans("", 10)).toHaveLength(0);
  });
});

describe("TranscriptRenderer nesting", () => {
  it("indents children under their parent and marks fold state in the header", () => {
    const model = createModel();
    model.apply({ type: "turn.started", turnId: "t1" });
    node(model, { id: "r", turnId: "t1", kind: "reasoning", label: "THINKING", body: "why" });
    node(model, { id: "c", parentId: "r", turnId: "t1", kind: "tool", label: "$ ls" });
    node(model, { id: "o", parentId: "c", turnId: "t1", kind: "toolOutput", label: "output", body: "a" });

    const renderer = new TranscriptRenderer();
    const layout = renderer.layout(model, 60);
    const lines = renderer.slice(layout, 0, layout.total).map((line) => line.text);

    expect(lines[0]).toMatch(/^╭─ TURN 1 · RUNNING/u);
    expect(lines.some((line) => line.includes("├─[−] ● THINKING"))).toBe(true);
    expect(lines.some((line) => /└─\[[+−]\] ● \$ ls/u.test(line))).toBe(true);
    // Output is collapsed by default, so its body is not laid out.
    expect(lines.some((line) => line.includes("[+] ● output"))).toBe(true);
    expect(lines.some((line) => line.trimEnd().endsWith("│ a"))).toBe(false);
  });

  it("folding a parent removes its whole subtree from the layout", () => {
    const model = createModel();
    model.apply({ type: "turn.started", turnId: "t1" });
    node(model, { id: "r", turnId: "t1", kind: "reasoning", label: "THINKING", body: "why" });
    for (let index = 0; index < 5; index += 1) {
      node(model, { id: `c${index}`, parentId: "r", turnId: "t1", kind: "tool", label: `$ run ${index}` });
    }

    const renderer = new TranscriptRenderer();
    const expanded = renderer.layout(model, 60).total;
    model.toggleFold("r");
    const collapsed = renderer.layout(model, 60).total;

    expect(collapsed).toBeLessThan(expanded);
    expect(renderer.layout(model, 60).toggles).toEqual(["r"]);
  });

  it("hides an item the agent opened but never filled, until it fills", () => {
    const model = createModel();
    model.apply({ type: "turn.started", turnId: "t1" });
    node(model, { id: "you", turnId: "t1", kind: "userMessage", label: "YOU", body: "go" });
    node(model, { id: "empty", turnId: "t1", kind: "reasoning", label: "THINKING" });

    const renderer = new TranscriptRenderer();
    expect(renderer.layout(model, 60).toggles).toEqual(["you"]);

    node(model, { id: "empty", turnId: "t1", kind: "reasoning", appendBody: "now I think" });
    expect(renderer.layout(model, 60).toggles).toEqual(["you", "empty"]);
  });

  it("keeps an empty node that has children, because its children are content", () => {
    const model = createModel();
    model.apply({ type: "turn.started", turnId: "t1" });
    node(model, { id: "parent", turnId: "t1", kind: "reasoning", label: "THINKING" });
    node(model, { id: "child", parentId: "parent", turnId: "t1", kind: "tool", label: "$ ls" });

    expect(new TranscriptRenderer().layout(model, 60).toggles).toEqual(["parent", "child"]);
  });

  it("shows the elision marker for an evicted body", () => {
    const model = new SessionModel(
      { id: "s1", agent: "codex", cwd: "/w", label: "l" },
      { retainedChars: 500, maxNodes: 100, maxWarnings: 4 },
    );
    model.apply({ type: "turn.started", turnId: "t1" });
    node(model, { id: "o1", turnId: "t1", kind: "toolOutput", label: "output", body: "a".repeat(600) });
    node(model, { id: "o2", turnId: "t1", kind: "toolOutput", label: "output", body: "b".repeat(600) });
    model.toggleFold("o1");

    const renderer = new TranscriptRenderer();
    const layout = renderer.layout(model, 60);
    const text = renderer
      .slice(layout, 0, layout.total)
      .map((line) => line.text)
      .join("\n");
    expect(text).toMatch(/elided to bound memory/u);
  });
});

describe("TranscriptRenderer virtualization", () => {
  const buildHugeModel = (): SessionModel => {
    const model = createModel();
    for (let turn = 0; turn < 60; turn += 1) {
      model.apply({ type: "turn.started", turnId: `t${turn}` });
      node(model, { id: `t${turn}:u`, turnId: `t${turn}`, kind: "userMessage", label: "YOU", body: "go" });
      for (let index = 0; index < 20; index += 1) {
        const id = `t${turn}:c${index}`;
        node(model, { id, turnId: `t${turn}`, kind: "tool", label: `$ step ${index}` });
        node(model, {
          id: `${id}:o`,
          parentId: id,
          turnId: `t${turn}`,
          kind: "toolOutput",
          label: "output",
          body: Array.from({ length: 400 }, (_, line) => `output line ${line}`).join("\n"),
          collapsedByDefault: false,
        });
      }
    }
    return model;
  };

  it("materialises only the visible window of a very large transcript", () => {
    const model = buildHugeModel();
    const renderer = new TranscriptRenderer();
    const layout = renderer.layout(model, 80);

    expect(layout.total).toBeGreaterThan(400_000);
    expect(renderer.slice(layout, 0, 40)).toHaveLength(40);
    expect(renderer.slice(layout, layout.total - 10, 40)).toHaveLength(10);

    const middle = renderer.slice(layout, 200_000, 5);
    expect(middle).toHaveLength(5);
    expect(middle.every((line) => typeof line.text === "string")).toBe(true);
  });

  it("keeps a frame cheap no matter how long the thread is", () => {
    const model = buildHugeModel();
    const renderer = new TranscriptRenderer();
    renderer.layout(model, 80);

    const started = performance.now();
    for (let frame = 0; frame < 200; frame += 1) {
      renderer.viewport(model, 80, 40, frame * 37);
    }
    const elapsed = performance.now() - started;

    // 200 frames over a ~half-million-line transcript. Building every line per
    // frame — what the previous renderer did — cannot come close to this.
    expect(elapsed).toBeLessThan(500);
  });

  it("reuses the layout until content, folds, or width change", () => {
    const model = buildHugeModel();
    const renderer = new TranscriptRenderer();
    const first = renderer.layout(model, 80);
    expect(renderer.layout(model, 80)).toBe(first);
    const count = renderer.layoutCount;

    node(model, { id: "t0:u", turnId: "t0", kind: "userMessage", appendBody: "!" });
    expect(renderer.layout(model, 80)).not.toBe(first);
    expect(renderer.layoutCount).toBe(count + 1);

    const second = renderer.layout(model, 80);
    model.toggleFold("t0:c0");
    expect(renderer.layout(model, 80)).not.toBe(second);

    const third = renderer.layout(model, 80);
    expect(renderer.layout(model, 79)).not.toBe(third);
  });

  it("bottom-anchors the viewport and clamps scrolling to the content", () => {
    const model = createModel();
    model.apply({ type: "turn.started", turnId: "t1" });
    node(model, {
      id: "a",
      turnId: "t1",
      kind: "assistantMessage",
      label: "MODEL",
      body: Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n"),
    });

    const renderer = new TranscriptRenderer();
    const bottom = renderer.viewport(model, 60, 10, 0);
    expect(bottom.end).toBe(bottom.total);
    expect(bottom.lines).toHaveLength(10);

    const beyond = renderer.viewport(model, 60, 10, 10_000);
    expect(beyond.start).toBe(0);
    expect(beyond.offset).toBe(beyond.maxOffset);
  });

  it("finds the line a node starts on so fold cycling can scroll to it", () => {
    const model = createModel();
    model.apply({ type: "turn.started", turnId: "t1" });
    node(model, { id: "a", turnId: "t1", kind: "assistantMessage", label: "MODEL", body: "one\ntwo" });
    node(model, { id: "b", turnId: "t1", kind: "assistantMessage", label: "MODEL", body: "three" });

    const renderer = new TranscriptRenderer();
    const layout = renderer.layout(model, 60);
    expect(renderer.lineOf(layout, "a")).toBe(1);
    expect(renderer.lineOf(layout, "b")).toBe(4);
    expect(renderer.lineOf(layout, "missing")).toBe(-1);
  });
});

/** Wrapping may split on a space; comparing without spaces keeps that fair. */
const collapse = (value: string): string => value.replaceAll(/\s+/gu, "");
