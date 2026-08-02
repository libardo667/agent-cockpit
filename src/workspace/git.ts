import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { WorkspaceFile } from "../state/reducer.js";

const execFileAsync = promisify(execFile);

export interface WorkspaceSnapshot {
  branch: string;
  files: WorkspaceFile[];
}

export interface WorkspaceDiff {
  path: string;
  text: string;
  additions: number;
  deletions: number;
}

export const readWorkspaceSnapshot = async (cwd: string): Promise<WorkspaceSnapshot> => {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["status", "--porcelain=v1", "--branch", "--untracked-files=normal"],
      { cwd, encoding: "utf8", timeout: 3_000 },
    );
    return parseGitStatus(stdout);
  } catch {
    return { branch: "", files: [] };
  }
};

export const parseGitStatus = (output: string): WorkspaceSnapshot => {
  if (!output.trim()) return { branch: "", files: [] };
  const lines = output.split("\n").filter(Boolean);
  const header = lines[0]?.startsWith("## ") ? lines.shift()?.slice(3) ?? "" : "";
  const branch = header.replace(/^No commits yet on /, "").split("...")[0]?.split(" ")[0] ?? "";
  const files = lines.map((line) => {
    const rawStatus = line.slice(0, 2);
    const rawPath = line.slice(3);
    const path = rawPath.includes(" -> ") ? rawPath.split(" -> ").at(-1) ?? rawPath : rawPath;
    return { status: rawStatus, path };
  });
  return { branch, files };
};

export const readWorkspaceDiff = async (
  cwd: string,
  file: WorkspaceFile,
): Promise<WorkspaceDiff> => {
  const chunks: string[] = [];
  const indexStatus = file.status[0] ?? " ";
  const worktreeStatus = file.status[1] ?? " ";
  if (indexStatus !== " " && indexStatus !== "?") {
    chunks.push(await gitOutput(cwd, ["diff", "--no-ext-diff", "--cached", "--", file.path]));
  }
  if (worktreeStatus !== " " && worktreeStatus !== "?") {
    chunks.push(await gitOutput(cwd, ["diff", "--no-ext-diff", "--", file.path]));
  }
  if (file.status === "??") {
    chunks.push(await gitOutput(cwd, ["diff", "--no-ext-diff", "--no-index", "--", "/dev/null", file.path], [0, 1]));
  }
  const text = chunks.filter(Boolean).join("\n");
  let additions = 0;
  let deletions = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { path: file.path, text: text || "No textual diff for this path.", additions, deletions };
};

export const stageWorkspaceFile = async (cwd: string, path: string): Promise<void> => {
  await gitOutput(cwd, ["add", "--", path]);
};

export const unstageWorkspaceFile = async (cwd: string, path: string): Promise<void> => {
  try {
    await gitOutput(cwd, ["restore", "--staged", "--", path]);
  } catch {
    await gitOutput(cwd, ["rm", "--cached", "--ignore-unmatch", "--", path]);
  }
};

export const stageAllWorkspaceFiles = async (cwd: string): Promise<void> => {
  await gitOutput(cwd, ["add", "-A"]);
};

export const unstageAllWorkspaceFiles = async (cwd: string): Promise<void> => {
  try {
    await gitOutput(cwd, ["restore", "--staged", ":/"]);
  } catch {
    await gitOutput(cwd, ["rm", "-r", "--cached", "--ignore-unmatch", "--", "."]);
  }
};

export const commitWorkspace = async (cwd: string, message: string): Promise<string> => {
  return gitOutput(cwd, ["commit", "-m", message]);
};

const gitOutput = async (
  cwd: string,
  args: string[],
  acceptedExitCodes: number[] = [0],
): Promise<string> => {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
    if (typeof failure.code === "number" && acceptedExitCodes.includes(failure.code)) {
      return failure.stdout ?? "";
    }
    throw new Error((failure.stderr || failure.message).trim());
  }
};
