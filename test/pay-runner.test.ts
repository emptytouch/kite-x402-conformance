import { execFile } from "node:child_process";
import { unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";
import { concat, encodeAbiParameters, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { checkAuthorization } from "../src/checks/c3-authorization.js";
import { TRANSFER_WITH_AUTHORIZATION_TYPES } from "../src/eip712.js";
import {
  buildPayment,
  readPaymentResponse,
  readQuote,
  runLivePayment,
  verifySettlement,
  type LiveFetcher,
  type LivePaymentOptions,
  type PayQuote,
} from "../src/live/pay.js";
import { encodeHeaderValue } from "../src/wire.js";

const execFileAsync = promisify(execFile);
const TEST_TIMEOUT = 30_000;
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
const account = privateKeyToAccount(KEY);
const PAYER = account.address;
const ERC6492_MAGIC = "0x6492649264926492649264926492649264926492649264926492649264926492";
const ASSET = "0x0f5d2fb29fb7d3cfee444a200298f468908cc942";
const PAY_TO = "0x1234567890123456789012345678901234567890";
const TX = `0x${"ab".repeat(32)}`;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const NONCE = `0x${"11".repeat(32)}` as const;
const NOW = 1_700_000_000;

function addressTopic(address: string): string {
  return `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
}

function challengeHeader(overrides: Record<string, unknown> = {}): string {
  return encodeHeaderValue({
    x402Version: 2,
    resource: { url: "http://seller.example/v1/echo" },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:2368",
        asset: ASSET,
        payTo: PAY_TO,
        amount: "1000",
        maxTimeoutSeconds: 120,
        extra: { name: "Demo USD", version: "1" },
        ...overrides,
      },
    ],
  });
}

function payableOption(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheme: "exact",
    network: "eip155:2368",
    asset: ASSET,
    payTo: PAY_TO,
    amount: "1000",
    maxTimeoutSeconds: 120,
    extra: { name: "Demo USD", version: "1" },
    ...overrides,
  };
}

function twoPayableOptionsHeader(second: Record<string, unknown>): string {
  return encodeHeaderValue({
    x402Version: 2,
    resource: { url: "http://seller.example/v1/echo" },
    accepts: [payableOption(), payableOption(second)],
  });
}

function receipt(status = "0x1", amount = "0x3e8", to = PAY_TO): Record<string, unknown> {
  return {
    status,
    blockNumber: "0x10",
    logs: [
      {
        address: ASSET,
        topics: [TRANSFER_TOPIC, addressTopic(PAYER), addressTopic(to)],
        data: amount,
      },
    ],
  };
}

function rpcResponse(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function chainAwareRpc(receiptResult: unknown, chainHex = "0x940") {
  return async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { method: string };
    return rpcResponse(body.method === "eth_chainId" ? chainHex : receiptResult);
  };
}

function happyQuote(): PayQuote {
  const read = readQuote(challengeHeader(), "testnet");
  if (!read.ok) throw new Error(read.problems.join("; "));
  return read.value;
}

interface Harness {
  readonly options: LivePaymentOptions;
  readonly httpCalls: { url: string; paymentSignature?: string }[];
  readonly rpcCalls: string[];
}

function harness(overrides: Partial<LivePaymentOptions> = {}): Harness {
  const httpCalls: { url: string; paymentSignature?: string }[] = [];
  const rpcCalls: string[] = [];
  const fetcher: LiveFetcher = async (url, init) => {
    const headers = init.headers as Record<string, string>;
    httpCalls.push({ url, ...(headers["payment-signature"] === undefined ? {} : { paymentSignature: headers["payment-signature"] }) });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "payment-response": encodeHeaderValue({ success: true, transaction: { hash: TX } }) },
    });
  };
  const network = overrides.network ?? "testnet";
  const options: LivePaymentOptions = {
    url: "http://seller.example/v1/echo",
    challenge: { status: 402, headers: { "payment-required": challengeHeader() } },
    network: "testnet",
    privateKey: KEY,
    timeoutMs: 5000,
    now: () => NOW,
    nonce: () => NONCE,
    fetcher,
    rpcFetcher: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { method: string; params: string[] };
      if (body.method === "eth_chainId") return rpcResponse(network === "mainnet" ? "0x93e" : "0x940");
      rpcCalls.push(body.params[0] ?? "");
      return rpcResponse(receipt());
    },
    ...overrides,
  };
  return { options, httpCalls, rpcCalls };
}

async function invokeCli(args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", ...args],
      { cwd: process.cwd(), timeout: TEST_TIMEOUT - 5_000, env: { ...process.env, ...env } },
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? -1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

async function startSeller(paidStatus: number, network = "eip155:2368"): Promise<{ server: Server; url: string; rpcUrl: string }> {
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    if (url === "/rpc" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        const call = JSON.parse(body) as { method: string };
        const result = call.method === "eth_chainId" ? (network === "eip155:2366" ? "0x93e" : "0x940") : receipt();
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
      });
      return;
    }
    const signed = request.headers["payment-signature"] !== undefined;
    if (!signed) {
      response.writeHead(402, { "payment-required": challengeHeader({ network }) });
      response.end("{}");
      return;
    }
    response.writeHead(paidStatus, {
      "payment-response": encodeHeaderValue({ success: paidStatus === 200, transaction: TX }),
    });
    response.end(JSON.stringify({ ok: paidStatus === 200 }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server has no port");
  const url = `http://127.0.0.1:${address.port}/v1/echo`;
  return { server, url, rpcUrl: `http://127.0.0.1:${address.port}/rpc` };
}

describe("C7 quote and payload builders", () => {
  it("reads a payable quote from the advertised option", () => {
    const read = readQuote(challengeHeader(), "testnet");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.chainId).toBe(2368);
    expect(read.value.amount).toBe(1000n);
    expect(read.value.payTo.toLowerCase()).toBe(PAY_TO.toLowerCase());
    expect(read.value.domainName).toBe("Demo USD");
    expect(read.value.timeoutSeconds).toBe(120);
  });

  it("rejects conflicting amount aliases instead of silently taking the first", () => {
    const read = readQuote(challengeHeader({ maxAmountRequired: "2000" }), "testnet");
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.problems.join(" ")).toContain("amount has conflicting aliases");
  });

  it("rejects a JSON number too large to represent exactly", () => {
    const raw = encodeHeaderValue({
      x402Version: 2,
      accepts: [{
        scheme: "exact", network: "eip155:2368", asset: ASSET, payTo: PAY_TO,
        amount: 9007199254740993, maxTimeoutSeconds: 120, extra: { name: "Demo USD", version: "1" },
      }],
    });
    const read = readQuote(raw, "testnet");
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.problems.join(" ")).toContain("already been rounded");
  });

  it.each([
    ["amount", "0"],
    ["network", "eip155:2366"],
    ["maxTimeoutSeconds", "3"],
  ])("rejects a quote with %s=%s", (field, value) => {
    const read = readQuote(challengeHeader({ [field]: value }), "testnet");
    expect(read.ok).toBe(false);
  });

  it("refuses to pay a receiver different from the configured one", () => {
    const read = readQuote(challengeHeader(), "testnet", "0x1111111111111111111111111111111111111111");
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.problems.join(" ")).toContain("differs from the configured expected receiver");
  });

  it("selects the clean option when an earlier advertised option is ambiguous", () => {
    const raw = encodeHeaderValue({
      x402Version: 2,
      accepts: [
        {
          scheme: "exact", network: "eip155:2368", asset: ASSET, payTo: PAY_TO,
          amount: "1000", maxAmountRequired: "2000", maxTimeoutSeconds: 120,
          extra: { name: "Demo USD", version: "1" },
        },
        {
          scheme: "exact", network: "eip155:2368", asset: ASSET, payTo: PAY_TO,
          amount: "1000", maxTimeoutSeconds: 120, extra: { name: "Demo USD", version: "1" },
        },
      ],
    });
    const read = readQuote(raw, "testnet");
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.value.amount).toBe(1000n);
  });

  it.each([
    ["payTo", { payTo: "0x3333333333333333333333333333333333333333" }, "payTo"],
    ["amount", { amount: "2000" }, "amount"],
    ["asset", { asset: "0x4444444444444444444444444444444444444444" }, "asset"],
    ["domain name", { extra: { name: "Other USD", version: "1" } }, "domainName"],
    ["domain version", { extra: { name: "Demo USD", version: "2" } }, "domainVersion"],
    ["timeout", { maxTimeoutSeconds: 180 }, "timeoutSeconds"],
  ])("rejects two payable options that disagree on %s", (_label, override, field) => {
    const read = readQuote(twoPayableOptionsHeader(override), "testnet");
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.problems.join(" ")).toContain("conflicting payable options");
      expect(read.problems.join(" ")).toContain(field);
    }
  });

  it("accepts multiple payable options when safety-bearing fields are equivalent", () => {
    const read = readQuote(
      twoPayableOptionsHeader({ description: "second option" }),
      "testnet",
    );
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.value.amount).toBe(1000n);
  });

  it("does not submit when advertised payable options conflict", async () => {
    const harnessed = harness({
      challenge: {
        status: 402,
        headers: {
          "payment-required": twoPayableOptionsHeader({
            payTo: "0x3333333333333333333333333333333333333333",
            amount: "2000",
          }),
        },
      },
    });
    const run = await runLivePayment(harnessed.options);
    expect(run.results.find((result) => result.id === "c7.quote")?.status).toBe("fail");
    expect(run.submission.attempted).toBe(false);
    expect(harnessed.httpCalls).toHaveLength(0);
  });

  it("builds a payload that passes all fourteen C3 assertions", async () => {
    const quote = happyQuote();
    const built = await buildPayment(quote, KEY, NOW, NONCE);
    expect(built.signer.toLowerCase()).toBe(PAYER.toLowerCase());
    const results = await checkAuthorization({
      challengeHeader: challengeHeader(),
      paymentHeader: built.header,
      expectedNetwork: "testnet",
      now: NOW,
    });
    expect(results).toHaveLength(14);
    expect(results.filter((result) => result.status === "fail")).toEqual([]);
    expect(JSON.stringify(results)).not.toContain(KEY);
    expect(JSON.stringify(results)).not.toContain(built.signature);
  });
});

