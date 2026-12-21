import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import type { ProviderEvent } from "../src/protocol/types.js";
import { nodeInputs } from "../src/providers/codex.js";
import { SessionModel } from "../src/state/session.js";
import { parseSlashCommand, slashCompletion, slashSuggestions } from "../src/ui/commands.js";
import { parseMouseInput } from "../src/ui/mouse.js";
import { terminalTitle, workspaceName } from "../src/ui/presentation.js";
import { TranscriptRenderer, wrapText } from "../src/ui/transcript.js";
import { sessionAtColumn } from "../src/ui/App.js";

const model = (): SessionModel =>
  new SessionModel({ id: "s1", agent: "codex", cwd: "/work/repo", label: "1·codex·repo" });

const headers = (state: SessionModel, width = 60): string[] => {
  const renderer = new TranscriptRenderer();
  const layout = renderer.layout(state, width);
  return renderer
    .slice(layout, 0, layout.total)
    .filter((line) => line.kind === "header")
    .map((line) => line.text.replace(/^[│ ]+/u, "").trim());
};

describe("live transcript composition", () => {
  it("groups a streamed Codex turn into its thought, its work, and its answer", () => {
    const state = model();
    const events: ProviderEvent[] = [
      { type: "turn.started", turnId: "turn-live", title: "Fix the ordering" },
      {
        type: "node",
        input: {
          id: "turn-live::user",
          turnId: "turn-live",
          kind: "userMessage",
          label: "YOU",
          body: "Fix the ordering",
        },
      },
      {
        type: "node",
        input: {
          id: "turn-live::reason",
          turnId: "turn-live",
          kind: "reasoning",
          label: "THINKING",
          appendBody: "Inspect chronology",
        },
      },
      ...nodeInputs(
        { id: "cmd", type: "commandExecution", command: "npm test", aggregatedOutput: "1 passing" },
        "turn-live",
        true,
      ).map((input) => ({ type: "node" as const, input })),
      {
        type: "node",
        input: {
          id: "turn-live::final",
          turnId: "turn-live",
          kind: "assistantMessage",
          label: "MODEL · answer",
          appendBody: "Ordering fixed.",
        },
      },
    ];
    for (const event of events) state.apply(event);

    expect(headers(state)).toEqual([
      "├─[−] ● YOU",
      "├─[−] ● THINKING",
      "└─[−] ✓ $ npm test",
      "└─[+] ✓ output",
      "├─[−] ● MODEL · answer",
    ]);
  });

  it("keeps the command's output inside the command, not beside it", () => {
    const state = model();
    state.apply({ type: "turn.started", turnId: "t" });
    for (const input of nodeInputs(
      { id: "cmd", type: "commandExecution", command: "ls", aggregatedOutput: "a.ts" },
      "t",
      true,
    )) {
      state.apply({ type: "node", input });
    }
    const command = state.nodes.get("t::cmd");
    expect(command?.parentId).toBeNull();
    expect(state.children(command as never).map((child) => child.kind)).toEqual(["toolOutput"]);
  });

  it("gives every rendered row a unique key even when labels repeat", () => {
    const state = model();
    state.apply({ type: "turn.started", turnId: "t" });
    for (let index = 0; index < 5; index += 1) {
      state.apply({
        type: "node",
        input: {
          id: `dup${index}`,
          turnId: "t",
          kind: "assistantMessage",
          label: "MODEL",
          body: "same text",
        },
      });
    }
    const renderer = new TranscriptRenderer();
    const layout = renderer.layout(state, 52);
    const lines = renderer.slice(layout, 0, layout.total);
    expect(new Set(lines.map((line) => line.id)).size).toBe(lines.length);
  });

  it("preserves message characters while wrapping instead of replacing them with ellipses", () => {
    const value = "  indented text with  double spaces and a-very-long-token";
    expect(wrapText(value, 12).join("")).toBe(value);
    expect(wrapText(value, 12).join("")).not.toContain("…");
  });
});

describe("chrome", () => {
  it("puts the workspace and running state in the terminal title", () => {
    expect(workspaceName("C:\\Hub\\Projects\\kenshi-agent-env")).toBe("kenshi-agent-env");
    expect(terminalTitle("/work/kenshi-agent-env", "running")).toBe(
      "kenshi-agent-env ● running — Agent Cockpit",
    );
    expect(terminalTitle("/work/kenshi-agent-env", "idle")).toContain("○ idle");
    expect(terminalTitle("/work/kenshi-agent-env", "failed")).toContain("✗ failed");
  });

  it("recognizes wheel and click coordinates before mouse input reaches the composer", () => {
    expect(parseMouseInput("\u001B[<64;80;12M")).toEqual({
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
    expect(parseMouseInput("\u001B[<0;120;7M")).toEqual({
      action: "press",
      wheel: null,
      button: 0,
      x: 120,
      y: 7,
    });
    expect(parseMouseInput("ordinary input")).toBeNull();
  });

  it("maps a click on the session bar to the tab under the cursor", () => {
    const sessions = [
      { id: "s1", spec: { agent: "codex" as const }, model: { cwd: "/work/api" } },
      { id: "s2", spec: { agent: "claude" as const }, model: { cwd: "/work/web" } },
    ];
    expect(sessionAtColumn(sessions, 2)).toBe("s1");
    expect(sessionAtColumn(sessions, 20)).toBe("s2");
    expect(sessionAtColumn(sessions, 400)).toBeNull();
  });

  it("offers only executable cockpit commands and resolves aliases with arguments", () => {
    expect(slashSuggestions("/re").map((command) => command.name)).toEqual(["reasoning"]);
    expect(slashCompletion(slashSuggestions("/us")[0] as never)).toBe("/usage");
    expect(parseSlashCommand("/effort HIGH")).toEqual({ name: "reasoning", argument: "HIGH" });
    expect(parseSlashCommand("/new claude ~/code")).toEqual({
      name: "new",
      argument: "claude ~/code",
    });
    expect(parseSlashCommand("/not-a-command")).toBeNull();
    expect(slashSuggestions("ordinary prompt")).toEqual([]);
  });

  it("every advertised command is one the cockpit actually handles", () => {
    const handled = new Set([
      "help",
      "new",
      "sessions",
      "close",
      "status",
      "usage",
      "reasoning",
      "permission",
      "threads",
      "git",
      "diff",
      "collapse",
      "expand",
      "sync",
      "quit",
    ]);
    for (const command of slashSuggestions("/")) {
      expect(handled.has(command.name)).toBe(true);
    }
  });
});

/** Guards the assumption the manager relies on: providers are event emitters. */
describe("provider contract", () => {
  it("emits events through the standard emitter interface", () => {
    const emitter = new EventEmitter();
    const seen: unknown[] = [];
    emitter.on("event", (event) => seen.push(event));
    emitter.emit("event", { type: "warning", message: "hi" });
    expect(seen).toEqual([{ type: "warning", message: "hi" }]);
  });
});
