import { describe, expect, it } from "vitest";

import { createInitialState, reduceEvent } from "../src/state/reducer.js";
import { parseMouseInput } from "../src/ui/mouse.js";
import {
  parseSlashCommand,
  slashCompletion,
  slashSuggestions,
} from "../src/ui/commands.js";
import { terminalTitle, workspaceName } from "../src/ui/presentation.js";
import {
  buildTranscriptLines,
  transcriptToggleKeys,
  transcriptViewport,
  wrapText,
} from "../src/ui/transcript.js";

describe("cockpit presentation", () => {
  it("renders chronological turn cards with every layer expanded and reachable", () => {
    let state = createInitialState("/work/repo");
    state = reduceEvent(state, {
      type: "history.loaded",
      items: [
        {
          id: "user-1",
          turnId: "turn-1",
          type: "userMessage",
          content: [{ type: "text", text: "First request" }],
        },
        { id: "agent-1", turnId: "turn-1", type: "agentMessage", text: "First answer" },
        {
          id: "user-2",
          turnId: "turn-2",
          type: "userMessage",
          content: [{ type: "text", text: "Second request" }],
        },
        {
          id: "plan-2",
          turnId: "turn-2",
          type: "plan",
          text: "Persisted plan text remains in the plan layer.",
        },
        {
          id: "reason-2",
          turnId: "turn-2",
          type: "reasoning",
          summary: ["Reasoning stays complete."],
        },
        {
          id: "cmd-2",
          turnId: "turn-2",
          type: "commandExecution",
          command: "npm test",
          aggregatedOutput: `all output stays visible\nFINAL-MARKER`,
        },
        { id: "agent-2", turnId: "turn-2", type: "agentMessage", phase: "final_answer", text: "Second answer" },
      ],
    });
    state = reduceEvent(state, {
      type: "plan.updated",
      turnId: "turn-2",
      steps: [{ step: "Ship the layered view", status: "inProgress" }],
    });

    const lines = buildTranscriptLines(state, 42);
    const visibleIds = new Set<string>();
    const maxOffset = transcriptViewport(lines, 6, Number.MAX_SAFE_INTEGER).maxOffset;
    for (let offset = 0; offset <= maxOffset; offset += 1) {
      for (const line of transcriptViewport(lines, 6, offset).lines) visibleIds.add(line.id);
    }

    expect(lines.filter((line) => line.kind === "top").map((line) => line.cardId)).toEqual([
      "turn-1",
      "turn-2",
    ]);
    expect(transcriptToggleKeys(lines)).toEqual([
      "turn-1:prompt",
      "turn-1:messages",
      "turn-2:prompt",
      "turn-2:plan",
      "turn-2:reasoning",
      "turn-2:activity",
      "turn-2:messages",
    ]);
    expect(lines.some((line) => line.text.includes("FINAL-MARKER"))).toBe(true);
    expect(lines.some((line) => line.text.includes("Persisted plan text"))).toBe(true);
    expect(lines.some((line) => line.text.includes("…"))).toBe(false);
    expect(visibleIds).toEqual(new Set(lines.map((line) => line.id)));

    const collapsed = buildTranscriptLines(state, 42, new Set(["turn-2:activity"]));
    expect(collapsed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toggleKey: "turn-2:activity", text: expect.stringContaining("[+] ACTIVITY") }),
      ]),
    );
    expect(collapsed.some((line) => line.text.includes("FINAL-MARKER"))).toBe(false);
  });

  it("preserves message characters while wrapping instead of replacing them with ellipses", () => {
    const value = "  indented text with  double spaces and a-very-long-token";
    expect(wrapText(value, 12).join("")).toBe(value);
    expect(wrapText(value, 12).join("")).not.toContain("…");
  });

  it("puts the workspace and running state in the terminal title", () => {
    expect(workspaceName("C:\\Hub\\Projects\\kenshi-agent-env")).toBe("kenshi-agent-env");
    expect(terminalTitle("/work/kenshi-agent-env", "inProgress")).toBe(
      "kenshi-agent-env ● running — Agent Cockpit",
    );
    expect(terminalTitle("/work/kenshi-agent-env", "completed")).toContain("○ idle");
  });

  it("recognizes wheel and click coordinates before mouse input reaches the composer", () => {
    expect(parseMouseInput("[<64;80;12M")).toEqual({
      action: "wheel",
      wheel: "up",
      button: 0,
      x: 80,
      y: 12,
    });
    expect(parseMouseInput("\u001B[<65;80;12M")).toEqual({
      action: "wheel",
      wheel: "down",
      button: 1,
      x: 80,
      y: 12,
    });
    expect(parseMouseInput("[<0;120;7M")).toEqual({
      action: "press",
      wheel: null,
      button: 0,
      x: 120,
      y: 7,
    });
    expect(parseMouseInput("ordinary input")).toBeNull();
  });

  it("offers only executable cockpit commands and resolves aliases with arguments", () => {
    expect(slashSuggestions("/re").map((command) => command.name)).toEqual(["reasoning"]);
    expect(slashCompletion(slashSuggestions("/us")[0]!)).toBe("/usage");
    expect(parseSlashCommand("/effort HIGH")).toEqual({ name: "reasoning", argument: "HIGH" });
    expect(parseSlashCommand("/not-a-command")).toBeNull();
    expect(slashSuggestions("ordinary prompt")).toEqual([]);
  });
});