describe("C7 response and chain readers", () => {
  it("extracts a tx hash from a nested transaction object", () => {
    const parsed = readPaymentResponse(encodeHeaderValue({ success: true, receipt: { transaction: { hash: TX } } }));
    expect(parsed).toMatchObject({ present: true, decoded: true, success: true, txHash: TX });
  });

  it("rejects success=false, a missing success flag, a bad hash and a missing header", () => {
    expect(readPaymentResponse(encodeHeaderValue({ success: false, txHash: TX })).success).toBe(false);
    const unflagged = readPaymentResponse(encodeHeaderValue({ txHash: TX }));
    expect(unflagged.success).toBe(false);
    expect(unflagged.error).toContain("no explicit success=true");
    expect(readPaymentResponse(encodeHeaderValue({ success: "true", txHash: TX })).success).toBe(false);
    expect(readPaymentResponse(encodeHeaderValue({ success: true, txHash: "0xabc" })).txHash).toBe(null);
    expect(readPaymentResponse(undefined).present).toBe(false);
  });

  it("verifies a receipt only when the Transfer log matches payer, payee, asset and amount", async () => {
    const quote = happyQuote();
    const ok = await verifySettlement(TX, quote, PAYER, "http://rpc.invalid", chainAwareRpc(receipt()), 5000, 2368);
    expect(ok.kind).toBe("checked");
    if (ok.kind === "checked") expect(ok.ok).toBe(true);

    for (const bad of [receipt("0x0"), receipt("0x1", "0x3e9"), receipt("0x1", "0x3e8", "0x1111111111111111111111111111111111111111")]) {
      const result = await verifySettlement(TX, quote, PAYER, "http://rpc.invalid", chainAwareRpc(bad), 5000, 2368);
      expect(result.kind === "checked" && result.ok).toBe(false);
    }
  });

  it("fails closed on an RPC error envelope", async () => {
    const quote = happyQuote();
    const fetcher = async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "no method" } }), { status: 200 });
    const result = await verifySettlement(TX, quote, PAYER, "http://rpc.invalid", fetcher, 5000, 2368);
    expect(result.kind === "checked" && result.ok).toBe(false);
  });

  it("refuses a matching receipt from an RPC on a different chain", async () => {
    const quote = happyQuote();
    const result = await verifySettlement(TX, quote, PAYER, "http://rpc.invalid", chainAwareRpc(receipt(), "0x93e"), 5000, 2368);
    expect(result.kind === "checked" && result.ok).toBe(false);
    if (result.kind === "checked") expect(result.detail).toContain("2366 does not match expected 2368");
  });
});

