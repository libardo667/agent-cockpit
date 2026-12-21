import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

import { asRecord } from "../protocol/json-rpc.js";
import { StreamJsonProcess } from "../protocol/stream-json.js";
import type {
  AgentProvider,
  AgentThreadSummary,
  HistoryTurn,
  NodeInput,
  ProviderCapabilities,
  ProviderEvent,
  RequestId,
} from "../protocol/types.js";
import type { EffortOption, NodeStatus } from "../state/model.js";
import { ClaudeMapper } from "./claude-messages.js";

export const CLAUDE_PERMISSION_MODES = [
  "default",
  "acceptEdits",
  "auto",
  "plan",
  "dontAsk",
  "bypassPermissions",
] as const;

export const CLAUDE_EFFORT_OPTIONS: EffortOption[] = [
  { value: "low", description: "Fastest, least deliberation" },
  { value: "medium", description: "Balanced default" },
  { value: "high", description: "More reasoning before acting" },
  { value: "xhigh", description: "Extended reasoning" },
  { value: "max", description: "Maximum reasoning budget" },
];

/** Records scanned from a resumed session file before older ones are dropped. */
const MAX_HISTORY_RECORDS = 5_000;

export interface ClaudeProviderOptions {
  cwd: string;
  binary?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  sessionId?: string;
  /** Injected in tests to avoid spawning a real CLI. */
  spawn?: (args: string[], cwd: string) => StreamJsonProcess;
  projectsDir?: string;
}

/**
 * Claude Code, driven over its stream-json stdio protocol.
 *
 * One long-lived `claude -p --input-format stream-json` child per session
 * carries every turn, so the cockpit gets live token deltas, tool calls with
 * their results, and subagent nesting without reopening anything.
 */
export class ClaudeProvider extends EventEmitter implements AgentProvider {
  readonly kind = "claude" as const;
  readonly capabilities: ProviderCapabilities = {
    kind: "claude",
    reasoningEffort: true,
    threads: true,
    permissionModes: [...CLAUDE_PERMISSION_MODES],
    interrupt: true,
  };

