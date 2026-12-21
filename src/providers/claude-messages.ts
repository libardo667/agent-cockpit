import { asRecord } from "../protocol/json-rpc.js";
import type { NodeInput } from "../protocol/types.js";
import type { ToolKind } from "../state/model.js";

const MAX_INPUT_PREVIEW = 4_000;

/**
 * Translates Claude Code's message stream into transcript nodes.
 *
 * The same mapper serves the live stream and a resumed session's transcript
 * file, so nesting behaves identically whether work is happening now or is
 * being read back: a tool result hangs off its call, and anything carrying
 * `parent_tool_use_id` hangs off the tool that spawned it — which is how a
 * subagent's whole life ends up folded inside the Task that launched it.
 */
export class ClaudeMapper {
  readonly #toolNodes = new Map<string, string>();
  readonly #streamedMessages = new Set<string>();
  #streamMessageId = "";
  #streamBlocks = new Map<number, { nodeId: string; kind: NodeInput["kind"] }>();

  turnId = "";

  reset(): void {
    this.#toolNodes.clear();
    this.#streamBlocks.clear();
    this.#streamedMessages.clear();
    this.#streamMessageId = "";
  }

  toolNodeId(toolUseId: string): string | undefined {
    return this.#toolNodes.get(toolUseId);
  }

  /**
   * A complete assistant message.
   *
   * Claude Code emits one of these per content block, so the block index it
   * carries is always 0 and cannot be matched against the stream's indexes —
   * keying on it produced a duplicate of every message. Tool calls are keyed
   * by their tool-use id, which is stable across both representations, and
   * prose already delivered by the stream is not repeated here.
   */
  assistant(record: Record<string, unknown>): NodeInput[] {
    const message = asRecord(record.message);
    const messageId = String(message.id ?? record.uuid ?? "message");
    const streamed = this.#streamedMessages.has(messageId);
    const parentId = this.#parentOf(record);
    const content = Array.isArray(message.content) ? message.content : [];
    return content.flatMap((entry, index) => {
      const block = asRecord(entry);
      if (block.type === "tool_use") {
        const useId = String(block.id ?? `${messageId}#${index}`);
        const id = toolNodeId(useId);
        this.#toolNodes.set(useId, id);
        return [
          toolNode(
            { id, turnId: this.turnId, ...(parentId ? { parentId } : {}) },
            String(block.name ?? "tool"),
            asRecord(block.input),
          ),
        ];
      }
      if (streamed) return [];
      const id = `${blockId(messageId, index)}:${String(record.uuid ?? "")}`;
      const base = { id, turnId: this.turnId, ...(parentId ? { parentId } : {}) };
      if (block.type === "text") {
        const text = String(block.text ?? "");
        if (!text.trim()) return [];
        return [
          {
            ...base,
            kind: "assistantMessage" as const,
            label: "CLAUDE",
            body: text,
            status: "complete" as const,
          },
        ];
      }
      if (block.type === "thinking") {
        const text = String(block.thinking ?? "");
        if (!text.trim()) return [];
        return [
          {
            ...base,
            kind: "reasoning" as const,
            label: "THINKING",
            body: text,
            status: "complete" as const,
          },
        ];
      }
      return [];
    });
  }

