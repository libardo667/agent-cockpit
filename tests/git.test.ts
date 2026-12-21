import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  stageAllWorkspaceFiles,
  unstageAllWorkspaceFiles,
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

it("stages only the exact selected filename, including git pathspec characters", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "cockpit-literal-"));
  try {
    await execFileAsync("git", ["init", "-q"], { cwd });
    const literal = "note[1].txt";
    for (const name of [literal, "note1.txt", "a -> b.txt", "ñ.txt"]) {
      await writeFile(join(cwd, name), "evidence\n");
    }
    const before = await readWorkspaceSnapshot(cwd);
    expect(before.files.map((file) => file.path)).toEqual(expect.arrayContaining(["a -> b.txt", "ñ.txt"]));
    await stageWorkspaceFile(cwd, literal);
    expect((await execFileAsync("git", ["ls-files", "-z"], { cwd })).stdout).toBe(literal + "\0");
    await unstageWorkspaceFile(cwd, literal);
    expect(await readWorkspaceSnapshot(cwd)).toEqual(before);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});


it("uses root-relative porcelain paths for diffs, stage and commit from a subdirectory", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "cockpit-subdir-"));
  try {
    await execFileAsync("git", ["init", "-q"], { cwd });
    await execFileAsync("git", ["config", "user.name", "Fixture"], { cwd });
    await execFileAsync("git", ["config", "user.email", "fixture@example.invalid"], { cwd });
    const sub = join(cwd, "sub");
    await mkdir(sub);
    await writeFile(join(cwd, "note.txt"), "root fixture\n");
    await writeFile(join(sub, "note.txt"), "sub fixture\n");
    const status = await readWorkspaceSnapshot(sub);
    expect(status.files.map((file) => file.path)).toEqual(["note.txt", "sub/note.txt"]);
    expect((await readWorkspaceDiff(sub, status.files[0]!)).text).toContain("+root fixture");
    await stageWorkspaceFile(sub, "note.txt");
    expect((await execFileAsync("git", ["ls-files", "-z"], { cwd })).stdout).toBe("note.txt\0");
    await unstageWorkspaceFile(sub, "note.txt");
    expect(await readWorkspaceSnapshot(sub)).toEqual(status);
    await stageAllWorkspaceFiles(sub);
    expect((await readWorkspaceSnapshot(sub)).files.every((file) => file.status === "A ")).toBe(true);
    await unstageAllWorkspaceFiles(sub);
    expect(await readWorkspaceSnapshot(sub)).toEqual(status);
    await stageAllWorkspaceFiles(sub);
    await commitWorkspace(sub, "both notes");
    expect((await readWorkspaceSnapshot(sub)).files).toEqual([]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
