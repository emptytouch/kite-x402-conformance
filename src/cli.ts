#!/usr/bin/env node
import { readFile } from "node:fs/promises";

import { Command, CommanderError } from "commander";
import pc from "picocolors";
import { isAddress } from "viem";

import { checkAuthorization } from "./checks/c3-authorization.js";
import { ERROR_POLICIES, type ErrorPolicy } from "./checks/c6-facilitator-errors.js";
import { formatJUnitReport } from "./report/junit.js";
import { formatSarifReport } from "./report/sarif.js";
import { parseManifest } from "./manifest.js";
import { runManifestProbes } from "./probes/manifest.js";
import { checkChallenge } from "./checks/c2-challenge.js";
import type { CheckResult } from "./checks/types.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { KITE_NETWORKS, networkByName, type KiteNetworkName } from "./networks.js";
import { runLivePayment, quoteSummary } from "./live/pay.js";
import { probeEnvironment } from "./probes/environment.js";
import { runFacilitatorErrorProbes } from "./probes/facilitator-errors.js";
import { runReplayProbes } from "./probes/replay.js";
import { runSandboxSettlementProbes } from "./probes/settlement-order.js";
import { C6_DEFECTS, isC6Defect, type C6Defect } from "./sandbox/error-seller.js";
import { C5_DEFECTS, isC5Defect, type C5Defect } from "./sandbox/replay-seller.js";
import { SANDBOX_DEFECTS, isSandboxDefect, type SandboxDefect } from "./sandbox/seller.js";
import { decodeHeaderValue, encodeHeaderValue } from "./wire.js";

export const VERSION = "0.2.0";

const EXIT = {
  ok: 0,
  criticalFail: 1,
  warningFail: 2,
  runtimeError: 3,
} as const;

interface Summary {
  readonly pass: number;
  readonly fail: number;
  readonly skip: number;
  readonly criticalFail: number;
  readonly warningFail: number;
}

function summarise(results: readonly CheckResult[]): Summary {
  const failed = results.filter((result) => result.status === "fail");
  return {
    pass: results.filter((result) => result.status === "pass").length,
    fail: failed.length,
    skip: results.filter((result) => result.status === "skip").length,
    criticalFail: failed.filter((result) => result.level === "critical").length,
    warningFail: failed.filter((result) => result.level === "warning").length,
  };
}

function exitCodeFor(summary: Summary): number {
  if (summary.criticalFail > 0) return EXIT.criticalFail;
  if (summary.warningFail > 0) return EXIT.warningFail;
  return EXIT.ok;
}

/**
 * A `skip` on a critical assertion means nothing was verified. `authorize`
 * must not hand CI a green light for an ERC-6492 payload whose three signature
 * assertions were consciously not evaluated.
 */
function exitCodeForAuthorization(summary: Summary, results: readonly CheckResult[]): number {
  const verdict = exitCodeFor(summary);
  if (verdict !== EXIT.ok) return verdict;
  return results.some((result) => result.status === "skip" && result.level === "critical")
    ? EXIT.runtimeError
    : EXIT.ok;
}

type Reporter = "terminal" | "json" | "junit" | "sarif";
const REPORTERS: readonly Reporter[] = ["terminal", "json", "junit", "sarif"];

interface ReporterOptions {
  readonly json?: boolean;
  readonly reporter?: string;
}

/**
 * `--json` predates `--reporter` and stays as its alias. Conflicting flags
 * are a caller error (exit 3), never a silent choice of one output format:
 * a CI job parsing JSON while the tool prints XML would read nothing.
 */
function resolveReporter(options: ReporterOptions): Reporter | undefined {
  const explicit = options.reporter;
  if (explicit !== undefined && !REPORTERS.includes(explicit as Reporter)) return undefined;
  if (options.json === true && explicit !== undefined && explicit !== "json") return undefined;
  if (explicit !== undefined) return explicit as Reporter;
  return options.json === true ? "json" : "terminal";
}

/**
 * All-skip results carry no verified assertions. Never let them exit 0 —
 * that would tell CI "conformant" when nothing was actually checked.
 */
function exitCodeForManifest(summary: Summary, source: string): number {
  if (source === "unknown")
    return EXIT.runtimeError; // independence could not be established
  if (summary.pass === 0 && summary.skip > 0) return EXIT.runtimeError;
  return exitCodeFor(summary);
}

function label(result: CheckResult): string {
  if (result.status === "pass") return pc.green("PASS");
  if (result.status === "fail") {
    return result.level === "critical" ? pc.red("FAIL") : pc.yellow("FAIL");
  }
  return pc.dim("SKIP");
}

function printHuman(
  target: string,
  network: KiteNetworkName,
  results: readonly CheckResult[],
  notes: readonly string[] = [],
): void {
  const summary = summarise(results);
  console.log(`${pc.bold("x402conf")} ${pc.dim(`v${VERSION}`)}`);
  console.log(`target  ${target}`);
  console.log(`network ${networkByName(network).caip2}${networkByName(network).verified ? "" : pc.yellow(" (unverified endpoints)")}`);
  console.log("");

  for (const result of results) {
    console.log(`${label(result)}  ${pc.dim(result.id)}  ${result.title}`);
    console.log(`      ${pc.dim(result.detail)}`);
  }

  console.log("");
  for (const note of notes) console.log(pc.dim(note));
  const line = `${summary.pass} passed, ${summary.fail} failed, ${summary.skip} skipped`;
  console.log(summary.criticalFail > 0 ? pc.red(line) : summary.warningFail > 0 ? pc.yellow(line) : pc.green(line));
  if (summary.skip > 0) {
    console.log(pc.dim("skipped checks were not evaluated; they are not evidence of success"));
  }
}