  /**
   * A user message: either tool results being fed back, or a real prompt.
   * Tool results resolve their call's status as well as adding the output.
   */
  user(record: Record<string, unknown>): NodeInput[] {
    const message = asRecord(record.message);
    const parentId = this.#parentOf(record);
    const raw = message.content;
    if (typeof raw === "string") {
      return raw.trim() && record.isMeta !== true
        ? [
            {
              id: `user:${String(record.uuid ?? Math.random())}`,
              turnId: this.turnId,
              kind: "userMessage",
              label: "YOU",
              body: raw,
              status: "complete",
            },
          ]
        : [];
    }
    const content = Array.isArray(raw) ? raw : [];
    return content.flatMap((entry, index) => {
      const block = asRecord(entry);
      if (block.type === "tool_result") {
        const useId = String(block.tool_use_id ?? "");
        const toolNodeId = this.#toolNodes.get(useId);
        const failed = block.is_error === true;
        const body = resultText(block.content);
        const nodes: NodeInput[] = [];
        if (toolNodeId) {
          nodes.push({
            id: toolNodeId,
            kind: "tool",
            turnId: this.turnId,
            status: failed ? "failed" : "complete",
          });
        }
        nodes.push({
          id: `${useId || toolNodeId || index}::result`,
          ...(toolNodeId ? { parentId: toolNodeId } : {}),
          turnId: this.turnId,
          kind: "toolOutput",
          label: failed ? "error" : "output",
          body,
          status: failed ? "failed" : "complete",
        });
        return nodes;
      }
      if (block.type === "text" && record.isMeta !== true) {
        const text = String(block.text ?? "");
        if (!text.trim()) return [];
        return [
          {
            id: `user:${String(record.uuid ?? "")}:${index}`,
            turnId: this.turnId,
            ...(parentId ? { parentId } : {}),
            kind: "userMessage" as const,
            // Nested under a tool call this is the subagent's brief, not the
            // operator speaking — calling it "YOU" would misattribute it.
            label: parentId ? "BRIEF" : "YOU",
            body: text,
            status: "complete" as const,
          },
        ];
      }
      return [];
    });
  }

  /**
   * Partial-message events. Only text and thinking deltas are streamed; a
   * tool call's arguments arrive as partial JSON and are left alone until the
   * complete message lands, so the transcript never shows half-parsed input.
   */
  streamEvent(record: Record<string, unknown>): NodeInput[] {
    const event = asRecord(record.event);
    const parentId = this.#parentOf(record);
    switch (event.type) {
      case "message_start": {
        const message = asRecord(event.message);
        this.#streamMessageId = String(message.id ?? "");
        this.#streamBlocks.clear();
        this.#rememberStreamed(this.#streamMessageId);
        return [];
      }
      case "content_block_start": {
        const index = Number(event.index ?? 0);
        const block = asRecord(event.content_block);
        const id = blockId(this.#streamMessageId, index);
        const base = { id, turnId: this.turnId, ...(parentId ? { parentId } : {}) };
        if (block.type === "text") {
          this.#streamBlocks.set(index, { nodeId: id, kind: "assistantMessage" });
          return [{ ...base, kind: "assistantMessage", label: "CLAUDE", status: "running" }];
        }
        if (block.type === "thinking") {
          this.#streamBlocks.set(index, { nodeId: id, kind: "reasoning" });
          return [{ ...base, kind: "reasoning", label: "THINKING", status: "running" }];
        }
        if (block.type === "tool_use") {
          const useId = String(block.id ?? id);
          const toolId = toolNodeId(useId);
          this.#toolNodes.set(useId, toolId);
          return [
            {
              ...base,
              id: toolId,
              kind: "tool",
              toolKind: toolKindOf(String(block.name ?? "")),
              label: String(block.name ?? "tool"),
              status: "running",
            },
          ];
        }
        return [];
      }
      case "content_block_delta": {
        const index = Number(event.index ?? 0);
        const tracked = this.#streamBlocks.get(index);
        if (!tracked) return [];
        const delta = asRecord(event.delta);
        const text =
          delta.type === "text_delta"
            ? String(delta.text ?? "")
            : delta.type === "thinking_delta"
              ? String(delta.thinking ?? "")
              : "";
        if (!text) return [];
        return [
          {
            id: tracked.nodeId,
            turnId: this.turnId,
            kind: tracked.kind,
            appendBody: text,
          },
        ];
      }
      case "content_block_stop": {
        const tracked = this.#streamBlocks.get(Number(event.index ?? 0));
        if (!tracked) return [];
        this.#streamBlocks.delete(Number(event.index ?? 0));
        return [{ id: tracked.nodeId, turnId: this.turnId, kind: tracked.kind, status: "complete" }];
      }
      default:
        return [];
    }
  }

  /** Bounded: only recent messages can still have a late `assistant` twin. */
  #rememberStreamed(messageId: string): void {
    if (!messageId) return;
    this.#streamedMessages.add(messageId);
    if (this.#streamedMessages.size <= 64) return;
    const oldest = this.#streamedMessages.values().next().value;
    if (oldest !== undefined) this.#streamedMessages.delete(oldest);
  }

  #parentOf(record: Record<string, unknown>): string | undefined {
    const parentToolUseId = record.parent_tool_use_id;
    if (typeof parentToolUseId !== "string" || !parentToolUseId) return undefined;
    return this.#toolNodes.get(parentToolUseId);
  }
}

