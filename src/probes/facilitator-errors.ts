/**
 * C6 probe runner: real HTTP traffic → trusted ErrorObservation[].
 *
 * `upstreamCalled` and `settled` come only from the independent mock services'
 * request logs — never from the seller's response. The faulty facilitator
 * records a row even when it destroys the socket, and a forced settlement
 * through `/settle-ok` is recorded as a 200 charge. That asymmetry is what
 * makes a seller that "forgets" a dependency failure detectable.
 *
 * Scope: built-in synthetic seller only. A pass says the sandbox seller obeyed
 * the configured error policy under injected facilitator failures; it says
 * nothing about a real Kite facilitator or real funds.
 */

import {
  checkFacilitatorErrors,
  C6_SCENARIOS,
  type C6Scenario,
  type ErrorObservation,
  type ErrorPolicy,
} from "../checks/c6-facilitator-errors.js";
import type { CheckResult } from "../checks/types.js";
import { startFaultyFacilitator } from "../sandbox/faulty-facilitator.js";
import { startMockUpstream, type CapturedRequest } from "../sandbox/mock-services.js";
import { isC6Defect, startErrorSeller, type C6Defect } from "../sandbox/error-seller.js";

export interface ErrorProbeOptions {
  readonly policy?: ErrorPolicy;
  readonly defect?: C6Defect;
  readonly timeoutMs?: number;
}

export interface ErrorProbeCapture {
  readonly upstream: readonly CapturedRequest[];
  readonly facilitator: readonly CapturedRequest[];
}

export interface ErrorProbeResult {
  readonly policy: ErrorPolicy;
  readonly defect: C6Defect;
  readonly observations: readonly ErrorObservation[];
  readonly results: readonly CheckResult[];
  readonly captures: Readonly<Record<C6Scenario, ErrorProbeCapture>>;
  readonly endpoints: { readonly seller: string; readonly upstream: string; readonly facilitator: string };
}

function emptyCaptures(): Record<C6Scenario, ErrorProbeCapture> {
  const one = (): ErrorProbeCapture => ({ upstream: [], facilitator: [] });
  return {
    "verify-unreachable": one(),
    "verify-timeout": one(),
    "settle-unreachable": one(),
    "settle-timeout": one(),
  };
}

/** Successful settlement attempts only; a destroyed socket is not a charge. */
function successfulSettlements(calls: readonly CapturedRequest[]): number {
  return calls.filter(
    (call) => (call.path === "/settle-ok" || call.path.startsWith("/settle-ok?")) && call.status >= 200 && call.status < 300,
  ).length;
}

export async function runFacilitatorErrorProbes(options: ErrorProbeOptions = {}): Promise<ErrorProbeResult> {
  const policy = options.policy ?? "402";
  if (policy !== "402" && policy !== "5xx") throw new TypeError(`unknown error policy: ${String(policy)}`);
  const defect = options.defect ?? "none";
  if (!isC6Defect(defect)) throw new TypeError(`unknown C6 defect: ${String(defect)}`);
  const timeoutMs = options.timeoutMs ?? 500;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new TypeError("timeoutMs must be a positive integer");
  if (timeoutMs > 2_147_483_647) throw new TypeError("timeoutMs out of timer range");

  // The timeout fault must outlast the seller's own deadline; otherwise the
  // injected fault never fires and the probe would be vacuously honest.
  const faultDelayMs = timeoutMs + 150;
  const upstream = await startMockUpstream();
  let facilitator: Awaited<ReturnType<typeof startFaultyFacilitator>> | undefined;
  let seller: Awaited<ReturnType<typeof startErrorSeller>> | undefined;
  try {
    facilitator = await startFaultyFacilitator(faultDelayMs);
    seller = await startErrorSeller({
      upstreamUrl: upstream.url,
      facilitatorUrl: facilitator.url,
      policy,
      defect,
      timeoutMs,
    });

    const observations: ErrorObservation[] = [];
    const captures = emptyCaptures();
    for (const scenario of C6_SCENARIOS) {
      upstream.drain();
      facilitator.drain();
      const response = await fetch(`${seller.url}/v1/error?scenario=${scenario}`, {
        signal: AbortSignal.timeout(timeoutMs + 2500),
        redirect: "manual",
      });
      await response.arrayBuffer();
      const upstreamCalls = upstream.drain();
      const facilitatorCalls = facilitator.drain();
      captures[scenario] = { upstream: upstreamCalls, facilitator: facilitatorCalls };
      observations.push({
        scenario,
        responseStatus: response.status,
        upstreamCalled: upstreamCalls.length > 0,
        settled: successfulSettlements(facilitatorCalls) > 0,
      });
    }

    return {
      policy,
      defect,
      observations,
      results: checkFacilitatorErrors({ observations, policy }),
      captures,
      endpoints: { seller: seller.url, upstream: upstream.url, facilitator: facilitator.url },
    };
  } finally {
    if (seller !== undefined) await seller.close();
    if (facilitator !== undefined) await facilitator.close();
    await upstream.close();
  }
}
