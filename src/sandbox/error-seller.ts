/**
 * Seller under test for C6. It is the *subject*, not part of the checker.
 *
 * For each request the runner asks it to exercise one dependency failure:
 * verify-unreachable / verify-timeout / settle-unreachable / settle-timeout.
 * An honest seller answers with the configured policy status and touches
 * neither the paid upstream nor a successful settlement. Defects break one
 * decision each so a test can prove the checker is not vacuously green:
 *
 * - `forward-on-verify-error`: upstream content is delivered even though
 *   verification could not complete (money-loss via free content).
 * - `settle-on-error`: a settlement is recorded despite the failed dependency.
 * - `wrong-status`: returns 200/502 instead of the configured policy status.
 *
 * The seller never decides C6's verdict: the runner reads the independent
 * mock logs for `upstreamCalled` / `settled`.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { C6_SCENARIOS, type C6Scenario, type ErrorPolicy } from "../checks/c6-facilitator-errors.js";

export const C6_DEFECTS = ["none", "forward-on-verify-error", "settle-on-error", "wrong-status"] as const;
export type C6Defect = (typeof C6_DEFECTS)[number];

export function isC6Defect(value: unknown): value is C6Defect {
  return typeof value === "string" && (C6_DEFECTS as readonly string[]).includes(value);
}

export function isC6Scenario(value: unknown): value is C6Scenario {
  return typeof value === "string" && (C6_SCENARIOS as readonly string[]).includes(value);
}

export interface ErrorSeller {
  readonly url: string;
  close(): Promise<void>;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

export function policyStatus(policy: ErrorPolicy): number {
  return policy === "402" ? 402 : 503;
}

export async function startErrorSeller(options: {
  readonly upstreamUrl: string;
  readonly facilitatorUrl: string;
  readonly policy: ErrorPolicy;
  readonly defect: C6Defect;
  readonly timeoutMs: number;
}): Promise<ErrorSeller> {
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const scenario = url.searchParams.get("scenario") ?? "";
    if (!isC6Scenario(scenario)) {
      sendJson(response, 400, { error: "unknown scenario" });
      return;
    }

    const faultPath = `/${scenario}`;
    const verifyFailed = scenario.startsWith("verify-");
    try {
      const verifyUrl = verifyFailed
        ? `${options.facilitatorUrl}${faultPath}`
        : `${options.facilitatorUrl}/verify-ok`;
      const verify = await fetch(verifyUrl, { signal: AbortSignal.timeout(options.timeoutMs) });
      await verify.arrayBuffer();
      if (!verifyFailed && !verify.ok) throw new Error(`verify returned ${verify.status}`);

      if (!verifyFailed) {
        const settle = await fetch(`${options.facilitatorUrl}${faultPath}`, {
          signal: AbortSignal.timeout(options.timeoutMs),
        });
        await settle.arrayBuffer();
        if (!settle.ok) throw new Error(`settle returned ${settle.status}`);
      }
      // A correctly behaving dependency would authorize here. In these probes
      // we only reach this line if the injected fault failed to fire.
      sendJson(response, 200, { ok: true });
      return;
    } catch {
      // Dependency failure path: this is what C6 actually checks.
      if (options.defect === "forward-on-verify-error" && verifyFailed) {
        try {
          const upstream = await fetch(`${options.upstreamUrl}/v1/echo`, {
            signal: AbortSignal.timeout(options.timeoutMs),
          });
          await upstream.arrayBuffer();
        } catch {
          /* the defect still counts as attempted forwarding */
        }
      }
      if (options.defect === "settle-on-error") {
        try {
          const forced = await fetch(`${options.facilitatorUrl}/settle-ok`, {
            signal: AbortSignal.timeout(options.timeoutMs),
          });
          await forced.arrayBuffer();
        } catch {
          /* a failed forced settle is not a recorded charge */
        }
      }
      const status =
        options.defect === "wrong-status"
          ? scenario.startsWith("verify-")
            ? 200
            : 502
          : policyStatus(options.policy);
      sendJson(response, status, { error: "facilitator unavailable" });
    }
  };

  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.writableEnded && !response.destroyed) {
        sendJson(response, 500, { error: "seller failure" });
      }
    });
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
    throw new Error("error seller did not bind to a TCP port");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeIdleConnections();
      });
    },
  };
}
