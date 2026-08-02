import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { JsonRpcConnection } from "./json-rpc.js";
import type { RpcTransport } from "./types.js";
import { WebSocketRpcConnection } from "./websocket-rpc.js";

const execFileAsync = promisify(execFile);

export interface CodexProcessTransport {
  rpc: RpcTransport;
  kind: "shared" | "private";
  child?: ChildProcessWithoutNullStreams;
  stop(): void;
}

export type CodexTransportMode = "auto" | "shared" | "private";

interface DaemonVersion {
  status?: string;
  cliVersion?: string;
  appServerVersion?: string;
  socketPath?: string;
}

export const startCodexTransport = async (
  cwd: string,
  codexBinary = "codex",
  mode: CodexTransportMode = "auto",
): Promise<CodexProcessTransport> => {
  const daemon = mode === "private" ? null : await compatibleDaemon(codexBinary);
  if (mode === "shared" && !daemon) {
    throw new Error(
      "A compatible shared App Server daemon is required. Run `codex remote-control start` and retry.",
    );
  }
  if (daemon) {
    const rpc = new WebSocketRpcConnection(`ws+unix://${daemon.socketPath}:/`);
    await rpc.open();
    return {
      rpc,
      kind: "shared",
      stop: () => rpc.close(),
    };
  }

  const shared = false;
  const args = ["app-server", "--listen", "stdio://"];
  const child = spawn(codexBinary, args, {
    cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rpc = new JsonRpcConnection(child.stdout, child.stdin);
  child.stderr.on("data", (chunk) => rpc.emit("stderr", String(chunk)));
  child.on("error", (error) => rpc.close(error));
  child.on("exit", (code, signal) => {
    rpc.close(
      new Error(
        `Codex ${shared ? "App Server proxy" : "App Server"} exited (${code ?? signal ?? "unknown"})`,
      ),
    );
  });
  return {
    rpc,
    kind: shared ? "shared" : "private",
    child,
    stop: () => {
      rpc.close();
      if (child.exitCode === null) child.kill("SIGTERM");
    },
  };
};

export const hasCompatibleDaemon = async (codexBinary = "codex"): Promise<boolean> => {
  return (await compatibleDaemon(codexBinary)) !== null;
};

const compatibleDaemon = async (codexBinary: string): Promise<Required<DaemonVersion> | null> => {
  try {
    const { stdout } = await execFileAsync(codexBinary, ["app-server", "daemon", "version"], {
      encoding: "utf8",
      timeout: 2_000,
    });
    const version = JSON.parse(stdout) as DaemonVersion;
    const compatible =
      version.status === "running" &&
      typeof version.cliVersion === "string" &&
      version.cliVersion === version.appServerVersion &&
      typeof version.socketPath === "string";
    return compatible ? (version as Required<DaemonVersion>) : null;
  } catch {
    return null;
  }
};
