import { describe, expect, it } from "vitest";
import { numberToHex } from "viem";

import {
  parseSignature65,
  SECP256K1_N,
  SECP256K1_N_HALF,
} from "../src/eip712.js";

/**
 * Independent reference model for parseSignature65's secp256k1 boundaries.
 *
 * The curve order is written out as a literal here (not imported from the
 * module under test) so the model cannot share a wrong constant with it. The
 * range, canonical-v and low-s decisions are re-derived with plain BigInt
 * comparisons, and the whole parsed result is cross-checked against the
 * implementation across a matrix of r/s/v boundary values.
 *
 * Why this matters: a signature that passes parsing but has r/s out of range,
 * or a trailing byte outside {0,1,27,28}, recovers to the zero address on
 * chain. A payer would believe they paid while transferWithAuthorization
 * reverts. s above n/2 is the same payment in a malleable second encoding —
 * tolerated off-chain but rejected by the reference facilitator.
 *
 * This is a coverage/regression improvement; the production behaviour below
 * is expected to be correct. It pins the boundary so a future edit cannot
 * silently widen acceptance.
 */

// secp256k1 group order, written as a literal independent of the module.
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF = N >> 1n;

type RefVerdict =
  | { readonly ok: true; readonly r: bigint; readonly s: bigint; readonly v: number; readonly canonical: boolean; readonly lowS: boolean; readonly yParity: 0 | 1 }
  | { readonly ok: false; readonly reason: string };

/** Independent re-derivation of the parse decision. No production calls. */
function referenceParse(raw: string): RefVerdict {
  if (!/^0x[0-9a-fA-F]*$/.test(raw)) return { ok: false, reason: "not-hex" };
  const hex = raw.slice(2);
  if (hex.length % 2 !== 0) return { ok: false, reason: "odd-nibble" };
  if (hex.length / 2 !== 65) return { ok: false, reason: "length" };

  const r = BigInt(`0x${hex.slice(0, 64)}`);
  const s = BigInt(`0x${hex.slice(64, 128)}`);
  const v = Number.parseInt(hex.slice(128, 130), 16);

  if (r === 0n || r >= N) return { ok: false, reason: "r-range" };
  if (s === 0n || s >= N) return { ok: false, reason: "s-range" };

  const canonical = v === 27 || v === 28;
  if (!canonical && v !== 0 && v !== 1) return { ok: false, reason: "v" };

  return {
    ok: true,
    r,
    s,
    v,
    canonical,
    lowS: s <= HALF,
    yParity: (canonical ? v - 27 : v) as 0 | 1,
  };
}

/** Build a 65-byte r‖s‖v signature independently of the module under test. */
function signature(r: bigint, s: bigint, v: number): `0x${string}` {
  return `0x${numberToHex(r, { size: 32 }).slice(2)}${numberToHex(s, { size: 32 }).slice(2)}${v.toString(16).padStart(2, "0")}` as `0x${string}`;
}

describe("parseSignature65 — independent secp256k1 boundary reference", () => {
  it("exports the same curve order and half-order as the independent literal", () => {
    // If this fails, the model and implementation disagree on the domain —
    // every cross-check below would be meaningless.
    expect(SECP256K1_N).toBe(N);
    expect(SECP256K1_N_HALF).toBe(HALF);
  });

  it("agrees with the model across the r boundary", () => {
    for (const r of [0n, 1n, 2n, N - 2n, N - 1n, N, N + 1n, (1n << 256n) - 1n]) {
      const raw = signature(r, 1n, 27);
      const expected = referenceParse(raw);
      const actual = parseSignature65(raw);
      expect(actual.ok, `r=${r}`).toBe(expected.ok);
      if (expected.ok !== actual.ok) continue;
      if (expected.ok && actual.ok) expect(actual.value.r).toBe(numberToHex(r, { size: 32 }));
    }
  });

  it("agrees with the model across the s boundary and low-s split", () => {
    for (const s of [
      0n,
      1n,
      HALF - 1n,
      HALF,
      HALF + 1n,
      N - 1n,
      N,
      N + 1n,
      (1n << 256n) - 1n,
    ]) {
      const raw = signature(1n, s, 27);
      const expected = referenceParse(raw);
      const actual = parseSignature65(raw);
      expect(actual.ok, `s=${s}`).toBe(expected.ok);
      if (expected.ok && actual.ok) {
        expect(actual.value.s).toBe(numberToHex(s, { size: 32 }));
        expect(actual.value.hasLowS, `lowS for s=${s}`).toBe(expected.lowS);
      }
    }
  });

  it("agrees with the model across the trailing-v byte", () => {
    for (const v of [0, 1, 2, 26, 27, 28, 29, 255]) {
      const raw = signature(1n, 1n, v);
      const expected = referenceParse(raw);
      const actual = parseSignature65(raw);
      expect(actual.ok, `v=${v}`).toBe(expected.ok);
      if (expected.ok && actual.ok) {
        expect(actual.value.hasCanonicalV).toBe(expected.canonical);
        expect(actual.value.trailingByte).toBe(expected.v);
        expect(actual.value.yParity).toBe(expected.yParity);
      }
    }
  });

  it("cross-checks the complete parsed value for a canonical signature", () => {
    const raw = signature(0xabc123n, 0xdef456n, 28);
    const expected = referenceParse(raw);
    const actual = parseSignature65(raw);
    expect(expected.ok).toBe(true);
    expect(actual.ok).toBe(true);
    if (!expected.ok || !actual.ok) return;
    expect(actual.value).toEqual({
      r: numberToHex(0xabc123n, { size: 32 }),
      s: numberToHex(0xdef456n, { size: 32 }),
      trailingByte: 28,
      yParity: 1,
      hasCanonicalV: true,
      hasLowS: true,
    });
  });

  it("rejects malformed encodings independently of the model", () => {
    const malformed = [
      "not-hex",
      "0xnothex",
      "0x123", // odd nibble count
      "0x", // empty
      signature(1n, 1n, 27).slice(0, 130), // 64 bytes
      `${signature(1n, 1n, 27)}00`, // 66 bytes
    ];
    for (const raw of malformed) {
      const expected = referenceParse(raw);
      const actual = parseSignature65(raw);
      expect(expected.ok, raw).toBe(false);
      expect(actual.ok, raw).toBe(false);
      if (!actual.ok) expect(actual.error.length).toBeGreaterThan(0);
    }
  });
});
