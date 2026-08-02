import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import {
  commitWorkspace,
  parseGitStatus,
  readWorkspaceDiff,
  readWorkspaceSnapshot,
  stageWorkspaceFile,
  unstageWorkspaceFile,
} from "../src/workspace/git.js";

const execFileAsync = promisify(execFile);

describe("parseGitStatus", () => {
  it("extracts branch and preserves every changed path", () => {
    expect(
      parseGitStatus(
        [
          "## feature/tui...origin/feature/tui [ahead 2]",
          " M src/app.tsx",
          "A  src/new file.ts",
          "R  src/old.ts -> src/new.ts",
          "?? notes.md",
        ].join("\n"),
      ),
    ).toEqual({
      branch: "feature/tui",
      files: [
        { status: " M", path: "src/app.tsx" },
        { status: "A ", path: "src/new file.ts" },
        { status: "R ", path: "src/new.ts" },
        { status: "??", path: "notes.md" },
      ],
    });
  });

  it("fails closed to an empty snapshot outside a repository", () => {
    expect(parseGitStatus("")).toEqual({ branch: "", files: [] });
  });

  it("reads a full file diff and supports stage, unstage, and commit actions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-cockpit-git-"));
    try {
      await execFileAsync("git", ["init", "-q"], { cwd: directory });
      await execFileAsync("git", ["config", "user.name", "Agent Cockpit Test"], { cwd: directory });
      await execFileAsync("git", ["config", "user.email", "cockpit@example.invalid"], { cwd: directory });
      await writeFile(join(directory, "note.txt"), "before\n", "utf8");
      await execFileAsync("git", ["add", "note.txt"], { cwd: directory });
      await execFileAsync("git", ["commit", "-qm", "baseline"], { cwd: directory });
      await writeFile(join(directory, "note.txt"), "before\nafter\n", "utf8");

      let snapshot = await readWorkspaceSnapshot(directory);
      expect(snapshot.files).toEqual([{ status: " M", path: "note.txt" }]);
      const diff = await readWorkspaceDiff(directory, snapshot.files[0]!);
      expect(diff).toMatchObject({ path: "note.txt", additions: 1, deletions: 0 });
      expect(diff.text).toContain("+after");

      await stageWorkspaceFile(directory, "note.txt");
      snapshot = await readWorkspaceSnapshot(directory);
      expect(snapshot.files).toEqual([{ status: "M ", path: "note.txt" }]);

      await unstageWorkspaceFile(directory, "note.txt");
      snapshot = await readWorkspaceSnapshot(directory);
      expect(snapshot.files).toEqual([{ status: " M", path: "note.txt" }]);

      await stageWorkspaceFile(directory, "note.txt");
      await commitWorkspace(directory, "update note");
      expect((await readWorkspaceSnapshot(directory)).files).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
