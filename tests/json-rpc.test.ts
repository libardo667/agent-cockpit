import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { JsonRpcConnection } from "../src/protocol/json-rpc.js";

const nextLine = (stream: PassThrough): Promise<Record<string, unknown>> =>
  new Promise((resolve) => {
    stream.once("data", (chunk) => resolve(JSON.parse(String(chunk).trim())));
  });

describe("JsonRpcConnection", () => {
  it("correlates responses and carries server requests in both directions", async () => {
    const incoming = new PassThrough();
    const outgoing = new PassThrough();
    const connection = new JsonRpcConnection(incoming, outgoing);

    const sent = nextLine(outgoing);
    const pending = connection.request("initialize", { clientInfo: { name: "test" } });
    const request = await sent;

    expect(request).toMatchObject({ id: 1, method: "initialize" });
    incoming.write(`${JSON.stringify({ id: 1, result: { ok: true } })}\n`);
    await expect(pending).resolves.toEqual({ ok: true });

    const onRequest = vi.fn();
    connection.on("request", onRequest);
    incoming.write(
      `${JSON.stringify({ id: 44, method: "item/commandExecution/requestApproval", params: { command: "npm test" } })}\n`,
    );
    expect(onRequest).toHaveBeenCalledWith({
      id: 44,
      method: "item/commandExecution/requestApproval",
      params: { command: "npm test" },
    });

    const responseLine = nextLine(outgoing);
    connection.respond(44, { decision: "accept" });
    await expect(responseLine).resolves.toEqual({ id: 44, result: { decision: "accept" } });
    connection.close();
  });

  it("rejects an outstanding request when the connection closes", async () => {
    const incoming = new PassThrough();
    const outgoing = new PassThrough();
    const connection = new JsonRpcConnection(incoming, outgoing);
    const pending = connection.request("thread/start", {});

    connection.close(new Error("server exited"));

    await expect(pending).rejects.toThrow("server exited");
  });
});
