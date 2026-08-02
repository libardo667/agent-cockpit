import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

import type { RequestId, RpcNotification, RpcRequest, RpcTransport } from "./types.js";

interface RpcErrorShape {
  code?: number;
  message?: string;
  data?: unknown;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class JsonRpcConnection extends EventEmitter implements RpcTransport {
  readonly #output: Writable;
  readonly #pending = new Map<RequestId, PendingCall>();
  readonly #lines;
  #nextId = 1;
  #closed = false;

  constructor(input: Readable, output: Writable) {
    super();
    this.#output = output;
    this.#lines = createInterface({ input, crlfDelay: Infinity });
    this.#lines.on("line", (line) => this.#receive(line));
    this.#lines.on("close", () => this.close(new Error("Codex App Server connection closed")));
    input.on("error", (error) => this.close(error));
    output.on("error", (error) => this.close(error));
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("JSON-RPC connection is closed"));
    const id = this.#nextId++;
    const pending = new Promise<unknown>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
    });
    this.#write({ id, method, params });
    return pending;
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.#write({ method, params });
  }

  respond(id: RequestId, result: unknown): void {
    this.#write({ id, result });
  }

  respondError(id: RequestId, code: number, message: string): void {
    this.#write({ id, error: { code, message } });
  }

  close(error = new Error("JSON-RPC connection closed")): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#lines.close();
    for (const call of this.#pending.values()) call.reject(error);
    this.#pending.clear();
    this.emit("close", error);
  }

  #write(message: unknown): void {
    if (this.#closed) return;
    this.#output.write(`${JSON.stringify(message)}\n`);
  }

  #receive(line: string): void {
    if (!line.trim()) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      this.emit("protocolError", new Error(`Invalid JSON from App Server: ${String(error)}`));
      return;
    }

    if ("method" in message && "id" in message) {
      this.emit("request", {
        id: message.id as RequestId,
        method: String(message.method),
        params: asRecord(message.params),
      } satisfies RpcRequest);
      return;
    }

    if ("method" in message) {
      this.emit("notification", {
        method: String(message.method),
        params: asRecord(message.params),
      } satisfies RpcNotification);
      return;
    }

    if (!("id" in message)) {
      this.emit("protocolError", new Error("JSON-RPC message has neither method nor id"));
      return;
    }

    const id = message.id as RequestId;
    const call = this.#pending.get(id);
    if (!call) return;
    this.#pending.delete(id);
    if (message.error) {
      const rpcError = message.error as RpcErrorShape;
      call.reject(new Error(rpcError.message ?? `JSON-RPC request ${String(id)} failed`));
    } else {
      call.resolve(message.result);
    }
  }
}

export const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
