/**
 * Live payment runner for C7.
 *
 * Everything that touches the outside world lives here: HTTP, JSON-RPC, the
 * private key and the clock. The verdict layer (`src/checks/c7-live-payment.ts`)
 * only sees sanitised booleans and hashes. Both fetchers and the clock/nonce
 * factories are injectable, so the whole path can be exercised offline.
 *
 * Two rules are non-negotiable:
 *   1. `--pay` is explicit. Importing this module never signs anything.
 *   2. No secret material is ever returned. The payer address and the tx hash
 *      are public; the key, the raw EIP-712 signature and the complete
 *      PAYMENT-SIGNATURE header are not.
 */

import {
  encodeFunctionData,
  getAddress,
  hexToBigInt,
  isAddress,
  isAddressEqual,
  toHex,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { checkAuthorization } from "../checks/c3-authorization.js";
import {
  checkLivePayment,
  type AuthorizationStateObservation,
  type ChainObservation,
  type LivePaymentInput,
  type PaymentResponseObservation,
  type SubmissionObservation,
} from "../checks/c7-live-payment.js";
import {
  AMOUNT_ALIASES,
  snapshotOwnRecord,
  ownValue,
  pickPaymentOptions,
  pickRaw,
  pickRawWithConflict,
  pickString,
  pickStringWithConflict,
  unsafeIntegerFields,
} from "../checks/parse.js";
import type { CheckResult } from "../checks/types.js";
import { TRANSFER_WITH_AUTHORIZATION_TYPES, type TransferWithAuthorization } from "../eip712.js";
import { chainIdFromNetworkField, KITE_NETWORKS, matchNetwork, type KiteNetworkName } from "../networks.js";
import { decodeHeaderValue, encodeHeaderValue, findHeader } from "../wire.js";

export type LiveFetcher = (url: string, init: RequestInit) => Promise<Response>;
export type LiveRpcFetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface HttpSnapshot {
  readonly status: number;
  readonly headers: Record<string, string>;
}

export interface PayQuote {
  readonly option: Record<string, unknown>;
  readonly resource: unknown;
  readonly network: string;
  readonly chainId: number;
  readonly asset: Hex;
  readonly payTo: Hex;
  readonly amount: bigint;
  readonly domainName: string;
  readonly domainVersion: string;
  readonly timeoutSeconds: number;
}

type QuoteFingerprint = {
  readonly chainId: number;
  readonly asset: Hex;
  readonly payTo: Hex;
  readonly amount: bigint;
  readonly domainName: string;
  readonly domainVersion: string;
  readonly timeoutSeconds: number;
};

/** Safety-bearing fields: two payable options may differ only outside this set. */
function quoteFingerprint(quote: PayQuote): QuoteFingerprint {
  return {
    chainId: quote.chainId,
    asset: quote.asset,
    payTo: quote.payTo,
    amount: quote.amount,
    domainName: quote.domainName,
    domainVersion: quote.domainVersion,
    timeoutSeconds: quote.timeoutSeconds,
  };
}

/**
 * `c7.quote` promises one unambiguous quote. Several clean options that differ
 * in a safety-bearing field are not "choose the first": the caller could be
 * signed into paying a different receiver, asset, chain or amount than the
 * option they inspected. Equivalent options are allowed so a challenge can
 * advertise the same payment under different aliases or metadata.
 */
function conflictingQuoteProblems(quotes: readonly PayQuote[]): readonly string[] {
  if (quotes.length < 2) return [];
  const first = quoteFingerprint(quotes[0]!);
  const fields = Object.keys(first) as (keyof QuoteFingerprint)[];
  const conflicts = new Set<string>();
  for (let index = 1; index < quotes.length; index += 1) {
    const other = quoteFingerprint(quotes[index]!);
    for (const field of fields) {
      if (other[field] !== first[field]) conflicts.add(field);
    }
  }
  if (conflicts.size === 0) return [];
  return [
    `challenge advertises conflicting payable options: ${[...conflicts].sort().join(", ")}`,
  ];
}

export type QuoteRead =
  | { readonly ok: true; readonly value: PayQuote }
  | { readonly ok: false; readonly problems: readonly string[] };

export interface LivePaymentOptions {
  /** The URL the caller wants to pay. The challenge's `resource.url` is not trusted. */
  readonly url: string;
  /** The 402 response already fetched for C2, reused so no duplicate GET is issued. */
  readonly challenge: HttpSnapshot;
  readonly network: KiteNetworkName;
  readonly privateKey: Hex;
  readonly timeoutMs: number;
  readonly expectedPayTo?: string;
  /** C2 critical failures. A non-empty list blocks signing and submission. */
  readonly preflight?: readonly string[];
  /** Explicit false disables on-chain verification; the report then says so. */
  readonly chainVerify?: boolean;
  readonly rpcUrl?: string;
  readonly now?: () => number;
  readonly nonce?: () => Hex;
  readonly fetcher?: LiveFetcher;
  readonly rpcFetcher?: LiveRpcFetcher;
}

export interface LivePaymentResult {
  /** C7 verdict only. The CLI prepends the C2 results. */
  readonly results: readonly CheckResult[];
  /** Local C3 self-check of the payload before submission. */
  readonly authorizationResults: readonly CheckResult[];
  readonly quote: PayQuote | undefined;
  readonly payer: Hex;
  readonly submission: SubmissionObservation;
  readonly paymentResponse: PaymentResponseObservation;
  readonly chain: ChainObservation;
  readonly authorizationState: AuthorizationStateObservation;
  /** Transport / runner failure: the CLI maps this to exit 3, not a seller verdict. */
  readonly runnerError: string | undefined;
  readonly leakedFields: readonly string[];
}

const MAX_UINT256 = (1n << 256n) - 1n;
const MIN_VALIDITY_SECONDS = 6;
const NETWORK_KEYS = ["network", "chainId", "chain"] as const;
const ASSET_KEYS = ["asset", "token", "assetAddress"] as const;
const PAY_TO_KEYS = ["payTo", "payToAddress", "recipient", "receiver"] as const;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

function networkKey(raw: unknown): string | undefined {
  const id = chainIdFromNetworkField(raw);
  return id === undefined ? undefined : String(id);
}

function headerRecord(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

function decimal(raw: string | undefined, label: string, problems: string[]): bigint | undefined {
  if (raw === undefined) {
    problems.push(`${label} is missing`);
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    problems.push(`${label} must be a decimal integer string, got ${JSON.stringify(raw)}`);
    return undefined;
  }
  const value = BigInt(raw);
  if (value === 0n) {
    problems.push(`${label} is zero; a zero quote produces no settlement evidence`);
    return undefined;
  }
  if (value > MAX_UINT256) {
    problems.push(`${label} does not fit in uint256`);
    return undefined;
  }
  return value;
}

function quoteFromOption(
  option: Record<string, unknown>,
  envelope: Record<string, unknown>,
  expectedNetwork: KiteNetworkName,
  expectedPayTo: string | undefined,
): QuoteRead {
  const problems: string[] = [];

  if (envelope["x402Version"] !== 2) problems.push("x402Version must be 2");
  const scheme = pickString(option, ["scheme"]);
  if (scheme !== "exact") problems.push(`scheme must be "exact", got ${JSON.stringify(scheme ?? null)}`);

  if (unsafeIntegerFields(option, [...NETWORK_KEYS]).length > 0) {
    problems.push("network was sent as a JSON number above 2^53 and has already been rounded");
  }
  const networkRead = pickRawWithConflict(option, [...NETWORK_KEYS], networkKey);
  if (networkRead.conflicting.length > 0) {
    problems.push(`network has conflicting aliases: ${networkRead.conflicting.join(", ")}`);
  }
  const networkRaw = pickRaw(option, [...NETWORK_KEYS]);
  const expected = matchNetwork(networkRaw, expectedNetwork);
  if (!expected.ok) problems.push(`network is ${expected.normalised ?? "missing"}, expected ${KITE_NETWORKS[expectedNetwork].caip2}`);
  const chainId = chainIdFromNetworkField(networkRaw);
  if (chainId === undefined) problems.push("network does not carry a parseable EIP-155 chain id");

  const assetRead = pickStringWithConflict(option, [...ASSET_KEYS], (raw) => {
    if (typeof raw !== "string" || !isAddress(raw)) return undefined;
    return getAddress(raw);
  });
  if (assetRead.conflicting.length > 0) problems.push(`asset has conflicting aliases: ${assetRead.conflicting.join(", ")}`);
  const assetRaw = assetRead.value;
  if (assetRaw === undefined || !isAddress(assetRaw)) problems.push("asset is missing or not a valid EVM address");

  const payToRead = pickStringWithConflict(option, [...PAY_TO_KEYS], (raw) => {
    if (typeof raw !== "string" || !isAddress(raw)) return undefined;
    return getAddress(raw);
  });
  if (payToRead.conflicting.length > 0) problems.push(`payTo has conflicting aliases: ${payToRead.conflicting.join(", ")}`);
  const payToRaw = payToRead.value;
  if (payToRaw === undefined || !isAddress(payToRaw)) problems.push("payTo is missing or not a valid EVM address");
  if (
    expectedPayTo !== undefined &&
    payToRaw !== undefined &&
    isAddress(payToRaw) &&
    isAddress(expectedPayTo) &&
    !isAddressEqual(payToRaw, expectedPayTo)
  ) {
    problems.push(`payTo ${payToRaw} differs from the configured expected receiver ${expectedPayTo}`);
  }

  if (unsafeIntegerFields(option, [...AMOUNT_ALIASES]).length > 0) {
    problems.push("amount was sent as a JSON number above 2^53 and has already been rounded");
  }
  const amountRead = pickStringWithConflict(option, [...AMOUNT_ALIASES]);
  if (amountRead.conflicting.length > 0) problems.push(`amount has conflicting aliases: ${amountRead.conflicting.join(", ")}`);
  const amount = decimal(amountRead.value, "amount", problems);

  const extra = snapshotOwnRecord(option["extra"] ?? option["eip712"] ?? option["domain"]);
  const domainName = extra === undefined ? undefined : pickString(extra, ["name"]);
  const domainVersion = extra === undefined ? undefined : pickString(extra, ["version"]);
  if (domainName === undefined) problems.push("extra.name is missing");
  if (domainVersion === undefined) problems.push("extra.version is missing");

  if (unsafeIntegerFields(option, ["maxTimeoutSeconds", "max_timeout_seconds"]).length > 0) {
    problems.push("maxTimeoutSeconds was sent as an unsafe JSON number");
  }
  const timeoutRaw = pickString(option, ["maxTimeoutSeconds", "max_timeout_seconds"]);
  const timeoutSeconds = timeoutRaw === undefined ? undefined : Number.parseInt(timeoutRaw, 10);
  if (timeoutRaw === undefined || !/^\d+$/.test(timeoutRaw) || timeoutSeconds === undefined || !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < MIN_VALIDITY_SECONDS) {
    problems.push(`maxTimeoutSeconds must be an integer >= ${MIN_VALIDITY_SECONDS}, got ${JSON.stringify(timeoutRaw ?? null)}`);
  }

  if (problems.length > 0 || chainId === undefined || assetRaw === undefined || payToRaw === undefined || amount === undefined || domainName === undefined || domainVersion === undefined || timeoutSeconds === undefined) {
    return { ok: false, problems };
  }

  return {
    ok: true,
    value: {
      option,
      resource: envelope["resource"],
      network: KITE_NETWORKS[expectedNetwork].caip2,
      chainId,
      asset: getAddress(assetRaw),
      payTo: getAddress(payToRaw),
      amount,
      domainName,
      domainVersion,
      timeoutSeconds,
    },
  };
}

/** Decode the 402 challenge and require one economically unambiguous payable option. */
export function readQuote(
  challengeHeader: string | undefined,
  expectedNetwork: KiteNetworkName,
  expectedPayTo?: string,
): QuoteRead {
  if (challengeHeader === undefined) return { ok: false, problems: ["the 402 response carried no PAYMENT-REQUIRED header"] };
  const decoded = decodeHeaderValue(challengeHeader);
  if (!decoded.ok) return { ok: false, problems: [`PAYMENT-REQUIRED did not decode: ${decoded.error}`] };
  const envelope = snapshotOwnRecord(decoded.value);
  if (envelope === undefined) return { ok: false, problems: ["PAYMENT-REQUIRED decoded to a non-object"] };
  const options = pickPaymentOptions(envelope);
  if (options.length === 0) return { ok: false, problems: ["the challenge advertises no payment option"] };

  const clean: PayQuote[] = [];
  const rejected: string[] = [];
  options.forEach((option, index) => {
    const read = quoteFromOption(option, envelope, expectedNetwork, expectedPayTo);
    if (read.ok) clean.push(read.value);
    else rejected.push(`option ${index}: ${read.problems.join(", ")}`);
  });
  if (clean.length === 0) return { ok: false, problems: rejected };
  const conflicts = conflictingQuoteProblems(clean);
  if (conflicts.length > 0) {
    return { ok: false, problems: [...rejected, ...conflicts] };
  }
  return { ok: true, value: clean[0] as PayQuote };
}

export interface BuiltPayment {
  readonly authorization: TransferWithAuthorization;
  readonly signature: Hex;
  readonly payload: Record<string, unknown>;
  readonly header: string;
  readonly signer: Hex;
}

/** Build and locally sign a payment payload. No network call happens here. */
export async function buildPayment(
  quote: PayQuote,
  privateKey: Hex,
  nowSeconds: number,
  nonce: Hex,
): Promise<BuiltPayment> {
  const account = privateKeyToAccount(privateKey);
  const authorization: TransferWithAuthorization = {
    from: account.address,
    to: quote.payTo,
    value: quote.amount,
    validAfter: 0n,
    validBefore: BigInt(nowSeconds + quote.timeoutSeconds),
    nonce,
  };
  const signature = await account.signTypedData({
    domain: {
      name: quote.domainName,
      version: quote.domainVersion,
      chainId: quote.chainId,
      verifyingContract: quote.asset,
    },
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: "TransferWithAuthorization",
    message: authorization,
  });
  const payload: Record<string, unknown> = {
    x402Version: 2,
    ...(quote.resource === undefined ? {} : { resource: quote.resource }),
    accepted: quote.option,
    payload: {
      authorization: {
        from: authorization.from,
        to: authorization.to,
        value: authorization.value.toString(),
        validAfter: authorization.validAfter.toString(),
        validBefore: authorization.validBefore.toString(),
        nonce: authorization.nonce,
      },
      signature,
    },
  };
  return {
    authorization,
    signature,
    payload,
    header: encodeHeaderValue(payload),
    signer: account.address,
  };
}

function txHashFrom(value: unknown, depth = 0): string | undefined {
  if (depth > 3) return undefined;
  if (typeof value === "string") return /^0x[0-9a-fA-F]{64}$/.test(value) ? value : undefined;
  const record = snapshotOwnRecord(value);
  if (record === undefined) return undefined;
  for (const key of ["txHash", "transactionHash", "hash", "tx", "transaction"]) {
    const found = txHashFrom(ownValue(record, key), depth + 1);
    if (found !== undefined) return found;
  }
  for (const key of ["receipt", "settlement", "paymentResponse", "response"]) {
    const found = txHashFrom(ownValue(record, key), depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function successFlag(value: unknown, depth = 0): boolean | undefined {
  if (depth > 3) return undefined;
  const record = snapshotOwnRecord(value);
  if (record === undefined) return undefined;
  for (const key of ["success", "ok", "settled"]) {
    const candidate = ownValue(record, key);
    if (typeof candidate === "boolean") return candidate;
  }
  for (const key of ["receipt", "settlement", "paymentResponse", "response"]) {
    const nested = successFlag(ownValue(record, key), depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/** Parse a `PAYMENT-RESPONSE` header without trusting any of its self-reports. */
export function readPaymentResponse(raw: string | undefined): PaymentResponseObservation {
  if (raw === undefined) {
    return { present: false, decoded: false, success: false, txHash: null, error: "no PAYMENT-RESPONSE header" };
  }
  const decoded = decodeHeaderValue(raw);
  if (!decoded.ok) {
    return { present: true, decoded: false, success: false, txHash: null, error: decoded.error };
  }
  const value = snapshotOwnRecord(decoded.value);
  const txHash = txHashFrom(value) ?? null;
  const flag = successFlag(value);
  // A hash with no explicit success flag is not evidence: the header can be
  // produced before settlement, or by a service that echoes a stale hash.
  if (flag !== true) {
    return {
      present: true,
      decoded: true,
      success: false,
      txHash,
      error: flag === false ? "PAYMENT-RESPONSE reported success=false" : "PAYMENT-RESPONSE has no explicit success=true",
    };
  }
  if (txHash === null) {
    return { present: true, decoded: true, success: false, txHash: null, error: "PAYMENT-RESPONSE has no 0x-prefixed 32-byte transaction hash" };
  }
  return { present: true, decoded: true, success: true, txHash };
}

interface RpcCallResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

async function rpcCall(
  rpcUrl: string,
  method: string,
  params: readonly unknown[],
  fetcher: LiveRpcFetcher,
  timeoutMs: number,
): Promise<RpcCallResult> {
  try {
    const response = await fetcher(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { ok: false, error: `RPC returned HTTP ${response.status}` };
    let parsed: unknown;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      return { ok: false, error: "RPC response is not JSON" };
    }
    const envelope = snapshotOwnRecord(parsed);
    if (envelope === undefined) return { ok: false, error: "RPC response is not a JSON object" };
    if (Object.hasOwn(envelope, "error") && envelope["error"] !== undefined && envelope["error"] !== null) {
      return { ok: false, error: `RPC error: ${JSON.stringify(envelope["error"])}` };
    }
    if (!Object.hasOwn(envelope, "result")) return { ok: false, error: "RPC response has no result" };
    return { ok: true, result: envelope["result"] };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function addressTopic(address: Hex): string {
  return `0x${"0".repeat(24)}${getAddress(address).slice(2).toLowerCase()}`;
}

/** Canonical hex block tag from a receipt, or undefined when unusable. */
function canonicalBlockNumber(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^0[xX][0-9a-fA-F]+$/.test(value)) return undefined;
  const digits = value.slice(2).replace(/^0+/, "");
  if (digits.length > 64) return undefined;
  return `0x${digits.length === 0 ? "0" : digits.toLowerCase()}`;
}

interface TransferMatch {
  readonly matched: boolean;
  readonly logIndex?: number;
}

function findTransfer(receipt: Record<string, unknown>, quote: PayQuote, from: Hex): TransferMatch {
  const logs = receipt["logs"];
  if (!Array.isArray(logs)) return { matched: false };
  const expectedFrom = addressTopic(from);
  const expectedTo = addressTopic(quote.payTo);
  for (let index = 0; index < logs.length; index += 1) {
    const log = snapshotOwnRecord(logs[index]);
    if (log === undefined) continue;
    const address = log["address"];
    if (typeof address !== "string" || !isAddress(address) || !isAddressEqual(address, quote.asset)) continue;
    const topics = log["topics"];
    if (!Array.isArray(topics) || topics.length < 3) continue;
    const topic0 = topics[0];
    const topic1 = topics[1];
    const topic2 = topics[2];
    if (typeof topic0 !== "string" || topic0.toLowerCase() !== TRANSFER_TOPIC) continue;
    if (typeof topic1 !== "string" || topic1.toLowerCase() !== expectedFrom) continue;
    if (typeof topic2 !== "string" || topic2.toLowerCase() !== expectedTo) continue;
    const data = log["data"];
    if (typeof data !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(data)) continue;
    if (hexToBigInt(data as Hex) === quote.amount) return { matched: true, logIndex: index };
  }
  return { matched: false };
}

/** Verify that the tx hash from the receipt is a successful, matching transfer. */
export async function verifySettlement(
  txHash: string,
  quote: PayQuote,
  payer: Hex,
  rpcUrl: string,
  fetcher: LiveRpcFetcher,
  timeoutMs: number,
  expectedChainId: number,
): Promise<ChainObservation> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    return { kind: "checked", ok: false, detail: `invalid transaction hash ${JSON.stringify(txHash)}` };
  }
  // The RPC endpoint itself must be on the network we intended to pay on.
  // Without this, a testnet key + mainnet quote + misconfigured RPC could
  // produce a perfectly matching Transfer log on the wrong chain.
  const chainCall = await rpcCall(rpcUrl, "eth_chainId", [], fetcher, timeoutMs);
  if (!chainCall.ok) {
    return { kind: "checked", ok: false, detail: `cannot verify chain id: ${chainCall.error ?? "RPC call failed"}` };
  }
  const chainHex = chainCall.result;
  if (typeof chainHex !== "string" || !/^0x[0-9a-fA-F]+$/.test(chainHex)) {
    return { kind: "checked", ok: false, detail: `eth_chainId returned a non-hex value: ${JSON.stringify(chainHex)}` };
  }
  const observedChainId = Number.parseInt(chainHex.slice(2), 16);
  if (!Number.isSafeInteger(observedChainId) || observedChainId !== expectedChainId) {
    return {
      kind: "checked",
      ok: false,
      detail: `RPC chain id ${observedChainId} does not match expected ${expectedChainId}`,
    };
  }

  const call = await rpcCall(rpcUrl, "eth_getTransactionReceipt", [txHash], fetcher, timeoutMs);
  if (!call.ok) return { kind: "checked", ok: false, detail: call.error ?? "RPC call failed" };
  const receipt = snapshotOwnRecord(call.result);
  if (receipt === undefined) return { kind: "checked", ok: false, detail: "the RPC returned no transaction receipt" };
  // A receipt returned for a different transaction would still carry a valid
  // status and Transfer log. Bind the receipt to the exact hash we asked for,
  // its to-address to the quoted asset, and its block number to the later
  // authorizationState query.
  const receiptHash = receipt["transactionHash"];
  if (
    typeof receiptHash !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(receiptHash) ||
    receiptHash.toLowerCase() !== txHash.toLowerCase()
  ) {
    return {
      kind: "checked",
      ok: false,
      detail: `receipt transactionHash ${JSON.stringify(receiptHash ?? null)} does not match the requested transaction ${txHash}`,
    };
  }
  const receiptTo = receipt["to"];
  if (
    typeof receiptTo !== "string" ||
    !isAddress(receiptTo) ||
    !isAddressEqual(receiptTo, quote.asset)
  ) {
    return {
      kind: "checked",
      ok: false,
      detail: `receipt to ${JSON.stringify(receiptTo ?? null)} does not match the payment asset ${quote.asset}`,
    };
  }
  const blockNumber = canonicalBlockNumber(receipt["blockNumber"]);
  if (blockNumber === undefined) {
    return {
      kind: "checked",
      ok: false,
      detail: `receipt has no usable hex blockNumber: ${JSON.stringify(receipt["blockNumber"] ?? null)}`,
    };
  }
  const status = receipt["status"];
  if (status !== "0x1" && status !== "0x01") {
    return { kind: "checked", ok: false, detail: `transaction status is ${JSON.stringify(status ?? null)}, not success (0x1)` };
  }
  const transfer = findTransfer(receipt, quote, payer);
  if (!transfer.matched) {
    return {
      kind: "checked",
      ok: false,
      detail: "receipt succeeded but no ERC-20 Transfer log matches this payer, payee, asset and amount",
    };
  }
  return {
    kind: "checked",
    ok: true,
    detail: `receipt status 0x1; matching Transfer log ${String(transfer.logIndex ?? 0)} in block ${blockNumber}`,
    blockNumber,
  };
}

export const AUTHORIZATION_STATE_ABI = [
  {
    type: "function",
    name: "authorizationState",
    stateMutability: "view",
    inputs: [
      { name: "authorizer", type: "address" },
      { name: "nonce", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

/**
 * Strict ABI bool decoding. Solidity encodes `false` as 32 zero bytes and
 * `true` as 31 zero bytes followed by 0x01; a non-canonical word such as
 * 0x...02 is not a valid boolean and must never be read as "consumed".
 */
export function decodeAuthorizationState(result: unknown): boolean | undefined {
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(result)) return undefined;
  const word = result.slice(2);
  if (word === "0".repeat(64)) return false;
  if (word === `${"0".repeat(63)}1`) return true;
  return undefined;
}

/**
 * EIP-3009 `authorizationState(address authorizer, bytes32 nonce)` tells
 * whether the exact signed authorization was consumed on chain. A matching
 * ERC-20 Transfer log alone cannot prove that the facilitator used *our*
 * signed nonce: it could have transferred from a different pool while our
 * authorization remained reusable (and therefore replayable).
 */
export async function verifyAuthorizationState(
  asset: Hex,
  payer: Hex,
  nonce: Hex,
  rpcUrl: string,
  fetcher: LiveRpcFetcher,
  timeoutMs: number,
  blockTag: string,
): Promise<AuthorizationStateObservation> {
  if (!isAddress(asset) || !isAddress(payer) || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
    return { kind: "checked", ok: false, detail: "invalid authorizationState arguments" };
  }
  const block = canonicalBlockNumber(blockTag);
  if (block === undefined) {
    return { kind: "checked", ok: false, detail: "invalid settlement block tag for authorizationState" };
  }
  const data = encodeFunctionData({
    abi: AUTHORIZATION_STATE_ABI,
    functionName: "authorizationState",
    args: [payer, nonce],
  });
  // Query at the settlement block, never "latest": a nonce consumed by a later
  // transaction would otherwise make an unrelated transfer look authorised.
  const call = await rpcCall(rpcUrl, "eth_call", [{ to: asset, data }, block], fetcher, timeoutMs);
  if (!call.ok) {
    return {
      kind: "checked",
      ok: false,
      detail: `cannot read authorizationState: ${call.error ?? "RPC call failed"}`,
    };
  }
  const consumed = decodeAuthorizationState(call.result);
  if (consumed === undefined) {
    return {
      kind: "checked",
      ok: false,
      detail: `authorizationState returned a non-canonical ABI bool: ${JSON.stringify(call.result)}`,
    };
  }
  if (!consumed) {
    return {
      kind: "checked",
      ok: false,
      detail: "authorizationState(payer, nonce) is false: this signed nonce was not consumed by settlement",
    };
  }
  return {
    kind: "checked",
    ok: true,
    detail: `authorizationState(payer, nonce)=true at block ${block}: the signed EIP-3009 nonce was consumed by the settlement`,
  };
}

function secretLeaks(
  reportable: unknown,
  secrets: readonly (string | undefined)[],
): readonly string[] {
  // The quote carries bigint amounts; serialise them as decimal strings so a
  // valid report never crashes on a type JSON cannot represent.
  const text = JSON.stringify(reportable, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  const names = ["payer private key", "raw EIP-712 signature", "PAYMENT-SIGNATURE header"];
  const leaked: string[] = [];
  secrets.forEach((secret, index) => {
    if (secret === undefined || secret.length === 0) return;
    if (text.includes(secret) || text.toLowerCase().includes(secret.toLowerCase())) leaked.push(names[index] ?? `secret ${index}`);
  });
  return leaked;
}

/**
 * Execute one explicit live payment and return sanitised observations.
 *
 * A transport failure while submitting is reported as `runnerError` rather
 * than a seller verdict: no paid request reached the service, so blaming the
 * seller would be dishonest. HTTP 4xx/5xx *is* a response and stays a verdict.
 */
export async function runLivePayment(options: LivePaymentOptions): Promise<LivePaymentResult> {
  const timeoutMs = options.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new TypeError("live payment timeoutMs must be a positive integer within timer range");
  }
  if (!Object.hasOwn(KITE_NETWORKS, options.network)) {
    throw new TypeError(`runLivePayment: unknown network ${String(options.network)}`);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(options.privateKey)) {
    throw new TypeError("runLivePayment: privateKey must be a 0x-prefixed 32-byte hex string");
  }

  const header = findHeader(options.challenge.headers, "payment-required");
  const quoteRead = readQuote(header, options.network, options.expectedPayTo);
  const quote = quoteRead.ok ? quoteRead.value : undefined;
  const nowSeconds = options.now === undefined ? Math.floor(Date.now() / 1000) : options.now();
  const nonce =
    options.nonce === undefined
      ? toHex(crypto.getRandomValues(new Uint8Array(32)))
      : options.nonce();
  if (!/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
    throw new TypeError("runLivePayment: nonce factory must return a 0x-prefixed 32-byte hex string");
  }

  const preflight = [...(options.preflight ?? [])];
  let built: BuiltPayment | undefined;
  let authorizationResults: readonly CheckResult[] = [];
  let authorizationError: string | undefined;
  if (preflight.length > 0) {
    authorizationError = "blocked by preflight failures; nothing was signed";
  } else if (quote !== undefined) {
    try {
      built = await buildPayment(quote, options.privateKey, nowSeconds, nonce);
      authorizationResults = await checkAuthorization({
        challengeHeader: header,
        paymentHeader: built.header,
        expectedNetwork: options.network,
        now: nowSeconds,
        ...(options.expectedPayTo === undefined ? {} : { expectedPayTo: options.expectedPayTo }),
      });
    } catch (error) {
      authorizationError = `local authorisation could not be built: ${error instanceof Error ? error.message : String(error)}`;
    }
  } else {
    authorizationError = "no payable quote was available; nothing was signed";
  }

  const fetcher: LiveFetcher = options.fetcher ?? ((url, init) => fetch(url, init));
  let submission: SubmissionObservation = { attempted: false, status: null };
  let runnerError: string | undefined;
  let responseHeader: string | undefined;
  const authorizationVerified =
    authorizationError === undefined &&
    built !== undefined &&
    authorizationResults.length > 0 &&
    authorizationResults.every((result) => result.level !== "critical" || result.status === "pass");
  if (built !== undefined && authorizationVerified) {
    submission = { attempted: true, status: null };
    try {
      const response = await fetcher(options.url, {
        method: "GET",
        headers: { accept: "application/json", "payment-signature": built.header },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const responseHeaders = headerRecord(response.headers);
      submission = { attempted: true, status: response.status };
      responseHeader = findHeader(responseHeaders, "payment-response");
    } catch (error) {
      runnerError = `paid request transport failure: ${error instanceof Error ? error.message : String(error)}`;
      submission = { attempted: false, status: null, error: runnerError };
    }
  } else if (built !== undefined) {
    submission = { attempted: false, status: null, error: "local C3 self-check failed; nothing was submitted" };
  }

  const paymentResponse = readPaymentResponse(responseHeader);

  let chain: ChainObservation;
  let authorizationState: AuthorizationStateObservation;
  if (options.chainVerify === false) {
    const detail = "caller disabled chain verification (--no-chain-verify)";
    chain = { kind: "disabled", detail };
    authorizationState = { kind: "disabled", detail };
  } else if (quote === undefined || paymentResponse.txHash === null || !paymentResponse.success) {
    chain = { kind: "no-rpc", detail: "no trustworthy transaction hash to verify" };
    authorizationState = { kind: "no-rpc", detail: "no trustworthy settlement to check authorization state against" };
  } else {
    const rpcUrl =
      options.rpcUrl ??
      (options.network === "testnet" ? (KITE_NETWORKS.testnet.rpcUrl ?? undefined) : undefined);
    if (rpcUrl === undefined) {
      const detail = `no confirmed RPC endpoint for ${KITE_NETWORKS[options.network].caip2}; supply KITE_RPC_URL or --rpc-url`;
      chain = { kind: "no-rpc", detail };
      authorizationState = { kind: "no-rpc", detail };
    } else {
      const rpcFetcher = options.rpcFetcher ?? ((url, init) => fetch(url, init));
      const payer = built?.signer ?? ("" as Hex);
      chain = await verifySettlement(
        paymentResponse.txHash,
        quote,
        payer,
        rpcUrl,
        rpcFetcher,
        timeoutMs,
        KITE_NETWORKS[options.network].chainId,
      );
      if (chain.kind !== "checked" || !chain.ok) {
        authorizationState = {
          kind: "no-rpc",
          detail: "the chain receipt did not verify; no authorization-state check was performed",
        };
      } else if (chain.blockNumber === undefined || built === undefined) {
        authorizationState = {
          kind: "no-rpc",
          detail: "no canonical settlement block; authorization-state cannot be bound to this transaction",
        };
      } else {
        authorizationState = await verifyAuthorizationState(
          quote.asset,
          payer,
          nonce,
          rpcUrl,
          rpcFetcher,
          timeoutMs,
          chain.blockNumber,
        );
      }
    }
  }

  const reportable = {
    authorizationResults,
    quote,
    payer: built?.signer,
    submission,
    paymentResponse,
    chain,
    authorizationState,
    runnerError,
  };
  const leaked = secretLeaks(reportable, [options.privateKey, built?.signature, built?.header]);
  const input: LivePaymentInput = {
    preflight,
    keyConfigured: true,
    quoteProblems: quoteRead.ok ? [] : [...quoteRead.problems],
    authorization: { results: authorizationResults, ...(authorizationError === undefined ? {} : { error: authorizationError }) },
    submission,
    paymentResponse,
    chain,
    authorizationState,
    secrecy: { leakedFields: leaked },
  };

  return {
    results: checkLivePayment(input),
    authorizationResults,
    quote,
    payer: built?.signer ?? getAddress("0x0000000000000000000000000000000000000000"),
    submission,
    paymentResponse,
    chain,
    authorizationState,
    runnerError,
    leakedFields: leaked,
  };
}

/** Human-readable quote summary for JSON reports; contains no secret data. */
export function quoteSummary(quote: PayQuote | undefined): Record<string, unknown> | undefined {
  if (quote === undefined) return undefined;
  return {
    network: quote.network,
    chainId: quote.chainId,
    asset: quote.asset,
    payTo: quote.payTo,
    amount: quote.amount.toString(),
    domain: { name: quote.domainName, version: quote.domainVersion },
    maxTimeoutSeconds: quote.timeoutSeconds,
  };
}
