/**
 * SARIF 2.1.0 reporter for CI/static-analysis consumers.
 *
 * The verdict model is shared with the terminal, JSON and JUnit reporters;
 * this module only serialises it. Unlike JUnit's one-testcase-per-result model,
 * SARIF is a *finding* format: only `fail` results become findings (`error` for
 * critical, `warning` for warning). `pass` results are omitted as findings and
 * `skip` results are recorded explicitly in `run.properties.skippedChecks`, so
 * an unevaluated assertion can never look like a clean pass.
 *
 * All dynamic text comes through `sanitizeSarifText`, and rule metadata is
 * derived exclusively from our own `CheckResult` fields — never from the
 * service-controlled `detail` string.
 */

import type { CheckResult } from "../checks/types.js";
import { sanitizeReportText } from "./sanitize.js";

/** Kept as an alias so existing consumers of the SARIF reporter keep working. */
export const sanitizeSarifText = sanitizeReportText;

export interface SarifReportInput {
  readonly tool: string;
  readonly version: string;
  readonly command: string;
  readonly target: string;
  readonly network: string;
  readonly results: readonly CheckResult[];
  /** Human-readable caveats (sandbox-only, no live settlement, ...). */
  readonly notes?: readonly string[];
  /** Wall-clock duration of the check; omitted when not measured or invalid. */
  readonly durationMs?: number;
}

const SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
const SARIF_VERSION = "2.1.0";
const INFORMATION_URI = "https://github.com/emptytouch/kite-x402-conformance";

function ruleName(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "unnamed_check";
}

/** Serialise a conformance verdict as a SARIF 2.1.0 log. */
export function formatSarifReport(input: SarifReportInput): string {
  const rules = new Map<
    string,
    { readonly id: string; readonly name: string; readonly shortDescription: { readonly text: string } }
  >();
  const findings: {
    readonly ruleId: string;
    readonly level: "error" | "warning";
    readonly message: { readonly text: string };
  }[] = [];
  const skippedChecks: { readonly id: string; readonly reason: string }[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const result of input.results) {
    // SARIF 2.1.0 §3.19.5 requires every result.ruleId to resolve to a
    // descriptor in driver.rules. Key the map by the *sanitised* id so an
    // adversarial id with control characters cannot produce a finding whose
    // ruleId has no matching descriptor (or two descriptor collisions).
    const ruleId = sanitizeSarifText(result.id);
    if (!rules.has(ruleId)) {
      rules.set(ruleId, {
        id: ruleId,
        name: ruleName(ruleId),
        shortDescription: { text: sanitizeSarifText(result.title) },
      });
    }
    if (result.status === "pass") {
      passed++;
      continue;
    }
    if (result.status === "skip") {
      skipped++;
      skippedChecks.push({ id: ruleId, reason: sanitizeSarifText(result.detail) });
      continue;
    }
    failed++;
    findings.push({
      ruleId,
      level: result.level === "critical" ? "error" : "warning",
      message: { text: sanitizeSarifText(result.detail) },
    });
  }

  const properties: Record<string, unknown> = {
    command: sanitizeSarifText(input.command),
    target: sanitizeSarifText(input.target),
    network: sanitizeSarifText(input.network),
    summary: { total: input.results.length, passed, failed, skipped },
    skippedChecks,
  };
  if (input.notes !== undefined && input.notes.length > 0) {
    properties["notes"] = input.notes.map((note) => sanitizeSarifText(note));
  }
  if (input.durationMs !== undefined && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
    properties["durationMs"] = input.durationMs;
  }

  const document = {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: sanitizeSarifText(input.tool),
            version: sanitizeSarifText(input.version),
            informationUri: INFORMATION_URI,
            rules: [...rules.values()],
          },
        },
        results: findings,
        properties,
      },
    ],
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
