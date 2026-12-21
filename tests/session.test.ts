import { describe, expect, it } from "vitest";

import type { NodeInput, ProviderEvent } from "../src/protocol/types.js";
import { SessionModel, type SessionLimits } from "../src/state/session.js";

const descriptor = { id: "s1", agent: "codex" as const, cwd: "/work/repo", label: "1·codex·repo" };

const createModel = (limits?: Partial<SessionLimits>): SessionModel =>
  new SessionModel(descriptor, {
    retainedChars: limits?.retainedChars ?? 8_000_000,
    maxNodes: limits?.maxNodes ?? 20_000,
    maxWarnings: limits?.maxWarnings ?? 12,
  });

const node = (model: SessionModel, input: NodeInput) => model.apply({ type: "node", input });

const startTurn = (model: SessionModel, turnId: string): void => {
  model.apply({ type: "turn.started", turnId });
};

/** Every node reachable from the turn roots, depth-first, as `depth:label`. */
const outline = (model: SessionModel): string[] => {
  const rows: string[] = [];
  const walk = (id: string, depth: number) => {
    const value = model.nodes.get(id);
    if (!value) return;
    rows.push(`${"  ".repeat(depth)}${value.kind}:${value.label}`);
    for (const child of value.childIds) walk(child, depth + 1);
  };
  for (const turn of model.orderedTurns()) for (const root of turn.rootIds) walk(root, 0);
  return rows;
};