  readonly #options: ClaudeProviderOptions;
  readonly #mapper = new ClaudeMapper();
  readonly #projectsDir: string;
  #process: StreamJsonProcess | null = null;
  #announced = false;
  #sessionId: string;
  #cwd: string;
  #model: string;
  #effort: string | null;
  #permissionMode: string;
  #activeTurnId: string | null = null;
  #controlId = 0;
  #ready: Promise<void> | null = null;
  readonly #pendingControls = new Map<string, {
    child: StreamJsonProcess;
    resolve: () => void;
    reject: (error: Error) => void;
  }>();
  #permissionChanging = false;
  #totalCostUsd = 0;
  #closed = false;

  constructor(options: ClaudeProviderOptions) {
    super();
    this.#options = options;
    this.#cwd = options.cwd;
    this.#model = options.model ?? "default";
    this.#effort = options.effort ?? null;
    this.#permissionMode = options.permissionMode ?? "default";
    this.#sessionId = options.sessionId ?? randomUUID();
    this.#projectsDir = options.projectsDir ?? join(homedir(), ".claude", "projects");
  }

  async start(): Promise<void> {
    await this.#launch({ resume: false });
  }

  async send(text: string): Promise<void> {
    const child = this.#process;
    if (!child) throw new Error("Claude Code is not running");
    await this.#ready;
    if (this.#process !== child) throw new Error("Claude Code process changed");
    if (!this.#activeTurnId) {
      this.#activeTurnId = `turn-${randomUUID()}`;
      this.#mapper.turnId = this.#activeTurnId;
      this.#emit({ type: "turn.started", turnId: this.#activeTurnId, title: text });
    }
    child.send({
      type: "user",
      message: { role: "user", content: [{ type: "text", text }] },
    });
  }

  async interrupt(): Promise<void> {
    if (!this.#process || !this.#activeTurnId) return;
    this.#control({ subtype: "interrupt" });
  }

  /** Recent Claude Code sessions on this machine, newest first. */
  async listThreads(): Promise<AgentThreadSummary[]> {
    const files = await this.#sessionFiles();
    const summaries = await Promise.all(files.slice(0, 40).map((file) => sessionSummary(file)));
    return summaries.flatMap((summary) => (summary ? [summary] : []));
  }

  async resumeThread(threadId: string): Promise<void> {
    if (this.#activeTurnId) throw new Error("Interrupt the active turn before switching sessions");
    const path = await this.#sessionPath(threadId);
    const summary = path ? await sessionSummary(path) : null;
    this.#sessionId = threadId;
    if (summary?.cwd) this.#cwd = summary.cwd;
    await this.#launch({ resume: true, replaceThread: true });
    if (!path) return;
    const turns = await readSessionTurns(path);
    this.#emit({ type: "history", turns, replace: true, activeTurnId: null });
  }

  /** Claude Code pushes everything it knows; there is nothing to poll for. */
  async syncThread(): Promise<void> {}

  async refreshStatus(): Promise<void> {
    this.#emit({ type: "effort.options", options: CLAUDE_EFFORT_OPTIONS });
    this.#emit({ type: "permissionMode.updated", mode: this.#permissionMode });
  }

  /**
   * Effort is a launch-time flag, so changing it resumes the same session in a
   * fresh process. The conversation is preserved by `--resume`; only the
   * process is new.
   */
  setReasoningEffort(effort: string): void {
    if (!CLAUDE_EFFORT_OPTIONS.some((option) => option.value === effort)) {
      throw new Error(`${effort} is not a Claude Code effort level`);
    }
    if (this.#activeTurnId) {
      throw new Error("Interrupt the active turn before changing effort");
    }
    this.#effort = effort;
    this.#emit({ type: "settings.updated", model: this.#model, reasoningEffort: effort });
    void this.#launch({ resume: true }).catch((error: unknown) =>
      this.#emit({ type: "error", message: errorMessage(error) }),
    );
  }

  async setPermissionMode(mode: string): Promise<void> {
    if (!CLAUDE_PERMISSION_MODES.includes(mode as (typeof CLAUDE_PERMISSION_MODES)[number])) {
      throw new Error(`Unknown permission mode: ${mode}`);
    }
    const child = this.#process;
    if (!child) throw new Error("Claude Code is not running");
    if (this.#permissionChanging) throw new Error("A permission mode change is already in progress");
    this.#permissionChanging = true;
    try {
      await this.#ready;
      if (this.#process !== child) throw new Error("Claude Code process changed");
      await this.#requestControl(child, { subtype: "set_permission_mode", mode }, 10_000);
      if (this.#process !== child) throw new Error("Claude Code process changed");
      this.#permissionMode = mode;
      this.#emit({ type: "permissionMode.updated", mode });
    } finally {
      this.#permissionChanging = false;
    }
  }

  resolveRequest(_id: RequestId, _decision: unknown): void {
    // Claude Code resolves tool permissions inside its own process; the cockpit
    // steers it with permission modes rather than per-call approvals.
  }

  close(): void {
    this.#closed = true;
    this.#stopProcess(new Error("Claude Code process closed"));
  }

  // --------------------------------------------------------------- internals

  async #launch(options: { resume: boolean; replaceThread?: boolean }): Promise<void> {
    this.#stopProcess(new Error("Claude Code process replaced"));
    this.#mapper.reset();
    this.#announced = false;
    const args = [
      "--print",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--forward-subagent-text",
      "--permission-mode",
      this.#permissionMode,
      ...(options.resume ? ["--resume", this.#sessionId] : ["--session-id", this.#sessionId]),
      ...(this.#options.model ? ["--model", this.#options.model] : []),
      ...(this.#effort ? ["--effort", this.#effort] : []),
    ];
    const child = this.#options.spawn
      ? this.#options.spawn(args, this.#cwd)
      : new StreamJsonProcess(this.#options.binary ?? "claude", args, this.#cwd);
    this.#process = child;
    child.on("message", (message: Record<string, unknown>) => {
      if (this.#process === child) this.#onMessage(message);
    });
    child.on("stderr", (text: string) => {
      if (this.#process !== child) return;
      const trimmed = text.trim();
      if (trimmed) this.#emit({ type: "warning", message: trimmed });
    });
    child.on("protocolError", (error: Error) => {
      if (this.#process === child) this.#emit({ type: "error", message: error.message });
    });
    child.on("close", (error: Error) => {
      this.#rejectControls(child, error);
      if (this.#closed || this.#process !== child) return;
      this.#process = null;
      const turnId = this.#activeTurnId;
      this.#activeTurnId = null;
      if (turnId) this.#emit({ type: "turn.completed", turnId, status: "failed", error: error.message });
      this.#emit({ type: "transport.closed", message: error.message });
    });

    // Only a successful initialize acknowledgement proves readiness.
    this.#ready = this.#requestControl(child, { subtype: "initialize" }, 45_000)
      .then(() => {
        if (this.#process !== child) throw new Error("Claude Code process changed");
        this.#announce(options.replaceThread === true);
      });
    try {
      await this.#ready;
    } catch (error) {
      if (this.#process === child) this.#stopProcess(new Error(errorMessage(error)));
      throw error;
    }
  }

  #stopProcess(error: Error): void {
    const child = this.#process;
    if (!child) return;
    this.#process = null;
    this.#rejectControls(child, error);
    child.close();
  }

  #rejectControls(child: StreamJsonProcess, error: Error): void {
    for (const [id, control] of this.#pendingControls) {
      if (control.child !== child) continue;
      this.#pendingControls.delete(id);
      control.reject(error);
    }
  }

  #requestControl(child: StreamJsonProcess, request: Record<string, unknown>, timeoutMs: number): Promise<void> {
    const id = `cockpit-${++this.#controlId}`;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingControls.delete(id);
        reject(new Error(`Claude Code did not acknowledge ${String(request.subtype)} within ${timeoutMs / 1000}s`));
      }, timeoutMs);
      timer.unref?.();
      this.#pendingControls.set(id, {
        child,
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try {
        child.send({ type: "control_request", request_id: id, request });
      } catch (error) {
        const control = this.#pendingControls.get(id);
        this.#pendingControls.delete(id);
        control?.reject(new Error(errorMessage(error)));
      }
    });
  }

  #onMessage(message: Record<string, unknown>): void {
    switch (message.type) {
      case "system":
        this.#onSystem(message);
        return;
      case "stream_event":
        this.#emitNodes(this.#mapper.streamEvent(message));
        return;
      case "assistant":
        this.#emitNodes(this.#mapper.assistant(message));
        return;
      case "user":
        this.#onUser(message);
        return;
      case "result":
        this.#onResult(message);
        return;
      case "rate_limit_event":
        this.#onRateLimit(asRecord(message.rate_limit_info));
        return;
      case "control_response":
        this.#onControlResponse(message);
        return;
      case "control_request":
        this.#onControlRequest(message);
        return;
      default:
        return;
    }
  }

  /**
   * `system/init` does not arrive until the first prompt is sent, so it cannot
   * be the readiness signal — waiting for it would deadlock the first send.
   * It is instead the authoritative correction to what was announced at launch.
   */
  #onSystem(message: Record<string, unknown>): void {
    if (message.subtype !== "init") return;
    this.#sessionId = String(message.session_id ?? this.#sessionId);
    this.#cwd = String(message.cwd ?? this.#cwd);
    this.#model = String(message.model ?? this.#model);
    if (!this.#permissionChanging) this.#permissionMode = String(message.permissionMode ?? this.#permissionMode);
    if (!this.#announced) return;
    this.#emit({ type: "session.location.updated", threadId: this.#sessionId, cwd: this.#cwd });
    this.#emit({
      type: "settings.updated",
      model: this.#model,
      reasoningEffort: this.#effort,
    });
    this.#emit({ type: "permissionMode.updated", mode: this.#permissionMode });
  }

  /** The one `session.ready` per process; later inits only refine its fields. */
  #announce(resumed = false): void {
    if (this.#announced) return;
    this.#announced = true;
    this.#emit({
      type: "session.ready",
      threadId: this.#sessionId,
      model: this.#model,
      cwd: this.#cwd,
      approvalPolicy: this.#permissionMode,
      sandbox: "claude-code",
      reasoningEffort: this.#effort,
      transport: "stream-json",
      ...(resumed ? { resumed: true } : {}),
    });
    this.#emit({ type: "effort.options", options: CLAUDE_EFFORT_OPTIONS });
    this.#emit({ type: "permissionMode.updated", mode: this.#permissionMode });
  }

  #onControlResponse(message: Record<string, unknown>): void {
    const response = asRecord(message.response);
    const id = response.request_id;
    if (typeof id !== "string") return;
    const control = this.#pendingControls.get(id);
    if (!control || control.child !== this.#process) return;
    this.#pendingControls.delete(id);
    if (response.subtype === "success") control.resolve();
    else control.reject(new Error(String(response.error ?? `Claude Code rejected control request ${id}`)));
  }

  #onUser(message: Record<string, unknown>): void {
    const nodes = this.#mapper.user(message);
    this.#emitNodes(nodes);
    for (const node of nodes) {
      if (node.kind !== "toolOutput" || node.status !== "failed") continue;
      if (!/requested permissions|permission to use/iu.test(node.body ?? "")) continue;
      this.#emit({
        type: "warning",
        message: `Blocked by permission mode "${this.#permissionMode}". Use /permission acceptEdits to allow edits.`,
      });
    }
  }

  #onResult(message: Record<string, unknown>): void {
    const turnId = this.#activeTurnId;
    const failed = message.is_error === true || message.subtype !== "success";
    if (typeof message.total_cost_usd === "number") {
      this.#totalCostUsd = message.total_cost_usd;
      this.#emit({ type: "cost.updated", totalUsd: this.#totalCostUsd });
    }
    const usage = asRecord(message.usage);
    const contextWindow = firstContextWindow(asRecord(message.modelUsage));
    const used = contextTokens(usage);
    if (used > 0) {
      this.#emit({ type: "token.updated", usage: { used, contextWindow } });
    }
    const denials = Array.isArray(message.permission_denials) ? message.permission_denials : [];
    if (denials.length) {
      this.#emit({
        type: "warning",
        message: `${denials.length} tool call${denials.length === 1 ? "" : "s"} denied by the permission mode`,
      });
    }
    this.#activeTurnId = null;
    if (!turnId) return;
    const status: NodeStatus = failed ? "failed" : "complete";
    this.#emit({
      type: "turn.completed",
      turnId,
      status,
      ...(failed
        ? { error: String(message.result ?? message.subtype ?? "Claude Code reported a failure") }
        : {}),
    });
  }

  #onRateLimit(info: Record<string, unknown>): void {
    if (!Object.keys(info).length) return;
    this.#emit({
      type: "rateLimits.updated",
      rateLimits: {
        limitName: typeof info.rateLimitType === "string" ? info.rateLimitType : null,
        primary: null,
        secondary: null,
        planType: info.isUsingOverage === true ? "overage" : null,
        status: typeof info.status === "string" ? info.status : null,
        resetsAt: typeof info.resetsAt === "number" ? info.resetsAt : null,
      },
    });
  }

  /** The CLI can ask the client things; decline unknown asks rather than hang. */
  #onControlRequest(message: Record<string, unknown>): void {
    const requestId = message.request_id;
    if (typeof requestId !== "string") return;
    this.#process?.send({
      type: "control_response",
      response: {
        subtype: "error",
        request_id: requestId,
        error: "Agent Cockpit does not implement this control request",
      },
    });
  }

  #control(request: Record<string, unknown>): void {
    this.#controlId += 1;
    this.#process?.send({
      type: "control_request",
      request_id: `cockpit-${this.#controlId}`,
      request,
    });
  }

  #emitNodes(inputs: NodeInput[]): void {
    for (const input of inputs) {
      const turnId = input.turnId || this.#activeTurnId;
      this.#emit({ type: "node", input: turnId ? { ...input, turnId } : input });
    }
  }

  #emit(event: ProviderEvent): void {
    this.emit("event", event);
  }

  async #sessionFiles(): Promise<string[]> {
    const entries: Array<{ path: string; mtime: number }> = [];
    let projects: string[];
    try {
      projects = await readdir(this.#projectsDir);
    } catch {
      return [];
    }
    for (const project of projects) {
      const directory = join(this.#projectsDir, project);
      let files: string[];
      try {
        files = await readdir(directory);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".jsonl")) continue;
        const path = join(directory, file);
        try {
          const info = await stat(path);
          entries.push({ path, mtime: info.mtimeMs });
        } catch {
          continue;
        }
      }
    }
    return entries.sort((left, right) => right.mtime - left.mtime).map((entry) => entry.path);
  }

  async #sessionPath(sessionId: string): Promise<string | null> {
    const files = await this.#sessionFiles();
    return files.find((path) => path.endsWith(`${sessionId}.jsonl`)) ?? null;
  }
}