const blockId = (messageId: string, index: number): string => `${messageId}#${index}`;

/** Tool nodes are keyed by tool-use id: the one id both representations share. */
const toolNodeId = (toolUseId: string): string => `tool:${toolUseId}`;

const toolNode = (
  base: { id: string; turnId: string; parentId?: string },
  name: string,
  input: Record<string, unknown>,
): NodeInput => {
  const { label, detail } = toolLabel(name, input);
  return {
    ...base,
    kind: "tool",
    toolKind: toolKindOf(name),
    label,
    detail,
    body: inputPreview(name, input),
    status: "running",
  };
};

export const toolKindOf = (name: string): ToolKind => {
  if (name.startsWith("mcp__")) return "mcp";
  switch (name) {
    case "Bash":
    case "BashOutput":
    case "KillShell":
      return "command";
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return "edit";
    case "Read":
      return "read";
    case "Grep":
    case "Glob":
      return "search";
    case "WebFetch":
    case "WebSearch":
      return "web";
    case "Task":
    case "Agent":
      return "subagent";
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
      return "todo";
    default:
      return "other";
  }
};

export const toolLabel = (
  name: string,
  input: Record<string, unknown>,
): { label: string; detail: string } => {
  const text = (key: string): string => (typeof input[key] === "string" ? (input[key] as string) : "");
  if (name === "Bash") {
    return { label: `$ ${firstLine(text("command"))}`, detail: text("description") };
  }
  if (name === "Read") return { label: `read ${short(text("file_path"))}`, detail: "" };
  if (name === "Write") return { label: `write ${short(text("file_path"))}`, detail: "" };
  if (name === "Edit" || name === "NotebookEdit") {
    return { label: `edit ${short(text("file_path") || text("notebook_path"))}`, detail: "" };
  }
  if (name === "Grep") return { label: `grep ${firstLine(text("pattern"))}`, detail: text("path") };
  if (name === "Glob") return { label: `glob ${firstLine(text("pattern"))}`, detail: text("path") };
  if (name === "WebFetch") return { label: `fetch ${short(text("url"))}`, detail: "" };
  if (name === "WebSearch") return { label: `search ${firstLine(text("query"))}`, detail: "" };
  if (name === "Task") {
    return {
      label: `agent ${text("subagent_type") || "general"}`,
      detail: firstLine(text("description")),
    };
  }
  if (name === "Skill") return { label: `skill ${text("skill")}`, detail: text("args") };
  if (name.startsWith("mcp__")) {
    const [, server = "", tool = ""] = name.split("__");
    return { label: `mcp ${server} · ${tool}`, detail: "" };
  }
  return { label: name, detail: "" };
};

const inputPreview = (name: string, input: Record<string, unknown>): string => {
  const skip = SKIPPED_INPUT_KEYS[name] ?? [];
  const entries = Object.entries(input).filter(([key]) => !skip.includes(key));
  if (!entries.length) return "";
  const text = entries
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join("\n");
  return text.length > MAX_INPUT_PREVIEW ? `${text.slice(0, MAX_INPUT_PREVIEW)}…` : text;
};

/** Fields already shown in the header, not worth repeating in the body. */
const SKIPPED_INPUT_KEYS: Record<string, string[]> = {
  Bash: ["command", "description"],
  Read: ["file_path"],
  Write: ["file_path"],
  Edit: ["file_path"],
  Grep: ["pattern", "path"],
  Glob: ["pattern", "path"],
  WebFetch: ["url"],
  WebSearch: ["query"],
  Task: ["description", "subagent_type"],
};

export const resultText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined ? "" : JSON.stringify(content);
  return content
    .map((entry) => {
      const block = asRecord(entry);
      if (block.type === "text") return String(block.text ?? "");
      if (block.type === "image") return "[image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
};

const firstLine = (value: string): string => {
  const line = value.split("\n", 1)[0] ?? "";
  return line.length > 110 ? `${line.slice(0, 107)}…` : line;
};

const short = (value: string): string => {
  const parts = value.split("/").filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : value;
};
