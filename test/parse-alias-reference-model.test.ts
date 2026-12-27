import { describe, expect, it } from "vitest";

import { checkChallenge } from "../src/checks/c2-challenge.js";
import {
  asRecord,
  ownValue,
  pickRaw,
  pickRawWithConflict,
  pickRecord,
  pickString,
  pickStringWithConflict,
  pickPaymentOptions,
  snapshotOwnRecord,
  unsafeIntegerFields,
} from "../src/checks/parse.js";
import { readQuote } from "../src/live/pay.js";
import { encodeHeaderValue } from "../src/wire.js";

/**
 * Independent reference model for the shared payload alias readers.
 *
 * It never calls the production readers to derive expectations. Every helper
 * reads own properties only, normalises values by explicit rules, and reports
 * conflicting usable aliases. The deterministic corpus exercises alias order,
 * safe/unsafe numbers, address equivalence, network equivalence and garbage
 * values; a separate section pins the prototype-isolation and one-shot snapshot
 * boundary that protects C1/C2/C3/C7.
 */

const AMOUNT_KEYS = ["maxAmountRequired", "amount", "maxAmount", "price"] as const;
const ADDRESS_KEYS = ["payTo", "recipient", "to"] as const;
const NETWORK_KEYS = ["network", "chainId", "chain"] as const;

function refOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function refUsable(raw: unknown): string | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return String(raw);
  return undefined;
}

function refAddressKey(raw: unknown): string | undefined {
  const value = refUsable(raw);
  return value !== undefined && /^0x[0-9a-fA-F]{40}$/.test(value) ? value.toLowerCase() : undefined;
}

function refNetworkKey(raw: unknown): string | undefined {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : undefined;
  const value = refUsable(raw);
  if (value === undefined) return undefined;
  const digits = /^\d+$/.test(value) ? value : /^eip155:(\d+)$/i.exec(value)?.[1];
  if (digits === undefined) return undefined;
  const parsed = Number.parseInt(digits, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? String(parsed) : undefined;
}

function refPickString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const usable = refUsable(refOwn(record, key));
    if (usable !== undefined) return usable;
  }
  return undefined;
}

function refPickStringConflict(
  record: Record<string, unknown>,
  keys: readonly string[],
  normalise?: (raw: unknown) => string | undefined,
): { value: string | undefined; conflicting: string[] } {
  let value: string | undefined;
  let first: string | undefined;
  const conflicting: string[] = [];
  for (const key of keys) {
    const usable = refUsable(refOwn(record, key));
    if (usable === undefined) continue;
    const comparable = normalise === undefined ? usable : normalise(refOwn(record, key)) ?? usable;
    if (value === undefined) {
      value = usable;
      first = comparable;
    } else if (first !== comparable) {
      conflicting.push(key);
    }
  }
  return { value, conflicting };
}

function refPickRaw(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    const raw = refOwn(record, key);
    if (raw === undefined || raw === null) continue;
    if (typeof raw === "string" && raw.trim().length === 0) continue;
    return raw;
  }
  return undefined;
}

function refPickRawConflict(
  record: Record<string, unknown>,
  keys: readonly string[],
  normalise?: (raw: unknown) => string | undefined,
): { value: string | undefined; conflicting: string[] } {
  let value: string | undefined;
  let first: string | undefined;
  const conflicting: string[] = [];
  for (const key of keys) {
    const raw = refOwn(record, key);
    if (raw === undefined || raw === null) continue;
    let usable: string | undefined;
    if (typeof raw === "string" && raw.trim().length > 0) usable = raw.trim();
    else if (typeof raw === "number" && Number.isFinite(raw)) usable = String(raw);
    if (usable === undefined) continue;
    const comparable = normalise === undefined ? usable : normalise(raw) ?? usable;
    if (value === undefined) {
      value = usable;
      first = comparable;
    } else if (first !== comparable) {
      conflicting.push(key);
    }
  }
  return { value, conflicting };
}

function refUnsafeIntegers(record: Record<string, unknown>, keys: readonly string[]): string[] {
  return keys.filter((key) => {
    const raw = refOwn(record, key);
    return typeof raw === "number" && !Number.isSafeInteger(raw);
  });
}

function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