// ------------------------------------------------------------------ history

/** Streams a session file, keeping only the most recent records in memory. */
export const readSessionRecords = async (
  path: string,
  limit = MAX_HISTORY_RECORDS,
): Promise<Array<Record<string, unknown>>> => {
  const records: Array<Record<string, unknown>> = [];
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      continue;
    }
    if (records.length > limit) records.shift();
  }
  return records;
};

/**
 * Rebuild a resumed session's transcript.
 *
 * A turn starts at each real user prompt; everything until the next one — the
 * thinking, the tool calls, their results, any subagent traffic — belongs to
 * it, which is exactly the grouping the live stream produces.
 */
export const turnsFromRecords = (records: Array<Record<string, unknown>>): HistoryTurn[] => {
  const mapper = new ClaudeMapper();
  const turns: HistoryTurn[] = [];

  const openTurn = (id: string, title: string): HistoryTurn => {
    const turn: HistoryTurn = { id, status: "complete", title, inputs: [] };
    mapper.turnId = id;
    turns.push(turn);
    return turn;
  };

  for (const record of records) {
    if (record.type === "user" && isPrompt(record)) {
      openTurn(`turn:${String(record.uuid ?? turns.length)}`, promptText(record));
    }
    const turn = turns.at(-1) ?? openTurn("turn:preamble", "");
    if (record.type === "assistant") turn.inputs.push(...mapper.assistant(record));
    else if (record.type === "user") turn.inputs.push(...mapper.user(record));
  }
  return turns.filter((turn) => turn.inputs.length);
};