interface EmitInput {
  readonly command: "check" | "authorize" | "verify" | "verify-replay" | "verify-manifest" | "verify-errors" | "doctor";
  readonly target: string;
  readonly network: KiteNetworkName;
  readonly results: readonly CheckResult[];
  readonly reporter: Reporter;
  readonly extra?: Record<string, unknown>;
  readonly notes?: readonly string[];
  readonly exitCodeOverride?: (summary: Summary) => number;
  readonly durationMs?: number;
}

function emit(input: EmitInput): number {
  const summary = summarise(input.results);
  if (input.reporter === "json") {
    console.log(
      JSON.stringify(
        {
          tool: "x402conf",
          version: VERSION,
          command: input.command,
          target: input.target,
          network: networkByName(input.network).caip2,
          ...input.extra,
          summary,
          results: input.results,
        },
        null,
        2,
      ),
    );
  } else if (input.reporter === "junit") {
    console.log(
      formatJUnitReport({
        tool: "x402conf",
        version: VERSION,
        command: input.command,
        target: input.target,
        network: networkByName(input.network).caip2,
        results: input.results,
        notes: input.notes,
        durationMs: input.durationMs,
      }),
    );
  } else if (input.reporter === "sarif") {
    console.log(
      formatSarifReport({
        tool: "x402conf",
        version: VERSION,
        command: input.command,
        target: input.target,
        network: networkByName(input.network).caip2,
        results: input.results,
        notes: input.notes,
        durationMs: input.durationMs,
      }),
    );
  } else {
    printHuman(input.target, input.network, input.results, input.notes);
  }
  // The reporter never influences the verdict: the same results produce the
  // same exit code in terminal, JSON, JUnit and SARIF modes.
  return input.exitCodeOverride === undefined ? exitCodeFor(summary) : input.exitCodeOverride(summary);
}

function resolveNetwork(raw: string | undefined, config: Config): KiteNetworkName | undefined {
  const network = (raw ?? config.network) as KiteNetworkName;
  return Object.hasOwn(KITE_NETWORKS, network) ? network : undefined;
}

/** Read `--payment-signature @path` as well as an inline value. */
async function resolveInlineOrFile(raw: string): Promise<string> {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("@")) return trimmed;
  return (await readFile(trimmed.slice(1), "utf8")).trim();
}

interface FetchedResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
}

