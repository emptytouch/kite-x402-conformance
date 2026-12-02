/**
 * C8 — environment self-check (doctor).
 *
 * Doctor answers "is this machine ready to run the Kite checks?", not "is the
 * seller conformant?" and never "is the chain safe?". It reports what was
 * actually verified and labels unconfirmed endpoints as such: guessing an RPC
 * URL or a token address would make a healthy-looking report that cannot be
 * reproduced. Private keys are only ever reported as configured / not set —
 * no value is read into the report.
 *
 * The verdict layer is pure. RPC probes are injected by `src/probes/environment.ts`.
 */

import { KITE_NETWORKS, type KiteNetworkName } from "../networks.js";
import { fail, pass, skip, type CheckResult } from "./types.js";

export interface RpcChainProbe {
  readonly ok: boolean;
  /** Decimal chain id when the RPC answered with a valid EIP-155 value. */
  readonly chainId: number | null;
  readonly error?: string;
}

export interface RpcCodeProbe {
  readonly ok: boolean;
  /** Whether the address has bytecode; undefined when the RPC could not answer. */
  readonly hasCode: boolean | undefined;
  readonly error?: string;
}

export interface EnvironmentInput {
  readonly network: KiteNetworkName;
  /** Effective RPC URL, from config or a confirmed network constant. */
  readonly rpcUrl: string | undefined;
  readonly chainProbe: RpcChainProbe | undefined;
  readonly assetAddress: string | undefined;
  readonly codeProbe: RpcCodeProbe | undefined;
  readonly facilitatorUrl: string | undefined;
  readonly privateKeyConfigured: boolean;
  readonly expectedPayToConfigured: boolean;
}

const ID = {
  network: "c8.network",
  endpoints: "c8.endpoints-verified",
  rpcConfigured: "c8.rpc-configured",
  rpcReachable: "c8.rpc-reachable",
  chainId: "c8.chain-id",
  assetCode: "c8.asset-code",
  facilitator: "c8.facilitator-configured",
  privateKey: "c8.private-key-configured",
  expectedPayTo: "c8.expected-pay-to-configured",
} as const;

export const C8_ASSERTION_IDS: readonly string[] = Object.values(ID);

function clampDetail(value: string, max = 240): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

export function checkEnvironment(input: EnvironmentInput): CheckResult[] {
  if (!Object.hasOwn(KITE_NETWORKS, input.network)) {
    throw new TypeError(`checkEnvironment: unknown network "${String(input.network)}"`);
  }
  const network = KITE_NETWORKS[input.network];
  const results: CheckResult[] = [];

  results.push(
    pass(ID.network, "network is a known Kite network", `${input.network} → ${network.caip2}`),
  );
  results.push(
    network.verified
      ? pass(ID.endpoints, "network endpoints are confirmed", "chain id, RPC and explorer verified from public sources")
      : fail(
          ID.endpoints,
          "network endpoints are confirmed",
          `${input.network} has no confirmed RPC/explorer in this build; supply KITE_RPC_URL explicitly`,
          "warning",
        ),
  );

  if (input.rpcUrl === undefined) {
    results.push(
      fail(ID.rpcConfigured, "RPC endpoint is available", "no RPC URL configured and none confirmed for this network", "critical"),
    );
    results.push(skip(ID.rpcReachable, "RPC answers eth_chainId", "no RPC endpoint to probe"));
    results.push(skip(ID.chainId, "RPC reports the expected chain id", "no RPC endpoint to probe"));
  } else {
    results.push(pass(ID.rpcConfigured, "RPC endpoint is available", clampDetail(input.rpcUrl)));
    if (input.chainProbe === undefined) {
      results.push(skip(ID.rpcReachable, "RPC answers eth_chainId", "probe was not run"));
      results.push(skip(ID.chainId, "RPC reports the expected chain id", "probe was not run"));
    } else if (!input.chainProbe.ok) {
      results.push(
        fail(ID.rpcReachable, "RPC answers eth_chainId", clampDetail(input.chainProbe.error ?? "RPC call failed"), "critical"),
      );
      results.push(skip(ID.chainId, "RPC reports the expected chain id", "RPC did not answer"));
    } else {
      results.push(pass(ID.rpcReachable, "RPC answers eth_chainId", "JSON-RPC call succeeded"));
      const observed = input.chainProbe.chainId;
      results.push(
        observed === network.chainId
          ? pass(ID.chainId, "RPC reports the expected chain id", `expected ${network.chainId}, got ${observed ?? "null"}`)
          : fail(
              ID.chainId,
              "RPC reports the expected chain id",
              `expected ${network.chainId} (${network.caip2}), got ${observed === null ? "an invalid chainId response" : observed}`,
              "critical",
            ),
      );
    }
  }

  if (input.assetAddress === undefined) {
    results.push(skip(ID.assetCode, "asset address has deployed bytecode", "KITE_ASSET_ADDRESS is not set"));
  } else if (input.codeProbe === undefined) {
    results.push(skip(ID.assetCode, "asset address has deployed bytecode", "probe was not run"));
  } else if (!input.codeProbe.ok) {
    results.push(
      fail(ID.assetCode, "asset address has deployed bytecode", clampDetail(input.codeProbe.error ?? "eth_getCode failed"), "critical"),
    );
  } else {
    results.push(
      input.codeProbe.hasCode === true
        ? pass(ID.assetCode, "asset address has deployed bytecode", `${input.assetAddress} has code`)
        : fail(
            ID.assetCode,
            "asset address has deployed bytecode",
            `${input.assetAddress} has no code at this RPC; a token contract is required for EIP-3009 settlement`,
            "critical",
          ),
    );
  }

  results.push(
    input.facilitatorUrl === undefined
      ? skip(ID.facilitator, "facilitator endpoint is configured", "KITE_FACILITATOR_URL is not set; sandbox checks do not need it")
      : pass(ID.facilitator, "facilitator endpoint is configured", clampDetail(input.facilitatorUrl)),
  );

  // The key is only checked for presence. Its value is never copied into a
  // result, evidence field or note, and --pay is not implemented in this build.
  results.push(
    input.privateKeyConfigured
      ? skip(ID.privateKey, "payer private key is configured", "present; value is never read into reports, and --pay is not implemented")
      : skip(ID.privateKey, "payer private key is configured", "not set; dry-run checks work without it"),
  );
  results.push(
    input.expectedPayToConfigured
      ? pass(ID.expectedPayTo, "expected receiver is configured", "KITE_EXPECTED_PAY_TO is set")
      : skip(ID.expectedPayTo, "expected receiver is configured", "KITE_EXPECTED_PAY_TO is not set; c2.pay-to-match will skip"),
  );

  return results;
}
