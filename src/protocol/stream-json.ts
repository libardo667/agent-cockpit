import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface, type Interface } from "node:readline";

/**
 * Newline-delimited JSON over a child process's stdio.
 *
 * Claude Code's `--input-format stream-json --output-format stream-json` is a
 * message stream rather than JSON-RPC, so it gets its own thin transport
 * instead of being forced through the Codex RPC connection.
 */
export class StreamJsonProcess extends EventEmitter {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #lines: Interface;
  #closed = false;

  constructor(command: string, args: string[], cwd: string, env = process.env) {
    super();
    this.#child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.#lines = createInterface({ input: this.#child.stdout, crlfDelay: Infinity });
    this.#lines.on("line", (line) => this.#receive(line));
    this.#child.stderr.on("data", (chunk: Buffer) => this.emit("stderr", String(chunk)));
    this.#child.on("error", (error: Error) => this.close(error));
    this.#child.on("exit", (code, signal) =>
      this.close(new Error(`claude exited (${code ?? signal ?? "unknown"})`)),
    );
    this.#child.stdin.on("error", (error: Error) => this.close(error));
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  send(message: unknown): void {
    if (this.#closed) throw new Error("The Claude Code process is not running");
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  close(error = new Error("Claude Code process closed")): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#lines.close();
    if (this.#child.exitCode === null) this.#child.kill("SIGTERM");
    this.emit("close", error);
  }

  #receive(line: string): void {
    if (!line.trim()) return;
    try {
      this.emit("message", JSON.parse(line) as Record<string, unknown>);
    } catch {
      this.emit("protocolError", new Error(`Invalid JSON from Claude Code: ${line.slice(0, 200)}`));
    }
  }
}
