import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { WorkspaceFile } from "../state/reducer.js";

const execFileAsync = promisify(execFile);

export interface WorkspaceSnapshot {
  branch: string;
  files: WorkspaceFile[];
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
    const rawStatus = line.slice(0, 2).trim();
    const rawPath = line.slice(3);
    const path = rawPath.includes(" -> ") ? rawPath.split(" -> ").at(-1) ?? rawPath : rawPath;
    return { status: rawStatus[0] ?? "?", path };
  });
  return { branch, files };
};
