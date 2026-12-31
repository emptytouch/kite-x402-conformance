import { describe, expect, it } from "vitest";

import { isVerbatimPath, parseManifest } from "../src/manifest.js";
import { runManifestProbes } from "../src/probes/manifest.js";
import { encodeHeaderValue } from "../src/wire.js";

const PAY_TO = `0x${"1".repeat(40)}`;
const ASSET = `0x${"2".repeat(40)}`;

/**
 * Independent specification of a verbatim-safe manifest path. Instead of
 * comparing against `new URL()`, this derives the rule from first principles:
 * the declared path must not contain code units that URL parsing rewrites
 * (controls, whitespace, surrogates, backslashes, encoded separators) and no
 * path segment may decode to `.` or `..` (WHATWG collapses those).
 */
const UTF16_WHITESPACE = new Set([
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000,
  0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009,
  0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);

function refForbiddenUnit(code: number): boolean {
  return (
    code <= 0x001f ||
    (code >= 0x007f && code <= 0x009f) ||
    (code >= 0xd800 && code <= 0xdfff) ||
    UTF16_WHITESPACE.has(code)
  );
}

function refDecodePercent(segment: string): string {
  const bytes: number[] = [];
  let plain = "";
  for (let i = 0; i < segment.length; i++) {
    if (
      segment[i] === "%" &&
      i + 2 < segment.length &&
      /^[0-9a-fA-F]{2}$/.test(segment.slice(i + 1, i + 3))
    ) {
      bytes.push(Number.parseInt(segment.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      if (bytes.length > 0) {
        plain += new TextDecoder("utf-8", { fatal: true }).decode(
          new Uint8Array(bytes),
        );
        bytes.length = 0;
      }
      plain += segment[i];
    }
  }
  if (bytes.length > 0) {
    try {
      plain += new TextDecoder("utf-8", { fatal: true }).decode(
        new Uint8Array(bytes),
      );
    } catch {
      return segment;
    }
  }
  return plain;
}

function refVerbatimPath(path: string): boolean {
  if (path.length === 0 || path.length > 512) return false;
  if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\"))
    return false;
  if (path.includes("#") || path.includes("\\")) return false;
  for (let i = 0; i < path.length; i++) {
    if (refForbiddenUnit(path.charCodeAt(i))) return false;
  }
  if (/%2f|%5c/i.test(path)) return false;
  const pathPart = path.split("?", 1)[0]!;
  for (const segment of pathPart.split("/")) {
    const decoded = refDecodePercent(segment);
    if (decoded === "." || decoded === "..") return false;
  }
  return true;
}

function jsonManifest(path: string): string {
  return JSON.stringify({
    endpoints: [
      { path, network: 2368, payTo: PAY_TO, asset: ASSET, amount: "1000" },
    ],
  });
}

function yamlManifest(path: string): string {
  const quoted = `'${path.replace(/'/g, "''")}'`;
  return [
    "endpoints:",
    "  - path: " + quoted,
    "    network: eip155:2368",
    `    payTo: ${PAY_TO}`,
    `    asset: ${ASSET}`,
    '    amount: "1000"',
    "",
  ].join("\n");
}

const HANDPICKED_PATHS: readonly string[] = [
  "/v1/echo",
  "/v1/echo?x=1&y=2",
  "/v1/a%20b",
  "/v1/%E4%B8%AD%E6%96%87",
  "/v1//admin",
  "/v1/echo?",
  "/v1/%252e%252e/admin",
  "/v1/a%ZZb",
  "/v1/echo?x=..",
  // URL-rewriting vectors that must be rejected:
  "/v1/a\\b",
  "/v1\\..\\admin",
  "/v1\\.\\echo",
  "/v1/../admin",
  "/v1/./echo",
  "/v1/..",
  "/v1/.",
  "/v1/%2e%2e/admin",
  "/v1/%2E/Echo",
  "/v1/%2e./echo",
  "/v1/.%2e/admin",
  "/v1/%2E%2E%2Fadmin",
  "/v1/%2Fadmin",
  "/v1/%5cadmin",
  "//attacker.example/v1/echo",
  "/\\attacker.example/v1/echo",
  "/v1/echo#frag",
  "/v1/echo?x=1#frag",
  "/v1/\u0000echo",
  "/v1/\u007Fecho",
  "/v1/\u00a0echo",
  "/v1/\ufeffecho",
  "/v1/\u2028echo",
  "/v1/\uD83D\uDE80",
  "/v1/\uD800",
  " ".repeat(513),
  `/v1/${"a".repeat(509)}`, // 513 chars, otherwise valid
];

function generatedPaths(seed: number, count: number): string[] {
  const tokens = [
    "/v1",
    "/",
    "\\",
    ".",
    "..",
    "%2e",
    "%2E",
    "%2f",
    "%5c",
    "?x=1",
    "?x=..",
    "%20",
    "a",
    "%252e",
    "\u0000",
  ];
  let state = seed;
  const random = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
  const paths: string[] = [];
  for (let i = 0; i < count; i++) {
    const length = 1 + Math.floor(random() * 5);
    let path = "/";
    for (let j = 0; j < length; j++) {
      path += tokens[Math.floor(random() * tokens.length)]!;
    }
    paths.push(path);
  }
  return paths;
}

describe("manifest path reference model", () => {
  it("pins isVerbatimPath directly against the independent specification", () => {
    const corpus = [...HANDPICKED_PATHS, ...generatedPaths(0x55aa_7711, 200)];
    for (const path of corpus) {
      expect(isVerbatimPath(path), JSON.stringify(path)).toBe(
        refVerbatimPath(path),
      );
    }
  });

  it("matches the independent verbatim-safe specification on both JSON and YAML", () => {
    for (const path of HANDPICKED_PATHS) {
      const expected = refVerbatimPath(path);
      expect(
        parseManifest(jsonManifest(path)).ok,
        `JSON ${JSON.stringify(path)}`,
      ).toBe(expected);
      expect(
        parseManifest(yamlManifest(path)).ok,
        `YAML ${JSON.stringify(path)}`,
      ).toBe(expected);
    }
  });

  it("matches the independent specification over seeded generated corpora", () => {
    for (const seed of [0x1c3e_a11, 0x2d4f_b22, 0x3e50_c33, 0x4f61_d44]) {
      for (const path of generatedPaths(seed, 150)) {
        const expected = refVerbatimPath(path);
        const json = parseManifest(jsonManifest(path));
        const yaml = parseManifest(yamlManifest(path));
        expect(json.ok, `JSON ${JSON.stringify(path)}`).toBe(expected);
        expect(yaml.ok, `YAML ${JSON.stringify(path)}`).toBe(expected);
        expect(json.ok, `JSON/YAML drift ${JSON.stringify(path)}`).toBe(
          yaml.ok,
        );
        if (json.ok) {
          expect(json.entries[0]?.path).toBe(path);
          expect(yaml.ok && yaml.entries[0]?.path).toBe(path);
        }
      }
    }
  });

  it("rejects URL-normalising paths end-to-end instead of reporting a false 12/12 pass", async () => {
    const drifted = [
      "/v1\\..\\admin",
      "/v1/a\\b",
      "/v1/../admin",
      "/v1/./echo",
      "/v1/%2e%2e/admin",
    ];
    for (const path of drifted) {
      expect(parseManifest(jsonManifest(path)).ok, path).toBe(false);
      await expect(
        runManifestProbes({
          entries: [
            {
              path,
              network: 2368,
              payTo: PAY_TO,
              asset: ASSET,
              amount: "1000",
            },
          ],
          baseUrl: "https://seller.example",
          source: "static-file",
          fetcher: async () => {
            throw new Error("must not probe a drifted path");
          },
        }),
      ).rejects.toThrow(/does not survive URL resolution/);
    }
  });

  it("probes accepted paths verbatim and keeps all 12 C1 assertions green", async () => {
    const accepted = [
      "/v1/echo",
      "/v1/echo?x=1",
      "/v1/a%20b",
      "/v1/%E4%B8%AD%E6%96%87",
      "/v1//admin",
      "/v1/%252e%252e/admin",
    ];
    for (const path of accepted) {
      const parsed = parseManifest(jsonManifest(path));
      expect(parsed.ok, path).toBe(true);
      if (!parsed.ok) continue;
      const probed: string[] = [];
      const run = await runManifestProbes({
        entries: parsed.entries,
        baseUrl: "https://seller.example",
        source: "static-file",
        fetcher: async (url) => {
          probed.push(url);
          return {
            status: 402,
            headers: {
              "payment-required": encodeHeaderValue({
                x402Version: 2,
                network: "eip155:2368",
                accepts: [
                  {
                    scheme: "exact",
                    network: "eip155:2368",
                    payTo: PAY_TO,
                    asset: ASSET,
                    amount: "1000",
                  },
                ],
              }),
            },
          };
        },
      });
      expect(probed).toHaveLength(1);
      expect(new URL(probed[0]!).pathname + new URL(probed[0]!).search).toBe(
        new URL(path, "https://seller.example").pathname +
          new URL(path, "https://seller.example").search,
      );
      expect(run.results.every((result) => result.status === "pass")).toBe(
        true,
      );
    }
  });
});