async function fetchResponse(url: string, timeoutMs: number): Promise<FetchedResponse> {
  const response = await fetch(url, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return { status: response.status, headers };
}

function parseInteger(raw: string, minimum: number): number | undefined {
  if (!/^\d+$/.test(raw.trim())) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : undefined;
}

interface CheckOptions {
  network?: string;
  timeout?: string;
  json?: boolean;
  reporter?: string;
  expectedPayTo?: string;
  pay?: boolean;
  chainVerify?: boolean;
  rpcUrl?: string;
}

async function runCheck(
  url: string,
  options: CheckOptions,
  config: Config,
): Promise<number> {
  const reporter = resolveReporter(options);
  if (reporter === undefined) {
    console.error(pc.red(`--reporter must be one of ${REPORTERS.join(", ")}; --json is the json alias`));
    return EXIT.runtimeError;
  }
  const started = Date.now();
  const network = resolveNetwork(options.network, config);
  if (network === undefined) {
    console.error(pc.red(`unknown network "${options.network ?? ""}"; expected mainnet or testnet`));
    return EXIT.runtimeError;
  }

  const timeoutMs = parseInteger(options.timeout ?? "10000", 1);
  if (timeoutMs === undefined) {
    console.error(pc.red(`invalid --timeout "${options.timeout ?? ""}"`));
    return EXIT.runtimeError;
  }

  if (options.pay === true && config.payerPrivateKey === undefined) {
    console.error(pc.red("--pay requires KITE_PAYER_PRIVATE_KEY (a 0x-prefixed 32-byte hex key)"));
    console.error(pc.dim("no request was signed or submitted; set the variable explicitly to opt in to live payment"));
    return EXIT.runtimeError;
  }
  if (options.rpcUrl !== undefined) {
    try {
      const parsed = new URL(options.rpcUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("unsupported protocol");
    } catch {
      console.error(pc.red(`invalid --rpc-url "${options.rpcUrl}"; expected an http(s) URL`));
      return EXIT.runtimeError;
    }
  }

  const expectedPayTo = options.expectedPayTo ?? config.expectedPayTo;
  // The environment path validates this through config.ts; a CLI flag bypasses
  // that schema and would otherwise surface as a seller conformance failure.
  if (expectedPayTo !== undefined && !isAddress(expectedPayTo)) {
    console.error(pc.red(`--expected-pay-to must be a 0x-prefixed EVM address, got ${JSON.stringify(expectedPayTo)}`));
    return EXIT.runtimeError;
  }

  let fetched: FetchedResponse;
  try {
    fetched = await fetchResponse(url, timeoutMs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(pc.red(`request failed: ${message}`));
    console.error(pc.dim("no checks ran; this is a transport failure, not a conformance verdict"));
    return EXIT.runtimeError;
  }

  const results = checkChallenge({
    status: fetched.status,
    headers: fetched.headers,
    expectedNetwork: network,
    ...(expectedPayTo ? { expectedPayTo } : {}),
  });

  if (options.pay !== true) {
    return emit({
      command: "check",
      target: url,
      network,
      results,
      reporter,
      notes: ["dry-run: no signature, no payment, no chain call; pass --pay to opt in to live settlement"],
      durationMs: Date.now() - started,
    });
  }

  const key = config.payerPrivateKey as string;
  const rpcUrl = options.rpcUrl ?? config.rpcUrl;
  const blocking = results
    .filter((result) => result.status === "fail" && result.level === "critical")
    .map((result) => `c2 critical failure: ${result.id}`);

  let live: Awaited<ReturnType<typeof runLivePayment>>;
  try {
    live = await runLivePayment({
      url,
      challenge: fetched,
      network,
      privateKey: key as `0x${string}`,
      timeoutMs,
      ...(expectedPayTo === undefined ? {} : { expectedPayTo }),
      preflight: blocking,
      chainVerify: options.chainVerify,
      ...(rpcUrl === undefined ? {} : { rpcUrl }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(pc.red(`live payment runner failed: ${message}`));
    console.error(pc.dim("no conformance verdict was produced; this is a runner error, not a seller result"));
    return EXIT.runtimeError;
  }

  const emitted = [...results, ...live.results];
  const notes = [
    "live mode: opt-in --pay with KITE_PAYER_PRIVATE_KEY; the key and raw signature are never printed",
    live.chain.kind === "checked" && live.authorizationState.kind === "checked"
      ? "chain verification performed against eth_getTransactionReceipt (transactionHash, to, status, ERC-20 Transfer log and block number) and authorizationState(authorizer, nonce) at the settlement block"
      : `no full chain verification: ${live.chain.kind === "checked" ? live.authorizationState.detail : live.chain.detail}`,
    "a C7 pass describes this one payment attempt; it is not a security audit of the service",
    "without chain verification the command exits 3: no on-chain settlement evidence was produced",
  ];
  if (live.runnerError !== undefined) notes.push(live.runnerError);

  return emit({
    command: "check",
    target: url,
    network,
    results: emitted,
    reporter,
    extra: {
      live: {
        mode: "live",
        payer: live.payer,
        quote: quoteSummary(live.quote),
        authorization: { results: live.authorizationResults },
        submission: live.submission,
        paymentResponse: live.paymentResponse,
        chain: live.chain,
        authorizationState: live.authorizationState,
        ...(live.runnerError === undefined ? {} : { runnerError: live.runnerError }),
      },
    },
    notes,
    exitCodeOverride: (summary) => {
      if (live.runnerError !== undefined) return EXIT.runtimeError;
      const verdict = exitCodeFor(summary);
      // C7 exists to produce settlement evidence. A skipped chain or nonce check
      // means no such evidence was produced; exiting 0 would tell CI "verified".
      if (
        (live.chain.kind !== "checked" || live.authorizationState.kind !== "checked") &&
        summary.fail === 0
      ) {
        return EXIT.runtimeError;
      }
      return verdict;
    },
    durationMs: Date.now() - started,
  });
}

interface AuthorizeOptions {
  network?: string;
  timeout?: string;
  json?: boolean;
  reporter?: string;
  paymentSignature?: string;
  challenge?: string;
  now?: string;
  minValidity?: string;
  maxWindow?: string;
}

async function runAuthorize(url: string | undefined, options: AuthorizeOptions, config: Config): Promise<number> {
  const reporter = resolveReporter(options);
  if (reporter === undefined) {
    console.error(pc.red(`--reporter must be one of ${REPORTERS.join(", ")}; --json is the json alias`));
    return EXIT.runtimeError;
  }
  const started = Date.now();
  const network = resolveNetwork(options.network, config);
  if (network === undefined) {
    console.error(pc.red(`unknown network "${options.network ?? ""}"; expected mainnet or testnet`));
    return EXIT.runtimeError;
  }

  if (options.paymentSignature === undefined) {
    console.error(pc.red("--payment-signature is required: pass the header value, or @path to a file holding it"));
    console.error(pc.dim("capture it from a client run: examples/mock-payer.ts prints one for the demo seller"));
    return EXIT.runtimeError;
  }
  if (url !== undefined && options.challenge !== undefined) {
    console.error(pc.red("pass either a URL or --challenge <path>, not both"));
    return EXIT.runtimeError;
  }
  if (url === undefined && options.challenge === undefined) {
    console.error(pc.red("nothing to check: pass a URL to fetch the challenge from, or --challenge <path>"));
    return EXIT.runtimeError;
  }

  const timeoutMs = parseInteger(options.timeout ?? "10000", 1);
  if (timeoutMs === undefined) {
    console.error(pc.red(`invalid --timeout "${options.timeout ?? ""}"`));
    return EXIT.runtimeError;
  }

  const now = options.now === undefined ? Math.floor(Date.now() / 1000) : parseInteger(options.now, 1);
  if (now === undefined) {
    console.error(pc.red(`invalid --now "${options.now ?? ""}"; expected unix seconds`));
    return EXIT.runtimeError;
  }

  const minValidity = options.minValidity === undefined ? undefined : parseInteger(options.minValidity, 0);
  if (options.minValidity !== undefined && minValidity === undefined) {
    console.error(pc.red(`invalid --min-validity "${options.minValidity}"; expected a non-negative integer`));
    return EXIT.runtimeError;
  }
  const maxWindow = options.maxWindow === undefined ? undefined : parseInteger(options.maxWindow, 1);
  if (options.maxWindow !== undefined && maxWindow === undefined) {
    console.error(pc.red(`invalid --max-window "${options.maxWindow}"; expected a positive integer`));
    return EXIT.runtimeError;
  }

  let paymentHeader: string;
  try {
    paymentHeader = await resolveInlineOrFile(options.paymentSignature);
  } catch (error) {
    console.error(pc.red(`cannot read payment signature: ${error instanceof Error ? error.message : String(error)}`));
    return EXIT.runtimeError;
  }

  let challengeHeader: string | undefined;
  let target: string;
  if (options.challenge !== undefined) {
    try {
      challengeHeader = (await readFile(options.challenge, "utf8")).trim();
    } catch (error) {
      console.error(pc.red(`cannot read challenge file: ${error instanceof Error ? error.message : String(error)}`));
      return EXIT.runtimeError;
    }
    target = `challenge:${options.challenge}`;
  } else {
    const source = url as string;
    let fetched: FetchedResponse;
    try {
      fetched = await fetchResponse(source, timeoutMs);
    } catch (error) {
      console.error(pc.red(`request failed: ${error instanceof Error ? error.message : String(error)}`));
      console.error(pc.dim("no checks ran; this is a transport failure, not a conformance verdict"));
      return EXIT.runtimeError;
    }
    challengeHeader = fetched.headers["payment-required"];
    target = source;
  }

  const results = await checkAuthorization({
    challengeHeader,
    paymentHeader,
    expectedNetwork: network,
    now,
    ...(minValidity === undefined ? {} : { minValiditySeconds: minValidity }),
    ...(maxWindow === undefined ? {} : { maxWindowSeconds: maxWindow }),
  });

  return emit({
    command: "authorize",
    target,
    network,
    results,
    reporter,
    extra: { evaluatedAt: now },
    exitCodeOverride: (summary) => exitCodeForAuthorization(summary, results),
    durationMs: Date.now() - started,
  });
}

interface VerifyOptions {
  defect?: string;
  timeout?: string;
  json?: boolean;
  reporter?: string;
}

/**
 * C4 sandbox verification. The sandbox seller is synthetic and the
 * facilitator is a local mock: a pass is evidence about settlement *order*
 * in this sandbox, never about a real chain or real funds.
 */
async function runVerify(options: VerifyOptions): Promise<number> {
  const reporter = resolveReporter(options);
  if (reporter === undefined) {
    console.error(pc.red(`--reporter must be one of ${REPORTERS.join(", ")}; --json is the json alias`));
    return EXIT.runtimeError;
  }
  const started = Date.now();
  const rawDefect = options.defect ?? "none";
  if (!isSandboxDefect(rawDefect)) {
    console.error(pc.red(`unknown --defect "${rawDefect}"; expected one of: ${SANDBOX_DEFECTS.join(", ")}`));
    return EXIT.runtimeError;
  }
  const defect: SandboxDefect = rawDefect;
  const timeoutMs = parseInteger(options.timeout ?? "5000", 1);
  if (timeoutMs === undefined) {
    console.error(pc.red(`invalid --timeout "${options.timeout ?? ""}"`));
    return EXIT.runtimeError;
  }

  let run: Awaited<ReturnType<typeof runSandboxSettlementProbes>>;
  try {
    run = await runSandboxSettlementProbes({ defect, timeoutMs });
  } catch (error) {
    console.error(pc.red(`sandbox verification failed: ${error instanceof Error ? error.message : String(error)}`));
    console.error(pc.dim("this is a runner/transport failure, not a conformance verdict"));
    return EXIT.runtimeError;
  }

  const notes = [
    "sandbox only: mock upstream + mock facilitator, no real chain, no funds",
    "upstreamCalled / settled come from mock request logs, never from seller headers",
  ];
  return emit({
    command: "verify",
    target: `sandbox:${defect}`,
    network: "testnet",
    results: run.results,
    reporter,
    extra: {
      sandbox: {
        defect,
        endpoints: run.endpoints,
        observations: run.observations,
        captures: run.captures,
      },
    },
    notes,
    durationMs: Date.now() - started,
  });
}

interface ReplayVerifyOptions {
  defect?: string;
  timeout?: string;
  json?: boolean;
  reporter?: string;
}

/**
 * C5 sandbox verification: three replay scenarios against a stateful
 * synthetic seller. The cache, facilitator and upstream are local mocks, so a
 * pass is evidence about replay handling in this sandbox, never about real
 * chain state or funds.
 */
async function runReplayVerify(options: ReplayVerifyOptions): Promise<number> {
  const reporter = resolveReporter(options);
  if (reporter === undefined) {
    console.error(pc.red(`--reporter must be one of ${REPORTERS.join(", ")}; --json is the json alias`));
    return EXIT.runtimeError;
  }
  const started = Date.now();
  const rawDefect = options.defect ?? "none";
  if (!isC5Defect(rawDefect)) {
    console.error(pc.red(`unknown --defect "${rawDefect}"; expected one of: ${C5_DEFECTS.join(", ")}`));
    return EXIT.runtimeError;
  }
  const defect: C5Defect = rawDefect;
  const timeoutMs = parseInteger(options.timeout ?? "5000", 1);
  if (timeoutMs === undefined) {
    console.error(pc.red(`invalid --timeout "${options.timeout ?? ""}"`));
    return EXIT.runtimeError;
  }

  let run: Awaited<ReturnType<typeof runReplayProbes>>;
  try {
    run = await runReplayProbes({ defect, timeoutMs });
  } catch (error) {
    console.error(pc.red(`replay verification failed: ${error instanceof Error ? error.message : String(error)}`));
    console.error(pc.dim("this is a runner/transport failure, not a conformance verdict"));
    return EXIT.runtimeError;
  }

  const notes = [
    "sandbox only: stateful seller + independent mock cache/facilitator/upstream, no real funds",
    "settled / upstreamCalled / cacheHit come from mock logs, never from seller headers",
    "a cache hit that also settled is reported under sandbox.contradictions",
  ];
  return emit({
    command: "verify-replay",
    target: `sandbox:${defect}`,
    network: "testnet",
    results: run.results,
    reporter,
    extra: {
      sandbox: {
        defect,
        endpoints: run.endpoints,
        observations: run.observations,
        captures: run.captures,
        contradictions: run.contradictions,
      },
    },
    notes,
    durationMs: Date.now() - started,
  });
}

interface ErrorVerifyOptions {
  policy?: string;
  defect?: string;
  timeout?: string;
  json?: boolean;
  reporter?: string;
}

/**
 * C6 sandbox verification: four facilitator failures (unreachable / timeout,
 * at verify and at settle) against the synthetic seller. A pass says the
 * seller followed the configured error policy under those injected faults;
 * no real facilitator or funds are involved.
 */
async function runVerifyErrors(options: ErrorVerifyOptions): Promise<number> {
  const reporter = resolveReporter(options);
  if (reporter === undefined) {
    console.error(pc.red(`--reporter must be one of ${REPORTERS.join(", ")}; --json is the json alias`));
    return EXIT.runtimeError;
  }
  const started = Date.now();
  const rawPolicy = options.policy ?? "402";
  if (!(ERROR_POLICIES as readonly string[]).includes(rawPolicy)) {
    console.error(pc.red(`unknown --policy "${rawPolicy}"; expected one of: ${ERROR_POLICIES.join(", ")}`));
    return EXIT.runtimeError;
  }
  const policy: ErrorPolicy = rawPolicy as ErrorPolicy;
  const rawDefect = options.defect ?? "none";
  if (!isC6Defect(rawDefect)) {
    console.error(pc.red(`unknown --defect "${rawDefect}"; expected one of: ${C6_DEFECTS.join(", ")}`));
    return EXIT.runtimeError;
  }
  const defect: C6Defect = rawDefect;
  const timeoutMs = parseInteger(options.timeout ?? "500", 1);
  if (timeoutMs === undefined || timeoutMs > 2_147_483_647) {
    console.error(pc.red(`invalid --timeout "${options.timeout ?? ""}"`));
    return EXIT.runtimeError;
  }

  let run: Awaited<ReturnType<typeof runFacilitatorErrorProbes>>;
  try {
    run = await runFacilitatorErrorProbes({ policy, defect, timeoutMs });
  } catch (error) {
    console.error(pc.red(`facilitator-error verification failed: ${error instanceof Error ? error.message : String(error)}`));
    console.error(pc.dim("this is a runner/transport failure, not a conformance verdict"));
    return EXIT.runtimeError;
  }

  const notes = [
    "sandbox only: faulty mock facilitator + synthetic seller, no real chain, no funds",
    "upstreamCalled / settled come from mock request logs, never from seller headers",
    `--policy ${policy}: a compliant seller answers ${policy === "402" ? "402" : "5xx"} on dependency failure`,
  ];
  return emit({
    command: "verify-errors",
    target: `sandbox:${defect}`,
    network: "testnet",
    results: run.results,
    reporter,
    extra: {
      errors: {
        policy,
        defect,
        endpoints: run.endpoints,
        observations: run.observations,
        captures: run.captures,
      },
    },
    notes,
    durationMs: Date.now() - started,
  });
}

interface ManifestVerifyOptions {
  manifest?: string;
  manifestUrl?: string;
  baseUrl?: string;
  timeout?: string;
  source?: string;
  json?: boolean;
  reporter?: string;
}

/**
 * Whether a hostname is a loopback address after normalisation.
 *
 * A service must not label its own echoed manifest as an independent
 * `well-known` source just by writing the loopback address differently. The
 * old string set missed `localhost.` (trailing dot), any `127/8` address and
 * `0.0.0.0`, all of which route to the same machine as `127.0.0.1`.
 */
function isLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host === "0.0.0.0" || host === "::" || host === "[::]") return true;
  // IPv6 loopback, with or without URL brackets.
  if (host === "::1" || host === "[::1]") return true;
  // IPv4-mapped IPv6 loopback. WHATWG URL rewrites [::ffff:127.0.0.1] to
  // [::ffff:7f00:1], so accept both the dotted and hexadecimal forms.
  const v4MappedDotted = /^\[?::ffff:(\d+\.\d+\.\d+\.\d+)\]?$/.exec(host);
  if (v4MappedDotted !== null) return isLoopbackHost(v4MappedDotted[1]!);
  const v4MappedHex = /^\[?::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]?$/.exec(host);
  if (v4MappedHex !== null) {
    // The last two 16-bit groups are the IPv4 address in hex (7f00:1 = 127.0.0.1).
    const high = Number.parseInt(v4MappedHex[1]!, 16);
    const low = Number.parseInt(v4MappedHex[2]!, 16);
    const dotted = `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
    return isLoopbackHost(dotted);
  }
  // The whole 127/8 block is loopback, not just 127.0.0.1.
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (octets !== null) {
    const [a, b] = [Number(octets[1]), Number(octets[2])];
    return a === 127 || (a === 0 && b === 0 && Number(octets[3]) === 0 && Number(octets[4]) === 0);
  }
  return false;
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    if (left.origin === right.origin) return true;
    // Different spellings of the same loopback machine are not independent
    // sources, even though their origins differ as strings.
    return (
      left.protocol === right.protocol &&
      isLoopbackHost(left.hostname) &&
      isLoopbackHost(right.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * C1 verification: parse a manifest from an independent source, probe each
 * declared endpoint over real HTTP and compare the two. No payment, no chain
 * state, no settlement — this is a black-box consistency check, not live
 * settlement evidence.
 */
async function runVerifyManifest(
  options: ManifestVerifyOptions,
): Promise<number> {
  const reporter = resolveReporter(options);
  if (reporter === undefined) {
    console.error(pc.red(`--reporter must be one of ${REPORTERS.join(", ")}; --json is the json alias`));
    return EXIT.runtimeError;
  }
  const started = Date.now();
  if ((options.manifest === undefined) === (options.manifestUrl === undefined)) {
    console.error(pc.red("pass exactly one of --manifest <path> or --manifest-url <url>"));
    return EXIT.runtimeError;
  }
  if (options.baseUrl === undefined || options.baseUrl.length === 0) {
    console.error(pc.red("--base-url <url> is required"));
    return EXIT.runtimeError;
  }

  const timeoutMs = parseInteger(options.timeout ?? "10000", 1);
  if (timeoutMs === undefined) {
    console.error(pc.red(`invalid --timeout "${options.timeout ?? ""}"`));
    return EXIT.runtimeError;
  }

  let text: string;
  let source: "static-file" | "well-known" | "unknown";
  if (options.manifest !== undefined) {
    try {
      text = await readFile(options.manifest, "utf8");
    } catch (error) {
      console.error(pc.red(`cannot read manifest: ${error instanceof Error ? error.message : String(error)}`));
      return EXIT.runtimeError;
    }
    source = "static-file";
    const explicit = options.source;
    if (explicit !== undefined && explicit !== "static-file") {
      console.error(pc.red(`--source ${explicit} contradicts a local --manifest file`));
      return EXIT.runtimeError;
    }
  } else {
    const url = options.manifestUrl as string;
    // A manifest fetched from the same origin as the endpoints under test is
    // not independent evidence: the service could simply echo its challenge.
    // The well-known label also requires the canonical path, not just any URL.
    let isWellKnownPath = false;
    try {
      isWellKnownPath = new URL(url).pathname === "/.well-known/x402";
    } catch {
      // handled below by fetch failing on an invalid URL
    }
    source =
      sameOrigin(url, options.baseUrl) || !isWellKnownPath ? "unknown" : "well-known";
    const explicit = options.source;
    if (explicit !== undefined && explicit !== source) {
      console.error(pc.red(`--source ${explicit} contradicts manifest origin resolution (${source})`));
      return EXIT.runtimeError;
    }
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { accept: "application/json, text/yaml, text/plain" },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        console.error(pc.red(`manifest fetch returned HTTP ${response.status}`));
        return EXIT.runtimeError;
      }
      text = await response.text();
    } catch (error) {
      console.error(pc.red(`cannot fetch manifest: ${error instanceof Error ? error.message : String(error)}`));
      return EXIT.runtimeError;
    }
  }

  const parsed = parseManifest(text);
  if (!parsed.ok) {
    console.error(pc.red(`manifest parse failed: ${parsed.error}`));
    console.error(pc.dim("this is a parse error, not a conformance verdict; no checks ran"));
    return EXIT.runtimeError;
  }

  let run: Awaited<ReturnType<typeof runManifestProbes>>;
  try {
    run = await runManifestProbes({
      entries: parsed.entries,
      baseUrl: options.baseUrl,
      source,
      timeoutMs,
    });
  } catch (error) {
    console.error(pc.red(`manifest probe failed: ${error instanceof Error ? error.message : String(error)}`));
    console.error(pc.dim("this is a runner/transport failure, not a conformance verdict"));
    return EXIT.runtimeError;
  }

  const notes = [
    "real HTTP probes: manifest vs the 402 challenges the service actually returns",
    "no payment, no settlement, no chain state — not live settlement evidence",
  ];
  if (source === "unknown") {
    notes.push("manifest came from the same origin as the target; C1 source check is skipped, not passed");
  }
  return emit({
    command: "verify-manifest",
    target: options.baseUrl,
    network: "testnet",
    results: run.results,
    reporter,
    extra: {
      manifest: {
        source: run.source,
        baseUrl: run.baseUrl,
        entries: parsed.entries,
        probes: run.probes,
      },
    },
    notes,
    exitCodeOverride: (summary) => exitCodeForManifest(summary, source),
    durationMs: Date.now() - started,
  });
}

const program = new Command();
program
  .name("x402conf")
  .description("Black-box conformance checks for x402 paid HTTP APIs on the Kite chain")
  .version(VERSION);

// Commander exits 1 on usage errors (unknown option, missing value, extra
// argument) by default. In this CLI 1 means "critical conformance failure",
// so a typo would be reported to CI as a verdict against the seller. Turn
// Commander's own errors into exceptions and map them to the documented
// runtime-error code 3; help/version still exit 0.
program.exitOverride();

function loadConfigOrExit(): Config | undefined {
  try {
    return loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(pc.red(error.message));
      process.exitCode = EXIT.runtimeError;
      return undefined;
    }
    throw error;
  }
}

program
  .command("check")
  .description("run conformance checks against one endpoint (C2: 402 challenge structure)")
  .argument("<url>", "endpoint URL to check, e.g. http://localhost:8080/v1/echo")
  .option("--network <network>", "expected Kite network: mainnet | testnet")
  .option("--timeout <ms>", "request timeout in milliseconds", "10000")
  .option("--expected-pay-to <address>", "fail if the challenge advertises a different receiver")
  .option("--pay", "explicit opt-in: sign with KITE_PAYER_PRIVATE_KEY, pay the endpoint and report settlement evidence")
  .option("--no-chain-verify", "skip chain verification (report marks c7.chain skip and exits 3, never 0)")
  .option("--rpc-url <url>", "override the RPC used for chain verification")
  .option("--json", "alias for --reporter json")
  .option("--reporter <format>", `output format: ${REPORTERS.join(" | ")} (default: terminal)`)
  .action(async (url: string, options: CheckOptions) => {
    const config = loadConfigOrExit();
    if (config === undefined) return;
    process.exitCode = await runCheck(url, options, config);
  });

program
  .command("authorize")
  .description("verify a PAYMENT-SIGNATURE payload against a challenge (C3: EIP-712 domain and EIP-3009 signature)")
  .argument("[url]", "endpoint to fetch the challenge from; omit when --challenge is given")
  .option("--payment-signature <value>", "PAYMENT-SIGNATURE header value, or @path to a file holding it")
  .option("--challenge <path>", "saved PAYMENT-REQUIRED payload (base64 header value or raw JSON) instead of fetching")
  .option("--network <network>", "expected Kite network: mainnet | testnet")
  .option("--timeout <ms>", "request timeout in milliseconds", "10000")
  .option("--now <unixSeconds>", "evaluate the validity window at this timestamp instead of the current time")
  .option("--min-validity <seconds>", "required remaining validity; defaults to 6, as the reference facilitator does")
  .option("--max-window <seconds>", "advisory cap on the remaining replay window; defaults to maxTimeoutSeconds")
  .option("--json", "alias for --reporter json")
  .option("--reporter <format>", `output format: ${REPORTERS.join(" | ")} (default: terminal)`)
  .action(async (url: string | undefined, options: AuthorizeOptions) => {
    const config = loadConfigOrExit();
    if (config === undefined) return;
    process.exitCode = await runAuthorize(url, options, config);
  });

program
  .command("verify")
  .description("run C4 settlement-order probes against the built-in sandbox (no real funds)")
  // Commander accepts excess positional arguments by default. Declaring a
  // variadic sink and rejecting it ourselves keeps the documented exit code
  // 3 for usage errors; otherwise `verify free-access` silently becomes
  // `verify` and prints a misleading 12/12 PASS.
  .argument("[unexpected...]", "no positional arguments; use --defect <mode>")
  .option("--defect <mode>", `inject one settlement bug: ${SANDBOX_DEFECTS.join(" | ")}`, "none")
  .option("--timeout <ms>", "per-request timeout in milliseconds", "5000")
  .option("--json", "alias for --reporter json (raw mock logs included)")
  .option("--reporter <format>", `output format: ${REPORTERS.join(" | ")} (default: terminal)`)
  .action(async (unexpected: string[], options: VerifyOptions) => {
    if (unexpected.length > 0) {
      console.error(pc.red(`verify takes no positional arguments; got: ${unexpected.join(" ")}`));
      console.error(pc.dim("use --defect <mode> to inject a settlement bug"));
      process.exitCode = EXIT.runtimeError;
      return;
    }
    process.exitCode = await runVerify(options);
  });

program
  .command("verify-replay")
  .description("run C5 replay/idempotency probes against the built-in sandbox (no real funds)")
  // Same Commander trap as `verify`: without a variadic sink, an accidental
  // positional argument is discarded and the honest sandbox runs anyway.
  .argument("[unexpected...]", "no positional arguments; use --defect <mode>")
  .option("--defect <mode>", `inject one replay bug: ${C5_DEFECTS.join(" | ")}`, "none")
  .option("--timeout <ms>", "per-request timeout in milliseconds", "5000")
  .option("--json", "alias for --reporter json (raw mock logs included)")
  .option("--reporter <format>", `output format: ${REPORTERS.join(" | ")} (default: terminal)`)
  .action(async (unexpected: string[], options: ReplayVerifyOptions) => {
    if (unexpected.length > 0) {
      console.error(pc.red(`verify-replay takes no positional arguments; got: ${unexpected.join(" ")}`));
      console.error(pc.dim("use --defect <mode> to inject a replay bug"));
      process.exitCode = EXIT.runtimeError;
      return;
    }
    process.exitCode = await runReplayVerify(options);
  });

program
  .command("verify-errors")
  .description("run C6 facilitator-failure probes against the built-in sandbox (no real funds)")
  .argument("[unexpected...]", "no positional arguments; use --policy / --defect")
  .option("--policy <402|5xx>", "expected seller response when the facilitator fails", "402")
  .option("--defect <mode>", `inject one error-handling bug: ${C6_DEFECTS.join(" | ")}`, "none")
  .option("--timeout <ms>", "per-request timeout in milliseconds", "500")
  .option("--json", "alias for --reporter json (raw mock logs included)")
  .option("--reporter <format>", `output format: ${REPORTERS.join(" | ")} (default: terminal)`)
  .action(async (unexpected: string[], options: ErrorVerifyOptions) => {
    if (unexpected.length > 0) {
      console.error(pc.red(`verify-errors takes no positional arguments; got: ${unexpected.join(" ")}`));
      console.error(pc.dim("use --policy <402|5xx> and --defect <mode>"));
      process.exitCode = EXIT.runtimeError;
      return;
    }
    process.exitCode = await runVerifyErrors(options);
  });

program
  .command("verify-manifest")
  .description("run C1 manifest consistency against real HTTP 402 probes (no payment, no chain state)")
  // Same Commander trap as the other verify commands: excess positional
  // arguments must be rejected instead of silently ignored.
  .argument("[unexpected...]", "no positional arguments; use --manifest / --manifest-url")
  .option("--manifest <path>", "local manifest file (source: static-file)")
  .option("--manifest-url <url>", "manifest URL, ideally on a different origin (source: well-known)")
  .option("--base-url <url>", "base URL of the service whose endpoints are probed")
  .option("--timeout <ms>", "per-request timeout in milliseconds", "10000")
  .option("--source <source>", "assert the manifest source: static-file | well-known | unknown")
  .option("--json", "alias for --reporter json (manifest, probes and results included)")
  .option("--reporter <format>", `output format: ${REPORTERS.join(" | ")} (default: terminal)`)
  .action(async (unexpected: string[], options: ManifestVerifyOptions) => {
    if (unexpected.length > 0) {
      console.error(pc.red(`verify-manifest takes no positional arguments; got: ${unexpected.join(" ")}`));
      console.error(pc.dim("use --manifest <path> or --manifest-url <url>"));
      process.exitCode = EXIT.runtimeError;
      return;
    }
    process.exitCode = await runVerifyManifest(options);
  });

interface DoctorOptions {
  timeout?: string;
  rpcUrl?: string;
  assetAddress?: string;
  json?: boolean;
  reporter?: string;
}

/**
 * C8 doctor. Exit codes follow the same contract as other commands: a
 * critical environment problem is 1, an advisory one (unconfirmed mainnet
 * endpoints) is 2, and a transport/probe failure is 3. A `skip` is never a
 * pass — an unset private key is reported as such, never as "ready to pay".
 */
async function runDoctor(options: DoctorOptions, config: Config): Promise<number> {
  const reporter = resolveReporter(options);
  if (reporter === undefined) {
    console.error(pc.red(`--reporter must be one of ${REPORTERS.join(", ")}; --json is the json alias`));
    return EXIT.runtimeError;
  }
  const started = Date.now();
  const timeoutMs = parseInteger(options.timeout ?? "5000", 1);
  if (timeoutMs === undefined || timeoutMs > 2_147_483_647) {
    console.error(pc.red(`invalid --timeout "${options.timeout ?? ""}"`));
    return EXIT.runtimeError;
  }
  if (options.assetAddress !== undefined && !isAddress(options.assetAddress)) {
    console.error(pc.red(`--asset-address must be a 0x-prefixed EVM address`));
    return EXIT.runtimeError;
  }

  let run: Awaited<ReturnType<typeof probeEnvironment>>;
  try {
    run = await probeEnvironment(config, {
      timeoutMs,
      ...(options.rpcUrl === undefined ? {} : { rpcUrl: options.rpcUrl }),
      ...(options.assetAddress === undefined ? {} : { assetAddress: options.assetAddress }),
    });
  } catch (error) {
    console.error(pc.red(`doctor probe failed: ${error instanceof Error ? error.message : String(error)}`));
    return EXIT.runtimeError;
  }

  const notes = [
    "doctor checks the local environment only; it never signs, pays or broadcasts a transaction",
    "unconfirmed endpoints are reported, never guessed — supply KITE_RPC_URL for mainnet",
    "private key presence is reported without ever reading its value into the output",
  ];
  return emit({
    command: "doctor",
    target: "environment",
    network: config.network,
    results: run.results,
    reporter,
    extra: { environment: run.input },
    notes,
    durationMs: Date.now() - started,
  });
}

program
  .command("networks")
  .description("list the Kite networks this build knows about")
  .action(() => {
    const config = loadConfigOrExit();
    if (config === undefined) return;
    console.log(`${"name".padEnd(10)}${"chainId".padEnd(10)}${"caip2".padEnd(16)}${"verified".padEnd(10)}rpc`);
    for (const network of Object.values(KITE_NETWORKS)) {
      const rpc = network.name === config.network && config.rpcUrl !== undefined ? config.rpcUrl : network.rpcUrl;
      console.log(
        `${network.name.padEnd(10)}${String(network.chainId).padEnd(10)}${network.caip2.padEnd(16)}${String(network.verified).padEnd(10)}${rpc ?? "(not configured)"}`,
      );
    }
    if (config.rpcUrl !== undefined) {
      console.log(`\nKITE_RPC_URL overrides rpc for ${config.network}; used by doctor and check --pay for read-only chain calls`);
    }
  });

program
  .command("doctor")
  .description("check local environment: network, RPC chain id, asset bytecode and config (no funds)")
  .option("--timeout <ms>", "RPC probe timeout in milliseconds", "5000")
  .option("--rpc-url <url>", "override the RPC URL to probe")
  .option("--asset-address <address>", "override the asset address whose bytecode is checked")
  .option("--json", "alias for --reporter json")
  .option("--reporter <format>", `output format: ${REPORTERS.join(" | ")} (default: terminal)`)
  .action(async (options: DoctorOptions) => {
    const config = loadConfigOrExit();
    if (config === undefined) return;
    process.exitCode = await runDoctor(options, config);
  });

program
  .command("decode")
  .description("decode a PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE header value for debugging")
  .argument("<value>", "raw header value")
  .action((value: string) => {
    const decoded = decodeHeaderValue(value);
    if (!decoded.ok) {
      console.error(pc.red(decoded.error));
      process.exitCode = EXIT.runtimeError;
      return;
    }
    console.log(JSON.stringify(decoded.value, null, 2));
    console.log(pc.dim(`re-encoded: ${encodeHeaderValue(decoded.value)}`));
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  // Help and version are successful exits, not errors. Commander throws them
  // once exitOverride is active; keep their code 0 and do not print them as a
  // failure on stderr.
  if (error instanceof CommanderError && error.exitCode === EXIT.ok) return;
  console.error(pc.red(error instanceof Error ? error.message : String(error)));
  process.exitCode = EXIT.runtimeError;
});