export const readSessionTurns = async (path: string): Promise<HistoryTurn[]> =>
  turnsFromRecords(await readSessionRecords(path));

const isPrompt = (record: Record<string, unknown>): boolean => {
  if (record.isMeta === true || record.isSidechain === true) return false;
  const content = asRecord(record.message).content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some((entry) => asRecord(entry).type === "text");
};

const promptText = (record: Record<string, unknown>): string => {
  const content = asRecord(record.message).content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((entry) => String(asRecord(entry).text ?? ""))
            .filter(Boolean)
            .join(" ")
        : "";
  return text.replaceAll(/\s+/gu, " ").trim().slice(0, 120);
};

const sessionSummary = async (path: string): Promise<AgentThreadSummary | null> => {
  const id = path.split("/").at(-1)?.replace(/\.jsonl$/u, "") ?? "";
  if (!id) return null;
  let cwd = "";
  let preview = "";
  let updatedAt = 0;
  try {
    const info = await stat(path);
    updatedAt = Math.floor(info.mtimeMs / 1_000);
  } catch {
    return null;
  }
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  let scanned = 0;
  for await (const line of lines) {
    if (!line.trim()) continue;
    scanned += 1;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!cwd && typeof record.cwd === "string") cwd = record.cwd;
    if (!preview && record.type === "user" && isPrompt(record)) preview = promptText(record);
    if ((preview && cwd) || scanned > 80) break;
  }
  lines.close();
  return {
    id,
    name: null,
    preview: preview || "(no prompt recorded)",
    cwd,
    updatedAt,
    status: "notLoaded",
    isPinned: false,
  };
};

const contextTokens = (usage: Record<string, unknown>): number => {
  const iterations = Array.isArray(usage.iterations) ? usage.iterations : [];
  const last = asRecord(iterations.at(-1) ?? usage);
  return (
    number(last.input_tokens) +
    number(last.cache_read_input_tokens) +
    number(last.cache_creation_input_tokens) +
    number(last.output_tokens)
  );
};

const firstContextWindow = (modelUsage: Record<string, unknown>): number | null => {
  for (const value of Object.values(modelUsage)) {
    const window = asRecord(value).contextWindow;
    if (typeof window === "number") return window;
  }
  return null;
};

const number = (value: unknown): number => (typeof value === "number" ? value : 0);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
