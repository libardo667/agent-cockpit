import { EventEmitter } from "node:events";

import WebSocket, { type RawData } from "ws";

import { asRecord } from "./json-rpc.js";
import type { RequestId, RpcNotification, RpcRequest, RpcTransport } from "./types.js";

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class WebSocketRpcConnection extends EventEmitter implements RpcTransport {
  readonly #socket: WebSocket;
  readonly #pending = new Map<RequestId, PendingCall>();
  #nextId = 1;
  #closed = false;

  constructor(url: string) {
    super();
    this.#socket = new WebSocket(url, { perMessageDeflate: false });
    this.#socket.on("message", (data) => this.#receive(data));
    this.#socket.on("error", (error) => this.close(error));
    this.#socket.on("close", () => this.close(new Error("Shared App Server connection closed")));
  }

  open(): Promise<void> {
    if (this.#socket.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const opened = () => {
        cleanup();
        resolve();
      };
      const failed = (error: Error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        this.#socket.off("open", opened);
        this.#socket.off("error", failed);
      };
      this.#socket.once("open", opened);
      this.#socket.once("error", failed);
    });
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("WebSocket connection is closed"));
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

  close(error = new Error("WebSocket connection closed")): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const call of this.#pending.values()) call.reject(error);
    this.#pending.clear();
    if (this.#socket.readyState === WebSocket.OPEN || this.#socket.readyState === WebSocket.CONNECTING) {
      this.#socket.close();
    }
    this.emit("close", error);
  }

  #write(message: unknown): void {
    if (this.#closed) return;
    if (this.#socket.readyState !== WebSocket.OPEN) {
      throw new Error("Shared App Server WebSocket is not open");
    }
    this.#socket.send(JSON.stringify(message));
  }

  #receive(data: RawData): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(data.toString()) as Record<string, unknown>;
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
      const error = asRecord(message.error);
      call.reject(new Error(String(error.message ?? `JSON-RPC request ${String(id)} failed`)));
    } else {
      call.resolve(message.result);
    }
  }
}
