import { describe, expect, it } from "vitest";

import { decodeHeaderValue, encodeHeaderValue, findHeader } from "../src/wire.js";

/**
 * Independent reference model for the x402 wire decoding contract.
 *
 * It never calls `decodeHeaderValue` / `findHeader` to derive expectations.
 * Candidate generation, base64/base64url decoding and percent-decoding are
 * implemented here from first principles; only `JSON.parse` is shared as the
 * standard JSON grammar. Production uses permissive `Buffer.from` decoding, so
 * the generated corpus stays inside well-defined encoding forms plus explicit
 * malformed cases where both implementations must fail closed.
 */

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function refEncode(bytes: Uint8Array, alphabet: string): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out +=
      alphabet[b0 >> 2]! +
      alphabet[((b0 & 3) << 4) | (b1 >> 4)]! +
      (i + 1 < bytes.length ? alphabet[((b1 & 15) << 2) | (b2 >> 6)]! : "=") +
      (i + 2 < bytes.length ? alphabet[b2 & 63]! : "=");
  }
  return out;
}

function refDecodeBase64(text: string, alphabet: string): string | undefined {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text) || text.length % 4 !== 0) return undefined;
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 4) {
    const a = alphabet.indexOf(text[i]!);
    const b = alphabet.indexOf(text[i + 1]!);
    const c = text[i + 2] === "=" ? -1 : alphabet.indexOf(text[i + 2]!);
    const d = text[i + 3] === "=" ? -1 : alphabet.indexOf(text[i + 3]!);
    if (a < 0 || b < 0 || (c < 0 && d >= 0)) return undefined;
    if (c >= 0 && d < 0 && (c & 3) !== 0) return undefined;
    if (c < 0 && (b & 15) !== 0) return undefined;
    bytes.push((a << 2) | (b >> 4));
    if (c >= 0) bytes.push(((b & 15) << 4) | (c >> 2));
    if (d >= 0) bytes.push(((c & 3) << 6) | d);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
}

function refDecodePercent(text: string): string | undefined {
  if (!text.includes("%")) return undefined;
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "%") {
      const hex = text.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined;
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else {
      const code = char.charCodeAt(0);
      if (code > 0x7f) return undefined;
      bytes.push(code);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
}

interface RefDecodeResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

function refParseJson(text: string): unknown | undefined {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function refDecodeHeader(raw: string): RefDecodeResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, error: "header value is empty" };
  const candidates = new Set<string>([trimmed]);
  for (const alphabet of [BASE64, BASE64URL]) {
    const decoded = refDecodeBase64(trimmed, alphabet);
    if (decoded !== undefined && decoded.length > 0) candidates.add(decoded);
  }
  const percent = refDecodePercent(trimmed);
  if (percent !== undefined && percent !== trimmed) candidates.add(percent);
  for (const candidate of candidates) {
    const parsed = refParseJson(candidate);
    if (parsed !== undefined) return { ok: true, value: parsed };
  }
  return { ok: false, error: "value is neither raw JSON nor base64/URL-encoded JSON" };
}

function refFindHeader(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function percentEncode(text: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(text)) {
    out += `%${byte.toString(16).padStart(2, "0")}`;
  }
  return out;
}

describe("wire decoding independent reference model", () => {
  it("agrees on every deterministic encoding form and candidate order", () => {
    const payloads: unknown[] = [
      { x402Version: 2, accepts: [] },
      { a: 1, b: "hello", c: true, d: null },
      ["alpha", "beta"],
      "just-a-string",
      42,
      { unicode: "Kite \u6728\uD83D\uDE00" },
      { nested: { amount: "1000000000000000", payTo: "0x1234" } },
    ];
    for (const payload of payloads) {
      const json = JSON.stringify(payload);
      const bytes = new TextEncoder().encode(json);
      const forms = [
        json,
        `  ${json}  `,
        refEncode(bytes, BASE64),
        refEncode(bytes, BASE64URL),
        percentEncode(json),
        percentEncode(` ${json} `),
      ];
      for (const raw of forms) {
        expect(decodeHeaderValue(raw)).toEqual(refDecodeHeader(raw));
      }
    }
  });

  it("fails closed on the same malformed and empty values", () => {
    const bad = [
      "",
      "   \t\n ",
      "not-base64!",
      "%%%",
      "%ZZ",
      "%FF%FE",
      "AAAA",
      "AB==",
      "AAB=",
      "nullish",
      "{broken json",
    ];
    for (const raw of bad) {
      expect(decodeHeaderValue(raw)).toEqual(refDecodeHeader(raw));
    }
  });

  it("prefers the first candidate in the declared decode order", () => {
    // A canonical base64 string that is also a valid JSON string literal.
    const literal = JSON.stringify("QUJD");
    const expected = refDecodeHeader(literal);
    const actual = decodeHeaderValue(literal);
    expect(expected.ok).toBe(true);
    expect(actual).toEqual(expected);
    if (actual.ok) expect(actual.value).toBe("QUJD");
    // Percent-encoded raw JSON containing a literal "%" inside a string value.
    const withPercent = JSON.stringify({ note: "100% ok" });
    expect(decodeHeaderValue(withPercent)).toEqual(refDecodeHeader(withPercent));
    expect(decodeHeaderValue(percentEncode(withPercent))).toEqual(refDecodeHeader(percentEncode(withPercent)));
  });

  it("matches header name lookup case-insensitively and preserves first-match order", () => {
    const headers = {
      "Payment-Required": "first",
      "payment-required": "second",
      "PAYMENT-SIGNATURE": "sig",
    };
    for (const name of ["payment-required", "PAYMENT-REQUIRED", "Payment-Required"]) {
      expect(findHeader(headers, name)).toBe(refFindHeader(headers, name));
    }
    expect(findHeader(headers, "absent")).toBeUndefined();
    expect(refFindHeader(headers, "absent")).toBeUndefined();
  });

  it("round-trips encodeHeaderValue through the independent decoder", () => {
    const samples: unknown[] = [
      {},
      { x402Version: 2, accepts: [{ amount: "1000000000000000" }] },
      { unicode: "\uD83D\uDE00" },
    ];
    for (const sample of samples) {
      expect(refDecodeHeader(encodeHeaderValue(sample))).toEqual({ ok: true, value: sample });
    }
  });
});
