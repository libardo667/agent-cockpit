import { describe, expect, it } from "vitest";

import { terminalTitle, workspaceName } from "../src/ui/presentation.js";
import { parseMouseInput } from "../src/ui/mouse.js";
import { buildTranscriptLines, transcriptViewport } from "../src/ui/transcript.js";

describe("cockpit presentation", () => {
  it("keeps every message character reachable through the transcript viewport", () => {
    const marker = "FINAL-MARKER";
    const lines = buildTranscriptLines(
      [
        { id: "user", role: "user", text: "A user question with its own card" },
        {
          id: "agent",
          role: "assistant",
          phase: "commentary",
          text: `${"A deliberately long answer. ".repeat(12)}${marker}`,
        },
      ],
      32,
    );
    const visibleIds = new Set<string>();
    const maxOffset = transcriptViewport(lines, 5, Number.MAX_SAFE_INTEGER).maxOffset;
    for (let offset = 0; offset <= maxOffset; offset += 1) {
      for (const line of transcriptViewport(lines, 5, offset).lines) visibleIds.add(line.id);
    }

    expect(lines.some((line) => line.text.includes(marker))).toBe(true);
    expect(lines.some((line) => line.text.includes("…"))).toBe(false);
    expect(visibleIds).toEqual(new Set(lines.map((line) => line.id)));
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "user", kind: "top", text: expect.stringContaining("YOU") }),
        expect.objectContaining({
          role: "assistant",
          kind: "top",
          text: expect.stringContaining("CODEX · WORKING"),
        }),
      ]),
    );

    const cards = buildTranscriptLines(
      [
        { id: "first", role: "user", text: "First complete card" },
        { id: "second", role: "assistant", text: "Second complete card" },
      ],
      32,
    );
    const latestPage = transcriptViewport(cards, 3, 0);
    expect(latestPage.lines.map((line) => line.messageId)).toEqual([
      "second",
      "second",
      "second",
    ]);
    expect(latestPage.lines[0]?.kind).toBe("top");
    expect(latestPage.lines.at(-1)?.kind).toBe("bottom");
    expect(transcriptViewport(cards, 3, 1).start).toBe(latestPage.start - 1);
  });

  it("puts the workspace and running state in the terminal title", () => {
    expect(workspaceName("C:\\Hub\\Projects\\kenshi-agent-env")).toBe("kenshi-agent-env");
    expect(terminalTitle("/work/kenshi-agent-env", "inProgress")).toBe(
      "kenshi-agent-env ● running — Agent Cockpit",
    );
    expect(terminalTitle("/work/kenshi-agent-env", "completed")).toContain("○ idle");
  });

  it("recognizes SGR mouse wheel input before it can enter the composer", () => {
    expect(parseMouseInput("[<64;80;12M")).toEqual({ wheel: "up" });
    expect(parseMouseInput("\u001B[<65;80;12M")).toEqual({ wheel: "down" });
    expect(parseMouseInput("[<0;80;12M")).toEqual({ wheel: null });
    expect(parseMouseInput("ordinary input")).toBeNull();
  });
});
