import { describe, expect, it } from "vitest";

import { createInitialState, reduceEvent } from "../src/state/reducer.js";

describe("cockpit state reducer", () => {
  it("keeps plan, command, approval, diff, and terminal evidence coherent", () => {
    let state = createInitialState("/work/repo");

    state = reduceEvent(state, {
      type: "session.ready",
      threadId: "thread-1",
      model: "test-model",
      cwd: "/work/repo",
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      reasoningEffort: "medium",
    });
    state = reduceEvent(state, { type: "turn.started", turnId: "turn-1" });
    state = reduceEvent(state, {
      type: "plan.updated",
      steps: [
        { step: "Inspect", status: "completed" },
        { step: "Implement", status: "inProgress" },
      ],
    });
    state = reduceEvent(state, {
      type: "item.started",
      item: {
        id: "cmd-1",
        turnId: "turn-1",
        type: "commandExecution",
        command: "npm test",
        cwd: "/work/repo",
        status: "inProgress",
      },
    });
    state = reduceEvent(state, {
      type: "item.output",
      itemId: "cmd-1",
      delta: "12 tests passed\n",
    });
    state = reduceEvent(state, {
      type: "request.received",
      request: {
        id: 8,
        kind: "commandApproval",
        title: "Run command",
        detail: "npm test",
        raw: {},
      },
    });

    expect(state.pendingRequests).toHaveLength(1);
    expect(state.activities[0]).toMatchObject({
      id: "turn-1::cmd-1",
      status: "inProgress",
      output: "12 tests passed\n",
    });

    state = reduceEvent(state, { type: "request.resolved", requestId: 8 });
    state = reduceEvent(state, {
      type: "diff.updated",
      diff: [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1 +1,2 @@",
        "-old",
        "+new",
        "+line",
      ].join("\n"),
    });
    state = reduceEvent(state, {
      type: "item.completed",
      item: {
        id: "cmd-1",
        turnId: "turn-1",
        type: "commandExecution",
        command: "npm test",
        cwd: "/work/repo",
        status: "completed",
        exitCode: 0,
        durationMs: 1234,
        aggregatedOutput: "12 tests passed\n",
      },
    });
    state = reduceEvent(state, { type: "turn.completed", turnId: "turn-1", status: "completed" });

    expect(state.pendingRequests).toHaveLength(0);
    expect(state.diff).toEqual({
      raw: expect.any(String),
      files: ["src/a.ts"],
      additions: 2,
      deletions: 1,
    });
    expect(state.activities[0]).toMatchObject({
      status: "completed",
      exitCode: 0,
      durationMs: 1234,
    });
    expect(state.turnStatus).toBe("completed");
    expect(state.activeTurnId).toBeNull();
  });

  it("records a completed item even if its start event was missed", () => {
    const state = reduceEvent(createInitialState("/work/repo"), {
      type: "item.completed",
      item: {
        id: "edit-1",
        type: "fileChange",
        status: "completed",
        changes: [{ path: "/work/repo/src/a.ts", kind: "update" }],
      },
    });

    expect(state.activities).toEqual([
      expect.objectContaining({ id: "edit-1", kind: "file", status: "completed" }),
    ]);
  });

  it("retains streamed command output when completion omits aggregated output", () => {
    let state = reduceEvent(createInitialState("/work/repo"), {
      type: "item.started",
      turnId: "turn-command",
      item: {
        id: "command-1",
        type: "commandExecution",
        command: "npm test",
        status: "inProgress",
      },
    });
    state = reduceEvent(state, {
      type: "item.output",
      turnId: "turn-command",
      itemId: "command-1",
      delta: "tests passed\n",
    });
    state = reduceEvent(state, {
      type: "item.completed",
      turnId: "turn-command",
      item: {
        id: "command-1",
        type: "commandExecution",
        command: "npm test",
        status: "completed",
      },
    });

    expect(state.activities[0]).toMatchObject({
      id: "turn-command::command-1",
      status: "completed",
      output: "tests passed\n",
    });
  });

  it("keeps a streaming plan in its turn and treats the completed text as authoritative", () => {
    let state = reduceEvent(createInitialState("/work/repo"), {
      type: "item.started",
      turnId: "turn-plan",
      item: { id: "plan-1", turnId: "turn-plan", type: "plan", text: "" },
    });
    state = reduceEvent(state, {
      type: "plan.delta",
      itemId: "plan-1",
      turnId: "turn-plan",
      delta: "Draft plan with extra words",
    });
    state = reduceEvent(state, {
      type: "item.completed",
      turnId: "turn-plan",
      item: { id: "plan-1", turnId: "turn-plan", type: "plan", text: "Final plan" },
    });

    expect(state.activities).toEqual([
      expect.objectContaining({
        id: "turn-plan::plan-1",
        turnId: "turn-plan",
        kind: "plan",
        output: "Final plan",
      }),
    ]);
  });

  it("preserves reasoning summary part boundaries instead of stitching headings together", () => {
    let state = reduceEvent(createInitialState("/work/repo"), {
      type: "item.started",
      turnId: "turn-reasoning",
      item: { id: "reason-1", turnId: "turn-reasoning", type: "reasoning", summary: [] },
    });
    state = reduceEvent(state, {
      type: "reasoning.delta",
      itemId: "reason-1",
      turnId: "turn-reasoning",
      delta: "Do xyz",
    });
    state = reduceEvent(state, {
      type: "reasoning.part",
      itemId: "reason-1",
      turnId: "turn-reasoning",
    });
    state = reduceEvent(state, {
      type: "reasoning.delta",
      itemId: "reason-1",
      turnId: "turn-reasoning",
      delta: "Do abc",
    });

    expect(state.activities[0]?.output).toBe("Do xyz\n\nDo abc");

    state = reduceEvent(state, {
      type: "item.completed",
      turnId: "turn-reasoning",
      item: {
        id: "reason-1",
        turnId: "turn-reasoning",
        type: "reasoning",
        summary: ["Do xyz", "Do abc", "Do jkl"],
      },
    });
    expect(state.activities[0]?.detail).toBe("Do xyz\n\nDo abc\n\nDo jkl");
  });

  it("replaces the prior session with resumed user and agent history", () => {
    let state = createInitialState("/work/first");
    state = reduceEvent(state, {
      type: "message.delta",
      itemId: "old-agent",
      delta: "Old session",
    });
    state = reduceEvent(state, {
      type: "session.ready",
      threadId: "thread-2",
      model: "test-model",
      cwd: "/work/other",
      approvalPolicy: "on-request",
      sandbox: "workspaceWrite",
      reasoningEffort: "medium",
      transport: "shared",
    });
    state = reduceEvent(state, {
      type: "history.loaded",
      items: [
        {
          id: "user-2",
          turnId: "turn-old",
          type: "userMessage",
          content: [{ type: "text", text: "The complete user message" }],
        },
        { id: "agent-2", turnId: "turn-old", type: "agentMessage", text: "The complete response" },
      ],
    });

    expect(state.cwd).toBe("/work/other");
    expect(state.transport).toBe("shared");
    expect(state.messages).toEqual([
      { id: "turn-old::user-2", turnId: "turn-old", role: "user", text: "The complete user message" },
      { id: "turn-old::agent-2", turnId: "turn-old", role: "assistant", text: "The complete response" },
    ]);
    expect(state.turnOrder).toEqual(["turn-old"]);
  });

  it("merges phone-authored messages and missed items in server chronology", () => {
    let state = createInitialState("/work/repo");
    state = reduceEvent(state, {
      type: "session.ready",
      threadId: "thread-1",
      model: "test-model",
      cwd: "/work/repo",
      approvalPolicy: "never",
      sandbox: "workspaceWrite",
      reasoningEffort: "medium",
      transport: "shared",
    });
    state = reduceEvent(state, { type: "turn.started", turnId: "turn-2" });
    state = reduceEvent(state, {
      type: "item.started",
      turnId: "turn-2",
      item: {
        id: "phone-user",
        turnId: "turn-2",
        type: "userMessage",
        content: [{ type: "text", text: "Sent from the phone" }],
      },
    });
    state = reduceEvent(state, {
      type: "message.delta",
      itemId: "phone-agent",
      turnId: "turn-2",
      delta: "A newer streamed response",
    });
    state = reduceEvent(state, {
      type: "history.synced",
      items: [
        {
          id: "older-user",
          turnId: "turn-1",
          type: "userMessage",
          content: [{ type: "text", text: "Earlier request" }],
        },
        { id: "older-agent", turnId: "turn-1", type: "agentMessage", text: "Earlier answer" },
        {
          id: "phone-user",
          turnId: "turn-2",
          type: "userMessage",
          content: [{ type: "text", text: "Sent from the phone" }],
        },
        {
          id: "phone-commentary",
          turnId: "turn-2",
          type: "agentMessage",
          phase: "commentary",
          text: "Earlier working update",
        },
        {
          id: "phone-agent",
          turnId: "turn-2",
          type: "agentMessage",
          status: "inProgress",
          text: "A newer streamed",
        },
      ],
      activeTurnId: "turn-2",
      status: "inProgress",
      syncedAt: 1234,
    });

    expect(state.messages.filter((message) => message.id === "turn-2::phone-user")).toHaveLength(1);
    expect(state.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "turn-1::older-user", turnId: "turn-1" }),
        expect.objectContaining({ id: "turn-2::phone-user", turnId: "turn-2" }),
      ]),
    );
    expect(state.turnOrder).toEqual(["turn-1", "turn-2"]);
    expect(
      state.messages
        .filter((message) => message.turnId === "turn-2" && message.role === "assistant")
        .map((message) => message.id),
    ).toEqual(["turn-2::phone-commentary", "turn-2::phone-agent"]);
    expect(state.messages.find((message) => message.id === "turn-2::phone-agent")?.text).toBe(
      "A newer streamed response",
    );
    expect(state.transcriptEntries.map((entry) => entry.id)).toEqual([
      "message:turn-1::older-user",
      "message:turn-1::older-agent",
      "message:turn-2::phone-user",
      "message:turn-2::phone-commentary",
      "message:turn-2::phone-agent",
    ]);
    expect(state.lastSyncedAt).toBe(1234);
  });

  it("keeps the live effort choices and account usage snapshot available to the UI", () => {
    let state = createInitialState("/work/repo");
    state = reduceEvent(state, {
      type: "effort.options",
      options: [
        { value: "medium", description: "Balanced" },
        { value: "high", description: "Deeper reasoning" },
      ],
    });
    state = reduceEvent(state, {
      type: "settings.updated",
      model: "test-model",
      reasoningEffort: "high",
    });
    state = reduceEvent(state, {
      type: "rateLimits.updated",
      rateLimits: {
        limitId: "codex",
        limitName: "Codex",
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 2_000_000_000 },
        secondary: { usedPercent: 60, windowDurationMins: 10_080, resetsAt: 2_000_500_000 },
        planType: "plus",
      },
    });

    expect(state.reasoningEffort).toBe("high");
    expect(state.reasoningEffortOptions.map((option) => option.value)).toEqual(["medium", "high"]);
    expect(state.rateLimits?.primary).toEqual(
      expect.objectContaining({ usedPercent: 25, windowDurationMins: 300 }),
    );
  });

  it("keeps live output between its command and later model response during persisted sync", () => {
    let state = reduceEvent(createInitialState("/work/repo"), {
      type: "turn.started",
      turnId: "turn-live",
    });
    state = reduceEvent(state, {
      type: "item.started",
      turnId: "turn-live",
      item: {
        id: "command-live",
        type: "commandExecution",
        command: "npm test",
        status: "inProgress",
      },
    });
    state = reduceEvent(state, {
      type: "item.output",
      turnId: "turn-live",
      itemId: "command-live",
      delta: "partial output",
    });
    state = reduceEvent(state, {
      type: "message.delta",
      turnId: "turn-live",
      itemId: "working-live",
      phase: "commentary",
      delta: "Tests are still running.",
    });
    state = reduceEvent(state, {
      type: "history.synced",
      items: [
        {
          id: "older-user",
          turnId: "turn-older",
          type: "userMessage",
          content: [{ type: "text", text: "Earlier request" }],
        },
        {
          id: "command-live",
          turnId: "turn-live",
          type: "commandExecution",
          command: "npm test",
          status: "inProgress",
        },
        {
          id: "working-live",
          turnId: "turn-live",
          type: "agentMessage",
          phase: "commentary",
          status: "inProgress",
          text: "Tests are still running.",
        },
      ],
      activeTurnId: "turn-live",
      status: "inProgress",
      syncedAt: 5_000,
    });

    expect(state.transcriptEntries.map((entry) => entry.id)).toEqual([
      "message:turn-older::older-user",
      "activity:turn-live::command-live",
      "activity-output:turn-live::command-live",
      "message:turn-live::working-live",
    ]);
  });

  it("scopes resume item ids by turn and coalesces their persisted sync aliases", () => {
    let state = reduceEvent(createInitialState("/work/repo"), {
      type: "history.loaded",
      items: [
        {
          id: "item-1",
          turnId: "turn-old",
          type: "userMessage",
          content: [{ type: "text", text: "Please continue" }],
        },
        {
          id: "item-2",
          turnId: "turn-old",
          type: "agentMessage",
          phase: "commentary",
          text: "Earlier response",
        },
        {
          id: "item-1",
          turnId: "turn-new",
          type: "userMessage",
          content: [{ type: "text", text: "Please continue" }],
        },
        {
          id: "item-2",
          turnId: "turn-new",
          type: "agentMessage",
          phase: "commentary",
          text: "Current response",
        },
        {
          id: "item-3",
          turnId: "turn-new",
          type: "reasoning",
          summary: ["Inspect current state"],
        },
      ],
    });
    state = reduceEvent(state, {
      type: "history.synced",
      items: [
        {
          id: "item-100",
          turnId: "turn-old",
          type: "userMessage",
          content: [{ type: "text", text: "Please continue" }],
        },
        {
          id: "item-101",
          turnId: "turn-old",
          type: "agentMessage",
          phase: "commentary",
          text: "Earlier response",
        },
        {
          id: "item-102",
          turnId: "turn-new",
          type: "userMessage",
          content: [{ type: "text", text: "Please continue" }],
        },
        {
          id: "item-103",
          turnId: "turn-new",
          type: "agentMessage",
          phase: "commentary",
          text: "Current response",
        },
        {
          id: "item-104",
          turnId: "turn-new",
          type: "reasoning",
          summary: ["Inspect current state"],
        },
      ],
      activeTurnId: "turn-new",
      status: "inProgress",
      syncedAt: 6_000,
    });

    expect(state.messages.map((message) => [message.turnId, message.role, message.text])).toEqual([
      ["turn-old", "user", "Please continue"],
      ["turn-old", "assistant", "Earlier response"],
      ["turn-new", "user", "Please continue"],
      ["turn-new", "assistant", "Current response"],
    ]);
    expect(
      state.activities.filter((activity) => activity.kind === "reasoning").map((activity) => [activity.turnId, activity.detail]),
    ).toEqual([["turn-new", "Inspect current state"]]);
    expect(state.transcriptEntries.filter((entry) => entry.kind === "message")).toHaveLength(4);
    expect(state.transcriptEntries.filter((entry) => entry.kind === "reasoning")).toHaveLength(1);

    state = reduceEvent(state, {
      type: "message.delta",
      itemId: "item-2",
      turnId: "turn-new",
      phase: "commentary",
      delta: " and continuing",
    });
    expect(
      state.messages.filter(
        (message) => message.turnId === "turn-new" && message.role === "assistant",
      ),
    ).toEqual([
      expect.objectContaining({
        id: "turn-new::item-103",
        text: "Current response and continuing",
      }),
    ]);
  });
});