describe("SessionModel tree", () => {
  it("hangs tool calls under the thought that preceded them, not in a flat list", () => {
    const model = createModel();
    startTurn(model, "t1");
    node(model, { id: "u1", turnId: "t1", kind: "userMessage", label: "YOU", body: "do it" });
    node(model, { id: "r1", turnId: "t1", kind: "reasoning", label: "THINKING", body: "plan" });
    node(model, { id: "c1", turnId: "t1", kind: "tool", label: "$ ls" });
    node(model, { id: "c2", turnId: "t1", kind: "tool", label: "$ cat" });
    node(model, { id: "a1", turnId: "t1", kind: "assistantMessage", label: "MODEL", body: "done" });

    expect(outline(model)).toEqual([
      "userMessage:YOU",
      "reasoning:THINKING",
      "  tool:$ ls",
      "  tool:$ cat",
      "assistantMessage:MODEL",
    ]);
  });

  it("hangs a tool's output under the tool the provider named as its parent", () => {
    const model = createModel();
    startTurn(model, "t1");
    node(model, { id: "c1", turnId: "t1", kind: "tool", label: "$ ls" });
    node(model, { id: "c1::out", parentId: "c1", turnId: "t1", kind: "toolOutput", label: "output", body: "a\nb" });

    expect(model.nodes.get("c1::out")?.parentId).toBe("c1");
    expect(model.nodes.get("c1")?.childIds).toEqual(["c1::out"]);
    expect(model.turns.get("t1")?.rootIds).toEqual(["c1"]);
  });

  it("nests a subagent's work inside the tool call that launched it", () => {
    const model = createModel();
    startTurn(model, "t1");
    node(model, { id: "task", turnId: "t1", kind: "tool", toolKind: "subagent", label: "agent Explore" });
    node(model, { id: "sub-think", parentId: "task", turnId: "t1", kind: "reasoning", label: "THINKING" });
    node(model, { id: "sub-tool", parentId: "task", turnId: "t1", kind: "tool", label: "$ rg" });

    expect(outline(model)).toEqual([
      "tool:agent Explore",
      "  reasoning:THINKING",
      "  tool:$ rg",
    ]);
  });

  it("adopts the optimistic prompt into the real turn instead of duplicating it", () => {
    const model = createModel();
    const id = model.addLocalPrompt("first request");
    expect(model.turnOrder).toHaveLength(1);

    startTurn(model, "turn-real");

    expect(model.turnOrder).toEqual(["turn-real"]);
    expect(model.nodes.get(id)?.turnId).toBe("turn-real");
    expect(model.turns.get("turn-real")?.rootIds).toEqual([id]);
  });

  it("keeps a streamed node and its persisted twin as one node when ids differ", () => {
    const model = createModel();
    startTurn(model, "t1");
    node(model, { id: "t1::item-0", turnId: "t1", kind: "assistantMessage", label: "MODEL", appendBody: "Hello" });
    node(model, { id: "t1::item-0", turnId: "t1", kind: "assistantMessage", appendBody: " world" });

    model.apply({
      type: "history",
      activeTurnId: null,
      turns: [
        {
          id: "t1",
          status: "complete",
          inputs: [
            { id: "persisted-abc", kind: "assistantMessage", label: "MODEL", body: "Hello world" },
          ],
        },
      ],
    });

    const assistants = [...model.nodes.values()].filter((value) => value.kind === "assistantMessage");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.body.toString()).toBe("Hello world");
    expect(model.node("persisted-abc")?.id).toBe("t1::item-0");
  });

  it("does not rewrite a streamed body with a shorter persisted copy", () => {
    const model = createModel();
    startTurn(model, "t1");
    node(model, { id: "t1::item-0", turnId: "t1", kind: "assistantMessage", appendBody: "abcdefghij" });
    const revBefore = model.nodes.get("t1::item-0")?.rev;

    model.apply({
      type: "history",
      turns: [
        { id: "t1", status: "running", inputs: [{ id: "t1::item-0", kind: "assistantMessage", body: "abcde" }] },
      ],
    });

    expect(model.nodes.get("t1::item-0")?.body.toString()).toBe("abcdefghij");
    expect(model.nodes.get("t1::item-0")?.rev).toBe(revBefore);
  });

  it("applies a plan rewrite of the same length, because steps change without growing", () => {
    const model = createModel();
    startTurn(model, "t1");
    const steps = (done: boolean) => [
      { step: "one", status: done ? ("completed" as const) : ("pending" as const) },
    ];
    model.apply({ type: "plan.updated", steps: steps(false), turnId: "t1" });
    model.apply({ type: "plan.updated", steps: steps(true), turnId: "t1" });

    const plan = model.nodes.get("plan:t1");
    expect(plan?.body.toString()).toContain("✓ one");
    expect(plan?.label).toBe("PLAN 1/1");
  });

  it("adds turns discovered only in a persisted read, in the order the read gave", () => {
    const model = createModel();
    startTurn(model, "t2");
    node(model, { id: "t2::a", turnId: "t2", kind: "userMessage", label: "YOU", body: "second" });

    model.apply({
      type: "history",
      activeTurnId: null,
      turns: [
        { id: "t1", status: "complete", inputs: [{ id: "t1::a", kind: "userMessage", label: "YOU", body: "first" }] },
        { id: "t2", status: "complete", inputs: [{ id: "t2::a", kind: "userMessage", label: "YOU", body: "second" }] },
      ],
    });

    expect(model.turnOrder).toEqual(["t1", "t2"]);
    expect(model.orderedTurns().map((turn) => turn.index)).toEqual([1, 2]);
  });

  it("clears the transcript when a resumed session replaces history", () => {
    const model = createModel();
    startTurn(model, "t1");
    node(model, { id: "old", turnId: "t1", kind: "userMessage", label: "YOU", body: "stale" });

    model.apply({
      type: "history",
      replace: true,
      turns: [{ id: "n1", status: "complete", inputs: [{ id: "new", kind: "userMessage", label: "YOU", body: "fresh" }] }],
    });

    expect(model.nodes.has("old")).toBe(false);
    expect(model.nodes.has("new")).toBe(true);
    expect(model.turnOrder).toEqual(["n1"]);
  });
});