const VALUE_POOL: unknown[] = [
  "1000", "1000000000000000", "01", " 2000 ", "", "   ",
  "0x1234567890123456789012345678901234567890",
  "0x1234567890123456789012345678901234567891",
  "0x1234",
  "eip155:2368", "eip155:2366", "2368", "2368.0", 2368, 2366,
  0, 1, 1000, 9007199254740993, Number.MAX_SAFE_INTEGER + 2,
  Number.NaN, Number.POSITIVE_INFINITY,
  true, false, null, undefined, [], {}, { amount: "1000" },
];

describe("shared payload alias reference model", () => {
  it("agrees with the model on deterministic alias records", () => {
    let records = 0;
    for (let seed = 1; seed <= 4; seed++) {
      const random = seededRandom(seed * 2246822519);
      for (let step = 0; step < 60; step++) {
        const record: Record<string, unknown> = {};
        for (const key of [...AMOUNT_KEYS, ...ADDRESS_KEYS, ...NETWORK_KEYS]) {
          if (random() < 0.65) {
            record[key] = VALUE_POOL[Math.floor(random() * VALUE_POOL.length)];
          }
        }
        expect(pickString(record, [...AMOUNT_KEYS])).toBe(refPickString(record, [...AMOUNT_KEYS]));
        expect(pickStringWithConflict(record, [...AMOUNT_KEYS])).toEqual(
          refPickStringConflict(record, [...AMOUNT_KEYS]),
        );
        expect(pickStringWithConflict(record, [...ADDRESS_KEYS], refAddressKey)).toEqual(
          refPickStringConflict(record, [...ADDRESS_KEYS], refAddressKey),
        );
        expect(pickRaw(record, [...NETWORK_KEYS])).toBe(refPickRaw(record, [...NETWORK_KEYS]));
        expect(pickRawWithConflict(record, [...NETWORK_KEYS], refNetworkKey)).toEqual(
          refPickRawConflict(record, [...NETWORK_KEYS], refNetworkKey),
        );
        expect(unsafeIntegerFields(record, [...AMOUNT_KEYS])).toEqual(
          refUnsafeIntegers(record, [...AMOUNT_KEYS]),
        );
        records++;
      }
    }
    expect(records).toBe(240);
  });

  it("pins canonical alias order, equivalence and fail-closed conflicts", () => {
    expect(pickStringWithConflict({ maxAmountRequired: "1000", amount: "2000" }, [...AMOUNT_KEYS])).toEqual(
      refPickStringConflict({ maxAmountRequired: "1000", amount: "2000" }, [...AMOUNT_KEYS]),
    );
    expect(pickStringWithConflict({ amount: "1", price: "1000000" }, [...AMOUNT_KEYS]).conflicting).toEqual(["price"]);
    expect(pickStringWithConflict({ maxAmountRequired: "", amount: "1000" }, [...AMOUNT_KEYS])).toEqual(
      refPickStringConflict({ maxAmountRequired: "", amount: "1000" }, [...AMOUNT_KEYS]),
    );
    expect(pickRawWithConflict({ network: 2368, chainId: "eip155:2368" }, [...NETWORK_KEYS], refNetworkKey)).toEqual(
      refPickRawConflict({ network: 2368, chainId: "eip155:2368" }, [...NETWORK_KEYS], refNetworkKey),
    );
    expect(pickRawWithConflict({ network: "eip155:2368", chain: "eip155:2366" }, [...NETWORK_KEYS], refNetworkKey).conflicting).toEqual(["chain"]);
    expect(unsafeIntegerFields({ amount: 9007199254740993 }, [...AMOUNT_KEYS])).toEqual(["amount"]);
    expect(pickString({ amount: 1000 }, [...AMOUNT_KEYS])).toBe("1000");
    expect(pickString({ amount: true }, [...AMOUNT_KEYS])).toBeUndefined();
  });
});

