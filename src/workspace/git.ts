import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { WorkspaceFile } from "../state/model.js";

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
    const root = await repositoryRoot(cwd);
    const { stdout } = await execFileAsync(
      "git",
      ["status", "--porcelain=v1", "--branch", "-z", "--untracked-files=all"],
      { cwd: root, encoding: "utf8", timeout: 3_000 },
    );
    return parseGitStatus(stdout);
  } catch {
    return { branch: "", files: [] };
  }
};

export const parseGitStatus = (output: string): WorkspaceSnapshot => {
  if (!output.trim()) return { branch: "", files: [] };
  // Porcelain -z puts the destination before a rename's old path.
  // Never interpret arrows, quotes, Unicode or newlines inside a literal name.
  const nul = output.includes("\0");
  const lines = output.split(nul ? "\0" : "\n").filter(Boolean);
  const header = lines[0]?.startsWith("## ") ? lines.shift()?.slice(3) ?? "" : "";
  const branch = header.replace(/^No commits yet on /, "").split("...")[0]?.split(" ")[0] ?? "";
  const files: WorkspaceFile[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const status = line.slice(0, 2);
    const raw = line.slice(3);
    const moved = /[RC]/.test(status);
    if (nul && moved) i++;
    const path = moved && !nul ? raw.split(" -> ").at(-1) ?? raw : raw;
    files.push({ status, path });
  }
  return { branch, files };
};

export const readWorkspaceDiff = async (
  cwd: string,
  file: WorkspaceFile,
): Promise<WorkspaceDiff> => {
  const root = await repositoryRoot(cwd);
  const chunks: string[] = [];
  const indexStatus = file.status[0] ?? " ";
  const worktreeStatus = file.status[1] ?? " ";
  if (indexStatus !== " " && indexStatus !== "?") {
    chunks.push(await gitOutput(root, ["--literal-pathspecs", "diff", "--no-ext-diff", "--cached", "--", file.path]));
  }
  if (worktreeStatus !== " " && worktreeStatus !== "?") {
    chunks.push(await gitOutput(root, ["--literal-pathspecs", "diff", "--no-ext-diff", "--", file.path]));
  }
  if (file.status === "??") {
    chunks.push(await gitOutput(root, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-index", "--", "/dev/null", file.path], [0, 1]));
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
  await gitOutput(await repositoryRoot(cwd), ["--literal-pathspecs", "add", "--", path]);
};

const hasCommit = async (cwd: string): Promise<boolean> =>
  Boolean((await gitOutput(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], [0, 1])).trim());

export const unstageWorkspaceFile = async (cwd: string, path: string): Promise<void> => {
  const root = await repositoryRoot(cwd);
  const operation = await hasCommit(root)
    ? ["restore", "--staged"]
    : ["rm", "--cached", "--ignore-unmatch"];
  await gitOutput(root, ["--literal-pathspecs", ...operation, "--", path]);
};

export const stageAllWorkspaceFiles = async (cwd: string): Promise<void> => {
  await gitOutput(await repositoryRoot(cwd), ["add", "-A"]);
};

export const unstageAllWorkspaceFiles = async (cwd: string): Promise<void> => {
  const root = await repositoryRoot(cwd);
  if (await hasCommit(root)) await gitOutput(root, ["restore", "--staged", ":/"]);
  else await gitOutput(root, ["rm", "-r", "--cached", "--ignore-unmatch", "--", ":/"]);
};

export const commitWorkspace = async (cwd: string, message: string): Promise<string> => {
  return gitOutput(await repositoryRoot(cwd), ["commit", "-m", message]);
};

// Status paths are relative to the repository root, even when the agent was
// launched inside a subdirectory. Interpret them at that same root.
const repositoryRoot = async (cwd: string): Promise<string> =>
  (await gitOutput(cwd, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");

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
