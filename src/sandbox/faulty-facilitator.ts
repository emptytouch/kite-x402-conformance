/**
 * Controllable facilitator faults for the C6 runner.
 *
 * This is a separate HTTP service, not an object inside the seller: the runner
 * reads its request log to decide whether a charge happened. Two fault classes
 * are injected:
 *
 * - `unreachable`: the socket is destroyed without a response, so the seller's
 *   fetch rejects. This models connection refusal / a dead facilitator.
 * - `timeout`: the response is delayed beyond the seller's own timeout, so the
 *   seller's AbortSignal fires. The delayed response is still sent afterwards;
 *   the socket is then closed so shutdown cannot hang.
 *
 * A `/settle-ok` endpoint stays healthy so a defective seller that settles
 * anyway is visible in the log as a *successful* charge, not a failed attempt.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { SANDBOX_TX_HASH, type CapturedRequest } from "./mock-services.js";

export interface FaultyFacilitator {
  readonly url: string;
  drain(): readonly CapturedRequest[];
  close(): Promise<void>;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

export async function startFaultyFacilitator(delayMs: number): Promise<FaultyFacilitator> {
  const captures: CapturedRequest[] = [];
  const openSockets = new Set<import("node:net").Socket>();
  const timers = new Set<NodeJS.Timeout>();
  const record = (request: IncomingMessage, status: number): void => {
    captures.push({ method: request.method ?? "GET", path: request.url ?? "/", status });
  };
  const pathOf = (request: IncomingMessage): string => (request.url ?? "/").split("?")[0] ?? "/";

  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    const path = pathOf(request);
    if (path === "/settle-ok") {
      sendJson(response, 200, { success: true, transactionHash: SANDBOX_TX_HASH });
      record(request, 200);
      return;
    }
    if (path === "/verify-ok") {
      sendJson(response, 200, { isValid: true });
      record(request, 200);
      return;
    }
    if (path.endsWith("-unreachable")) {
      record(request, 0); // no HTTP response was produced
      response.socket?.destroy();
      return;
    }
    if (path.endsWith("-timeout")) {
      record(request, 0); // the client aborted before a status existed
      const timer = setTimeout(() => {
        timers.delete(timer);
        sendJson(response, 200, { ok: "too late" });
      }, delayMs);
      timers.add(timer);
      return;
    }
    sendJson(response, 404, { error: "unknown fault endpoint" });
    record(request, 404);
  };

  const server: Server = createServer(handler);
  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo | null;
  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("faulty facilitator did not bind to a TCP port");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    drain: () => captures.splice(0, captures.length),
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const socket of openSockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      });
    },
  };
}