describe("payload snapshot isolation boundary", () => {
  it("keeps asRecord as a type guard while ownValue rejects inherited fields", () => {
    const proto = { amount: "1000", network: "eip155:2368" };
    const polluted = Object.create(proto) as Record<string, unknown>;
    expect(asRecord(polluted)).toBe(polluted);
    expect(ownValue(polluted, "amount")).toBeUndefined();
    expect(pickString(polluted, [...AMOUNT_KEYS])).toBeUndefined();
    expect(pickRaw(polluted, [...NETWORK_KEYS])).toBeUndefined();
    expect(pickStringWithConflict(polluted, [...AMOUNT_KEYS])).toEqual({ value: undefined, conflicting: [] });
    expect(pickRawWithConflict(polluted, [...NETWORK_KEYS], refNetworkKey)).toEqual({ value: undefined, conflicting: [] });
  });

  it("snapshots only own properties once into a null-prototype object", () => {
    let reads = 0;
    const source = Object.create({ amount: "inherited" }) as Record<string, unknown>;
    Object.defineProperty(source, "amount", {
      enumerable: true,
      get: () => {
        reads++;
        return reads === 1 ? "1000" : "2000";
      },
    });
    source["payTo"] = "0x1234567890123456789012345678901234567890";
    const snapshot = snapshotOwnRecord(source);
    expect(snapshot).toBeDefined();
    expect(Object.getPrototypeOf(snapshot)).toBe(null);
    expect(reads).toBe(1);
    expect(snapshot!["amount"]).toBe("1000");
    expect(snapshot!["payTo"]).toBe(source["payTo"]);
    expect(snapshot!["amount"]).toBe("1000");
    expect(reads).toBe(1);
  });

  it("returns one-shot snapshots from nested record and option readers", () => {
    let reads = 0;
    const makeOption = (): Record<string, unknown> => {
      const option = Object.create({ scheme: "exact" }) as Record<string, unknown>;
      let ownReads = 0;
      Object.defineProperty(option, "amount", {
        enumerable: true,
        get: () => {
          reads++;
          ownReads++;
          return ownReads === 1 ? "1000" : "999999999";
        },
      });
      return option;
    };
    const envelope = { accepts: [makeOption()], accepted: makeOption(), payload: makeOption() };
    const options = pickPaymentOptions(envelope);
    const accepted = pickRecord(envelope, ["accepted"]);
    const payload = pickRecord(envelope, ["payload"]);
    expect(reads).toBe(3); // exactly one read per snapshotted object
    expect(options).toHaveLength(1);
    expect(Object.getPrototypeOf(options[0])).toBe(null);
    expect(Object.getPrototypeOf(accepted)).toBe(null);
    expect(Object.getPrototypeOf(payload)).toBe(null);
    expect(pickString(options[0]!, [...AMOUNT_KEYS])).toBe("1000");
    expect(pickString(accepted!, [...AMOUNT_KEYS])).toBe("1000");
    expect(pickString(payload!, [...AMOUNT_KEYS])).toBe("1000");
    expect(unsafeIntegerFields(options[0]!, [...AMOUNT_KEYS])).toEqual([]);
    expect(reads).toBe(3);
  });

  it("fails closed end to end when Object.prototype is polluted with safety fields", () => {
    const keys = [...AMOUNT_KEYS, ...ADDRESS_KEYS, ...NETWORK_KEYS, "scheme", "maxTimeoutSeconds"];
    const previous = new Map<string, PropertyDescriptor | undefined>();
    for (const key of keys) previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    for (const key of AMOUNT_KEYS) Object.defineProperty(Object.prototype, key, { value: "1000", configurable: true, writable: true });
    for (const key of ADDRESS_KEYS) Object.defineProperty(Object.prototype, key, { value: "0x1234567890123456789012345678901234567890", configurable: true, writable: true });
    for (const key of NETWORK_KEYS) Object.defineProperty(Object.prototype, key, { value: "eip155:2368", configurable: true, writable: true });
    Object.defineProperty(Object.prototype, "scheme", { value: "exact", configurable: true, writable: true });
    Object.defineProperty(Object.prototype, "maxTimeoutSeconds", { value: 60, configurable: true, writable: true });
    try {
      const header = encodeHeaderValue({ x402Version: 2, accepts: [{}] });
      const results = checkChallenge({
        expectedNetwork: "testnet",
        status: 402,
        headers: { "payment-required": header },
      });
      const failed = results.filter((result) => result.status === "fail").map((result) => result.id);
      expect(failed).toEqual(["c2.scheme", "c2.network", "c2.asset", "c2.pay-to", "c2.amount"]);
      const quote = readQuote(header, "testnet");
      expect(quote.ok).toBe(false);
      if (!quote.ok) expect(quote.problems.some((problem) => problem.includes("amount is missing"))).toBe(true);
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor === undefined) delete (Object.prototype as Record<string, unknown>)[key];
        else Object.defineProperty(Object.prototype, key, descriptor);
      }
    }
  });
});
