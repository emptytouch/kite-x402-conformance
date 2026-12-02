import { describe, expect, it } from "vitest";

import { checkEnvironment, type EnvironmentInput } from "../src/checks/c8-doctor.js";

function input(overrides: Partial<EnvironmentInput> = {}): EnvironmentInput {
  return {
    network: "testnet",
    rpcUrl: "https://rpc-testnet.gokite.ai/",
    chainProbe: { ok: true, chainId: 2368 },
    assetAddress: undefined,
    codeProbe: undefined,
    facilitatorUrl: undefined,
    privateKeyConfigured: false,
    expectedPayToConfigured: false,
    ...overrides,
  };
}

function statusOf(id: string, entries = checkEnvironment(input())): string | undefined {
  return entries.find((entry) => entry.id === id)?.status;
}

function detailOf(id: string, entries = checkEnvironment(input())): string {
  return entries.find((entry) => entry.id === id)?.detail ?? "";
}

describe("C8 doctor verdicts", () => {
  it("a configured testnet environment passes the core assertions", () => {
    const results = checkEnvironment(input());
    expect(results.find((entry) => entry.id === "c8.chain-id")?.status).toBe("pass");
    expect(results.find((entry) => entry.id === "c8.rpc-reachable")?.status).toBe("pass");
    expect(results.find((entry) => entry.id === "c8.endpoints-verified")?.status).toBe("pass");
  });

  it("mainnet endpoints are flagged as a warning, not silently trusted", () => {
    const results = checkEnvironment(input({ network: "mainnet" }));
    expect(results.find((entry) => entry.id === "c8.endpoints-verified")?.status).toBe("fail");
    expect(results.find((entry) => entry.id === "c8.endpoints-verified")?.level).toBe("warning");
  });

  it("missing RPC fails closed and cascades chain assertions to skip", () => {
    const results = checkEnvironment(input({ rpcUrl: undefined, chainProbe: undefined }));
    expect(statusOf("c8.rpc-configured", results)).toBe("fail");
    expect(statusOf("c8.rpc-reachable", results)).toBe("skip");
    expect(statusOf("c8.chain-id", results)).toBe("skip");
  });

  it("a wrong chain id is a critical failure with both values shown", () => {
    const results = checkEnvironment(input({ chainProbe: { ok: true, chainId: 2366 } }));
    expect(statusOf("c8.chain-id", results)).toBe("fail");
    expect(detailOf("c8.chain-id", results)).toContain("2368");
    expect(detailOf("c8.chain-id", results)).toContain("2366");
  });

  it("an RPC that answered with an invalid chainId is not treated as a pass", () => {
    const results = checkEnvironment(input({ chainProbe: { ok: true, chainId: null } }));
    expect(statusOf("c8.rpc-reachable", results)).toBe("pass");
    expect(statusOf("c8.chain-id", results)).toBe("fail");
  });

  it("an unreachable RPC fails rpc-reachable and skips chain-id", () => {
    const results = checkEnvironment(
      input({ chainProbe: { ok: false, chainId: null, error: "fetch failed" } }),
    );
    expect(statusOf("c8.rpc-reachable", results)).toBe("fail");
    expect(statusOf("c8.chain-id", results)).toBe("skip");
  });

  it("asset bytecode is checked only when an address is configured", () => {
    const unset = checkEnvironment(input());
    expect(statusOf("c8.asset-code", unset)).toBe("skip");
    const withCode = checkEnvironment(
      input({
        assetAddress: "0x0f5d2fb29fb7d3cfee444a200298f468908cc942",
        codeProbe: { ok: true, hasCode: true },
      }),
    );
    expect(statusOf("c8.asset-code", withCode)).toBe("pass");
    const withoutCode = checkEnvironment(
      input({
        assetAddress: "0x0f5d2fb29fb7d3cfee444a200298f468908cc942",
        codeProbe: { ok: true, hasCode: false },
      }),
    );
    expect(statusOf("c8.asset-code", withoutCode)).toBe("fail");
  });

  it("a private key is never written into any result detail", () => {
    const secret = "0x" + "ab".repeat(32);
    const results = checkEnvironment(input({ privateKeyConfigured: true }));
    for (const result of results) expect(result.detail).not.toContain(secret);
    expect(statusOf("c8.private-key-configured", results)).toBe("skip");
    expect(detailOf("c8.private-key-configured", results)).toContain("never read");
  });

  it("optional configuration is reported as skip, never as a pass", () => {
    const results = checkEnvironment(input());
    expect(statusOf("c8.facilitator-configured", results)).toBe("skip");
    expect(statusOf("c8.private-key-configured", results)).toBe("skip");
    expect(statusOf("c8.expected-pay-to-configured", results)).toBe("skip");
  });

  it("configured optional values are acknowledged", () => {
    const results = checkEnvironment(
      input({ facilitatorUrl: "http://localhost:3000", expectedPayToConfigured: true }),
    );
    expect(statusOf("c8.facilitator-configured", results)).toBe("pass");
    expect(statusOf("c8.expected-pay-to-configured", results)).toBe("pass");
  });

  it("rejects an unknown network before producing a report", () => {
    expect(() => checkEnvironment(input({ network: "unknown" as never }))).toThrow(/unknown network/);
  });
});