describe("SessionModel memory bounds", () => {
  it("evicts old tool output before messages when the byte budget is exceeded", () => {
    const model = createModel({ retainedChars: 5_000 });
    startTurn(model, "t1");
    node(model, { id: "m1", turnId: "t1", kind: "assistantMessage", label: "MODEL", body: "keep me" });
    for (let index = 0; index < 12; index += 1) {
      node(model, { id: `c${index}`, turnId: "t1", kind: "tool", label: `$ run ${index}` });
      node(model, {
        id: `c${index}::out`,
        parentId: `c${index}`,
        turnId: "t1",
        kind: "toolOutput",
        label: "output",
        body: "x".repeat(2_000),
      });
    }

    expect(model.retainedChars).toBeLessThanOrEqual(5_000);
    expect(model.nodes.get("m1")?.body.toString()).toBe("keep me");
    expect(model.nodes.get("c0::out")?.body.toDisplayString()).toMatch(/elided/u);
    expect(model.nodes.get("c11::out")?.body.toString().length).toBeGreaterThan(0);
  });

  it("holds the budget even inside one runaway turn, keeping the newest output", () => {
    const model = createModel({ retainedChars: 2_000 });
    startTurn(model, "live");
    for (let index = 0; index < 20; index += 1) {
      node(model, {
        id: `o${index}`,
        turnId: "live",
        kind: "toolOutput",
        label: "output",
        body: "y".repeat(1_000),
      });
    }
    expect(model.retainedChars).toBeLessThanOrEqual(2_000);
    expect(model.nodes.get("o19")?.body.retainedLength).toBe(1_000);
    expect(model.nodes.get("o0")?.body.retainedLength).toBe(0);
    expect(model.nodes.size).toBe(20);
  });

  it("drops the oldest whole turns once the node cap is reached", () => {
    const model = createModel({ maxNodes: 20 });
    for (let turn = 0; turn < 30; turn += 1) {
      startTurn(model, `t${turn}`);
      node(model, { id: `t${turn}:u`, turnId: `t${turn}`, kind: "userMessage", label: "YOU", body: "hi" });
      node(model, { id: `t${turn}:a`, turnId: `t${turn}`, kind: "assistantMessage", label: "MODEL", body: "yo" });
    }
    expect(model.nodes.size).toBeLessThanOrEqual(20);
    expect(model.nodes.has("t0:u")).toBe(false);
    expect(model.nodes.has("t29:u")).toBe(true);
  });

  it("bounds warnings and skips consecutive duplicates", () => {
    const model = createModel({ maxWarnings: 3 });
    for (let index = 0; index < 10; index += 1) {
      model.apply({ type: "warning", message: `problem ${index}` });
    }
    model.apply({ type: "warning", message: "problem 9" });
    expect(model.warnings).toEqual(["problem 7", "problem 8", "problem 9"]);
  });

  it("streams a token in constant work regardless of transcript size", () => {
    const model = createModel();
    startTurn(model, "t1");
    for (let index = 0; index < 4_000; index += 1) {
      node(model, { id: `n${index}`, turnId: "t1", kind: "tool", label: `$ step ${index}` });
    }
    node(model, { id: "live", turnId: "t1", kind: "assistantMessage", label: "MODEL" });

    const started = performance.now();
    for (let index = 0; index < 5_000; index += 1) {
      node(model, { id: "live", turnId: "t1", kind: "assistantMessage", appendBody: "token " });
    }
    const elapsed = performance.now() - started;

    expect(model.nodes.get("live")?.body.sourceLength).toBe(30_000);
    // The array-copying reducer this replaced was quadratic here; the bound is
    // loose enough to survive a slow machine and tight enough to catch that.
    expect(elapsed).toBeLessThan(1_000);
  });
});

describe("SessionModel status", () => {
  it("tracks turn lifecycle and surfaces failures", () => {
    const model = createModel();
    startTurn(model, "t1");
    expect(model.turnStatus).toBe("running");
    expect(model.isBusy).toBe(true);

    model.apply({ type: "turn.completed", turnId: "t1", status: "failed", error: "sandbox denied" });

    expect(model.turnStatus).toBe("failed");
    expect(model.activeTurnId).toBeNull();
    expect(model.turns.get("t1")?.status).toBe("failed");
    expect(model.warnings).toContain("sandbox denied");
  });

  it("bumps the revision for anything a renderer must observe", () => {
    const model = createModel();
    const events: ProviderEvent[] = [
      { type: "token.updated", usage: { used: 10, contextWindow: 100 } },
      { type: "cost.updated", totalUsd: 0.5 },
      { type: "permissionMode.updated", mode: "acceptEdits" },
    ];
    for (const event of events) {
      const before = model.rev;
      model.apply(event);
      expect(model.rev).toBeGreaterThan(before);
    }
    expect(model.tokenUsage?.used).toBe(10);
    expect(model.totalCostUsd).toBe(0.5);
    expect(model.permissionMode).toBe("acceptEdits");
  });

  it("only bumps the transcript revision when the transcript changes", () => {
    const model = createModel();
    startTurn(model, "t1");
    node(model, { id: "a", turnId: "t1", kind: "assistantMessage", label: "MODEL", body: "text" });
    const before = model.transcriptRev;
    model.apply({ type: "token.updated", usage: { used: 1, contextWindow: 2 } });
    expect(model.transcriptRev).toBe(before);
    node(model, { id: "a", turnId: "t1", kind: "assistantMessage", appendBody: "!" });
    expect(model.transcriptRev).toBeGreaterThan(before);
  });
});
