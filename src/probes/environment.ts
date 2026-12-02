/**
 * Environment probe runner for doctor.
 *
 * `fetch` is injectable so tests never touch a real network. Every RPC reply is
 * validated before use: a proxy returning HTML, a JSON-RPC `error`, or a
 * chainId that is not a safe integer all fail closed rather than being coerced
 * into a plausible-looking value. A healthy-looking doctor report built on a
 * guessed value is worse than an honest failure.
 */

import { isAddress } from "viem";

import {
  checkEnvironment,
  type EnvironmentInput,
  type RpcChainProbe,
  type RpcCodeProbe,
} from "../checks/c8-doctor.js";
import type { CheckResult } from "../checks/types.js";
import type { Config } from "../config.js";
import { KITE_NETWORKS } from "../networks.js";

export type RpcFetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface DoctorOptions {
  /** Probe RPC even for a network whose endpoints are unconfirmed. */
  readonly rpcUrl?: string;
  readonly assetAddress?: string;
  readonly timeoutMs?: number;
  readonly fetcher?: RpcFetcher;
}

export interface DoctorResult {
  readonly results: readonly CheckResult[];
  readonly input: EnvironmentInput;
}

interface RpcEnvelope {
  readonly result?: unknown;
  readonly error?: unknown;
}

async function rpcCall(
  url: string,
  method: string,
  params: readonly unknown[],
  fetcher: RpcFetcher,
  timeoutMs: number,
): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { ok: false, error: `RPC returned HTTP ${response.status}` };
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, error: "RPC response is not JSON" };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "RPC response is not a JSON object" };
    }
    const envelope = parsed as RpcEnvelope;
    if (envelope.error !== undefined) {
      return { ok: false, error: `RPC error: ${JSON.stringify(envelope.error)}` };
    }
    if (!Object.hasOwn(envelope, "result")) return { ok: false, error: "RPC response has no result" };
    return { ok: true, result: envelope.result };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function chainIdFromHex(value: unknown): number | null {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  const parsed = Number.parseInt(value.slice(2), 16);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

async function probeChain(
  rpcUrl: string,
  fetcher: RpcFetcher,
  timeoutMs: number,
): Promise<RpcChainProbe> {
  const call = await rpcCall(rpcUrl, "eth_chainId", [], fetcher, timeoutMs);
  if (!call.ok) return { ok: false, chainId: null, error: call.error };
  const chainId = chainIdFromHex(call.result);
  return chainId === null
    ? { ok: true, chainId: null }
    : { ok: true, chainId };
}

async function probeCode(
  rpcUrl: string,
  address: string,
  fetcher: RpcFetcher,
  timeoutMs: number,
): Promise<RpcCodeProbe> {
  if (!isAddress(address)) return { ok: false, hasCode: undefined, error: "asset address is not a valid EVM address" };
  const call = await rpcCall(rpcUrl, "eth_getCode", [address, "latest"], fetcher, timeoutMs);
  if (!call.ok) return { ok: false, hasCode: undefined, error: call.error };
  if (typeof call.result !== "string" || !/^0x[0-9a-fA-F]*$/.test(call.result)) {
    return { ok: false, hasCode: undefined, error: "eth_getCode returned a non-hex value" };
  }
  return { ok: true, hasCode: call.result !== "0x" };
}

export async function probeEnvironment(config: Config, options: DoctorOptions = {}): Promise<DoctorResult> {
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new TypeError("doctor timeoutMs must be a positive integer within timer range");
  }
  const network = KITE_NETWORKS[config.network];
  const rpcUrl = options.rpcUrl ?? config.rpcUrl ?? network.rpcUrl ?? undefined;
  const assetAddress = options.assetAddress ?? config.assetAddress;
  const fetcher = options.fetcher ?? ((url, init) => fetch(url, init));

  const chainProbe = rpcUrl === undefined ? undefined : await probeChain(rpcUrl, fetcher, timeoutMs);
  const codeProbe =
    rpcUrl === undefined || assetAddress === undefined
      ? undefined
      : await probeCode(rpcUrl, assetAddress, fetcher, timeoutMs);

  const input: EnvironmentInput = {
    network: config.network,
    rpcUrl,
    chainProbe,
    assetAddress,
    codeProbe,
    facilitatorUrl: config.facilitatorUrl,
    privateKeyConfigured: config.payerPrivateKey !== undefined,
    expectedPayToConfigured: config.expectedPayTo !== undefined,
  };
  return { results: checkEnvironment(input), input };
}