describe("C7 live runner", () => {
  it("runs the whole payment path with injected HTTP and RPC", async () => {
    const { options, httpCalls, rpcCalls } = harness();
    const run = await runLivePayment(options);
    const map = Object.fromEntries(run.results.map((result) => [result.id, result.status]));
    expect(map).toEqual({
      "c7.mode": "pass", "c7.quote": "pass", "c7.authorization": "pass",
      "c7.submission": "pass", "c7.receipt": "pass", "c7.chain": "pass", "c7.secrecy": "pass",
    });
    expect(httpCalls).toHaveLength(1);
    expect(httpCalls[0]?.paymentSignature).toBeDefined();
    expect(rpcCalls).toEqual([TX]);
    expect(run.payer.toLowerCase()).toBe(PAYER.toLowerCase());
  });

  it("marks chain verification as skipped, never passed, when disabled", async () => {
    const { options } = harness({ chainVerify: false });
    const run = await runLivePayment(options);
    const chain = run.results.find((result) => result.id === "c7.chain");
    expect(chain?.status).toBe("skip");
    expect(chain?.detail).toContain("--no-chain-verify");
  });

  it("does not submit when the local authorisation cannot be built", async () => {
    // A non-integer clock makes validBefore unrepresentable as uint256
    // seconds. The runner must report an authorisation failure rather than
    // submit a half-built payload and hope the service accepts it.
    const { options, httpCalls } = harness({ now: () => 1.5 });
    const run = await runLivePayment(options);
    expect(run.results.find((result) => result.id === "c7.authorization")?.status).toBe("fail");
    expect(run.authorizationResults).toEqual([]);
    expect(httpCalls).toHaveLength(0);
  });

  it("treats a second 402 as a submission failure and does not fetch a receipt", async () => {
    const fetcher: LiveFetcher = async () => new Response("{}", { status: 402 });
    const { options, rpcCalls } = harness({ fetcher });
    const run = await runLivePayment(options);
    expect(run.results.find((result) => result.id === "c7.submission")?.status).toBe("fail");
    expect(run.results.find((result) => result.id === "c7.receipt")?.status).toBe("skip");
    expect(rpcCalls).toEqual([]);
  });

  it("reports a submit transport failure as a runner error, not a seller verdict", async () => {
    const fetcher: LiveFetcher = async () => { throw new Error("socket closed"); };
    const { options } = harness({ fetcher });
    const run = await runLivePayment(options);
    expect(run.runnerError).toContain("socket closed");
    expect(run.submission.attempted).toBe(false);
  });

  it("blocks signing entirely when preflight reports a C2 failure", async () => {
    const { options, httpCalls, rpcCalls } = harness({ preflight: ["c2.status"] });
    const run = await runLivePayment(options);
    expect(run.results.find((result) => result.id === "c7.mode")?.status).toBe("fail");
    expect(run.authorizationResults).toEqual([]);
    expect(httpCalls).toEqual([]);
    expect(rpcCalls).toEqual([]);
  });

  it("never writes the private key, raw signature or payment header into its result", async () => {
    const { options } = harness();
    const run = await runLivePayment(options);
    const text = JSON.stringify(run, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
    expect(text).not.toContain(KEY);
    expect(text.toLowerCase()).not.toContain(KEY.slice(2).toLowerCase());
    const built = await buildPayment(happyQuote(), KEY, NOW, NONCE);
    expect(text).not.toContain(built.signature);
    expect(text).not.toContain(built.header);
    expect(run.leakedFields).toEqual([]);
  });

  it("does not submit when the C3 self-check itself throws", async () => {
    // now=0 is valid for buildPayment but checkAuthorization requires a
    // positive unix second. A crashing self-check must never fall through to
    // an empty `.every()` and submit the payload anyway.
    const { options, httpCalls, rpcCalls } = harness({ now: () => 0 });
    const run = await runLivePayment(options);
    expect(run.authorizationResults).toEqual([]);
    expect(run.results.find((result) => result.id === "c7.authorization")?.detail).toContain("positive `now`");
    expect(run.submission.attempted).toBe(false);
    expect(httpCalls).toEqual([]);
    expect(rpcCalls).toEqual([]);
  });

  it("rejects invalid nonce and private-key shapes before any request", async () => {
    const { options } = harness({ nonce: () => "0x1234" });
    await expect(runLivePayment(options)).rejects.toThrow(/nonce/);
    const second = harness({ privateKey: "0xabc" as `0x${string}` });
    await expect(runLivePayment(second.options)).rejects.toThrow(/privateKey/);
  });
});

describe("check --pay CLI contract", () => {
  it("exits 3 without a key and never signs or submits", async () => {
    const env = { KITE_PAYER_PRIVATE_KEY: "" };
    const result = await invokeCli(["check", "http://127.0.0.1:1/v1/echo", "--pay"], env);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("KITE_PAYER_PRIVATE_KEY");
    expect(result.stdout).not.toContain("passed,");
  }, TEST_TIMEOUT);

  it("a real local paid request with chain verification exits 0", async () => {
    const { server, url, rpcUrl } = await startSeller(200);
    try {
      const result = await invokeCli(["check", url, "--pay", "--rpc-url", rpcUrl, "--reporter", "json"], { KITE_PAYER_PRIVATE_KEY: KEY });
      expect(result.code).toBe(0);
      const report = JSON.parse(result.stdout) as { command: string; results: { id: string; status: string }[]; live: { chain: { kind: string } } };
      expect(report.command).toBe("check");
      expect(report.results.filter((entry) => entry.id.startsWith("c7."))).toHaveLength(7);
      expect(report.results.filter((entry) => entry.status === "fail")).toEqual([]);
      expect(report.live.chain.kind).toBe("checked");
      expect(result.stdout).not.toContain(KEY);
    } finally {
      server.close();
    }
  }, TEST_TIMEOUT);

  it("--no-chain-verify exits 3 instead of claiming verified settlement", async () => {
    const { server, url, rpcUrl } = await startSeller(200);
    try {
      const result = await invokeCli(
        ["check", url, "--pay", "--rpc-url", rpcUrl, "--no-chain-verify", "--reporter", "json"],
        { KITE_PAYER_PRIVATE_KEY: KEY },
      );
      expect(result.code).toBe(3);
      const report = JSON.parse(result.stdout) as { results: { id: string; status: string }[]; live: { chain: { kind: string } } };
      expect(report.live.chain.kind).toBe("disabled");
      expect(report.results.find((entry) => entry.id === "c7.chain")?.status).toBe("skip");
      expect(report.results.filter((entry) => entry.status === "fail")).toEqual([]);
    } finally {
      server.close();
    }
  }, TEST_TIMEOUT);

  it("KITE_RPC_URL is used for chain verification when --rpc-url is absent", async () => {
    // mainnet has no built-in RPC: if KITE_RPC_URL were ignored, c7.chain
    // would skip and the command would exit 3 despite a healthy local RPC.
    const { server, url, rpcUrl } = await startSeller(200, "eip155:2366");
    try {
      const result = await invokeCli(
        ["check", url, "--pay", "--network", "mainnet", "--reporter", "json"],
        { KITE_PAYER_PRIVATE_KEY: KEY, KITE_RPC_URL: rpcUrl },
      );
      expect(result.code).toBe(0);
      const report = JSON.parse(result.stdout) as { live: { chain: { kind: string }; quote: { chainId: number } } };
      expect(report.live.chain.kind).toBe("checked");
      expect(report.live.quote.chainId).toBe(2366);
    } finally {
      server.close();
    }
  }, TEST_TIMEOUT);

  it("a paid request answered with 402 exits 1 and never claims settlement", async () => {
    const { server, url, rpcUrl } = await startSeller(402);
    try {
      const result = await invokeCli(["check", url, "--pay", "--rpc-url", rpcUrl, "--reporter", "json"], { KITE_PAYER_PRIVATE_KEY: KEY });
      expect(result.code).toBe(1);
      const report = JSON.parse(result.stdout) as { results: { id: string; status: string }[] };
      expect(report.results.find((entry) => entry.id === "c7.submission")?.status).toBe("fail");
      expect(report.results.find((entry) => entry.id === "c7.receipt")?.status).toBe("skip");
      expect(result.stdout).not.toContain(KEY);
    } finally {
      server.close();
    }
  }, TEST_TIMEOUT);

  it("a non-http KITE_RPC_URL is rejected before any request", async () => {
    const result = await invokeCli(
      ["check", "http://127.0.0.1:1/v1/echo"],
      { KITE_RPC_URL: "ftp://rpc.invalid/rpc" },
    );
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("KITE_RPC_URL");
    expect(result.stderr).not.toContain("request failed");
  }, TEST_TIMEOUT);

  it("authorize with three critical signature checks skipped exits 3, not 0", async () => {
    const signature = await account.signTypedData({
      domain: { name: "Demo USD", version: "1", chainId: 2368, verifyingContract: ASSET as Hex },
      types: TRANSFER_WITH_AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: {
        from: PAYER as Hex, to: PAY_TO as Hex, value: 1000n, validAfter: 0n,
        validBefore: BigInt(NOW + 120), nonce: NONCE,
      },
    });
    const wrapped = concat([
      encodeAbiParameters(
        [{ type: "address" }, { type: "bytes" }, { type: "bytes" }],
        ["0xcafebabecafebabecafebabecafebabecafebabe", "0xdeadbeef", signature],
      ),
      ERC6492_MAGIC,
    ]);
    const payload = {
      x402Version: 2,
      accepted: {
        scheme: "exact", network: "eip155:2368", asset: ASSET, payTo: PAY_TO,
        amount: "1000", maxTimeoutSeconds: 120, extra: { name: "Demo USD", version: "1" },
      },
      payload: {
        authorization: {
          from: PAYER, to: PAY_TO, value: "1000", validAfter: "0",
          validBefore: String(NOW + 120), nonce: NONCE,
        },
        signature: wrapped,
      },
    };
    const signaturePath = join(tmpdir(), `x402conf-erc6492-${process.pid}-${Date.now()}.txt`);
    await writeFile(signaturePath, encodeHeaderValue(payload));
    const { server, url } = await startSeller(402);
    try {
      const result = await invokeCli(
        ["authorize", url, "--payment-signature", `@${signaturePath}`, "--now", String(NOW), "--reporter", "json"],
      );
      expect(result.code).toBe(3);
      const report = JSON.parse(result.stdout) as {
        results: { id: string; status: string; level: string }[];
      };
      expect(report.results.filter((entry) => entry.status === "fail")).toEqual([]);
      expect(report.results.filter((entry) => entry.status === "skip" && entry.level === "critical")).toHaveLength(3);
    } finally {
      server.close();
      await unlink(signaturePath);
    }
  }, TEST_TIMEOUT);
});
