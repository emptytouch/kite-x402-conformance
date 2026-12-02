import { describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import { probeEnvironment, type RpcFetcher } from "../src/probes/environment.js";

const ASSET = "0x0f5d2fb29fb7d3cfee444a200298f468908cc942";

function config(overrides: Partial<Config> = {}): Config {
  return {
    network: "testnet",
    rpcUrl: "https://rpc.invalid.example/",
    facilitatorUrl: undefined,
    assetAddress: undefined,
    expectedPayTo: undefined,
    payerPrivateKey: undefined,
    ...overrides,
  };
}

function status(id: string, results: readonly { id: string; status: string }[]): string | undefined {
  return results.find((entry) => entry.id === id)?.status;
}

function rpcFetcher(replies: Readonly<Record<string, unknown>>): {
  fetcher: RpcFetcher;
  calls: { method: string; params: readonly unknown[] }[];
} {
  const calls: { method: string; params: readonly unknown[] }[] = [];
  const fetcher: RpcFetcher = async (_url, init) => {
    const body = JSON.parse(String(init.body ?? "{}")) as { method: string; params: readonly unknown[] };
    calls.push({ method: body.method, params: body.params });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: replies[body.method] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetcher, calls };
}

describe("doctor RPC probe", () => {
  it("reads chainId and asset bytecode from validated JSON-RPC replies", async () => {
    const { fetcher, calls } = rpcFetcher({ eth_chainId: "0x940", eth_getCode: "0x60016000" });
    const run = await probeEnvironment(config({ assetAddress: ASSET }), { fetcher });
    expect(status("c8.chain-id", run.results)).toBe("pass");
    expect(status("c8.asset-code", run.results)).toBe("pass");
    expect(calls.map((call) => call.method)).toEqual(["eth_chainId", "eth_getCode"]);
    expect(calls[1]?.params).toEqual([ASSET, "latest"]);
  });

  it("treats 0x as no deployed bytecode", async () => {
    const { fetcher } = rpcFetcher({ eth_chainId: "0x940", eth_getCode: "0x" });
    const run = await probeEnvironment(config({ assetAddress: ASSET }), { fetcher });
    expect(status("c8.asset-code", run.results)).toBe("fail");
  });

  it("a JSON-RPC error object fails closed", async () => {
    const fetcher: RpcFetcher = async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "no method" } }), {
        status: 200,
      });
    const run = await probeEnvironment(config(), { fetcher });
    expect(status("c8.rpc-reachable", run.results)).toBe("fail");
    expect(status("c8.chain-id", run.results)).toBe("skip");
  });

  it("non-JSON and HTML replies are reported as transport failures", async () => {
    const fetcher: RpcFetcher = async () => new Response("<html>proxy error</html>", { status: 200 });
    const run = await probeEnvironment(config(), { fetcher });
    expect(status("c8.rpc-reachable", run.results)).toBe("fail");
  });

  it("HTTP failures are not mistaken for a chain mismatch", async () => {
    const fetcher: RpcFetcher = async () => new Response("nope", { status: 502 });
    const run = await probeEnvironment(config(), { fetcher });
    expect(status("c8.rpc-reachable", run.results)).toBe("fail");
    expect(status("c8.chain-id", run.results)).toBe("skip");
  });

  it("an unsafe or non-hex chainId is never coerced into a pass", async () => {
    for (const reply of ["0x20000000000000", 2368, "not-hex"]) {
      const { fetcher } = rpcFetcher({ eth_chainId: reply });
      const run = await probeEnvironment(config(), { fetcher });
      expect(status("c8.chain-id", run.results)).toBe("fail");
    }
  });

  it("a missing RPC result fails reachability and skips the chain assertion", async () => {
    const { fetcher } = rpcFetcher({ eth_chainId: undefined });
    const run = await probeEnvironment(config(), { fetcher });
    expect(status("c8.rpc-reachable", run.results)).toBe("fail");
    expect(status("c8.chain-id", run.results)).toBe("skip");
  });

  it("does not probe the chain when no RPC endpoint is available", async () => {
    const { fetcher, calls } = rpcFetcher({});
    const run = await probeEnvironment(config({ network: "mainnet", rpcUrl: undefined }), { fetcher });
    expect(calls).toHaveLength(0);
    expect(status("c8.rpc-configured", run.results)).toBe("fail");
  });

  it("an injected RPC URL overrides the config without mutating it", async () => {
    const { fetcher } = rpcFetcher({ eth_chainId: "0x940" });
    const original = config({ rpcUrl: "https://old.invalid/" });
    const run = await probeEnvironment(original, { fetcher, rpcUrl: "https://new.invalid/" });
    expect(run.input.rpcUrl).toBe("https://new.invalid/");
    expect(original.rpcUrl).toBe("https://old.invalid/");
  });

  it("invalid timeouts are rejected before any request", async () => {
    const { fetcher, calls } = rpcFetcher({});
    await expect(probeEnvironment(config(), { fetcher, timeoutMs: 0 })).rejects.toThrow(/positive integer/);
    await expect(probeEnvironment(config(), { fetcher, timeoutMs: 2 ** 31 })).rejects.toThrow(/timer range/);
    expect(calls).toHaveLength(0);
  });

  it("private key presence is boolean only, never the raw value", async () => {
    const secret = "0x" + "cd".repeat(32);
    const { fetcher } = rpcFetcher({ eth_chainId: "0x940" });
    const run = await probeEnvironment(config({ payerPrivateKey: secret }), { fetcher });
    expect(run.input.privateKeyConfigured).toBe(true);
    expect(JSON.stringify(run.results)).not.toContain(secret);
  });
});
