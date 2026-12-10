#!/usr/bin/env node

// Verifies parity/claude-code-parity.json and parity/pi-doc-compliance.json against evidence:
// reference quotes at their cited lines, adapter phrases, pinned Pi doc quotes, implementation files, tagged tests
// that passed in the last Vitest run, and repository checks. Renders parity/PARITY.md and parity/DOC-COMPLIANCE.md.
//
//   node scripts/verify-parity.mjs            check, and fail if the committed matrices are stale
//   node scripts/verify-parity.mjs --write    check, and rewrite the matrices
//
// Run `npm run test:coverage` first; it writes reports/vitest-results.json.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PI_PACKAGE = join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent");
const PARITY = join(ROOT, "parity", "claude-code-parity.json");
const COMPLIANCE = join(ROOT, "parity", "pi-doc-compliance.json");
const RESULTS = join(ROOT, "reports", "vitest-results.json");
const ADAPTER_DOC = readFileSync(join(ROOT, "docs", "harness", "pi.md"), "utf8");
const REFERENCES = {
  adapter: "upstream/reference/claude-code.md",
  generator: "upstream/reference/generate-pstack-harness-trees.mjs",
};
const TAG = /\[([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\]/g;
const write = process.argv.includes("--write");

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function quoteAt(file, lines, quote) {
  const path = join(ROOT, REFERENCES[file] ?? file);
  if (!existsSync(path)) return `reference file ${file} is missing`;
  const [start, end = start] = lines.split("-").map(Number);
  const text = readFileSync(path, "utf8").split("\n").slice(start - 1, end).join("\n");
  return text.includes(quote) ? undefined : `quote not found at ${REFERENCES[file] ?? file}:${lines}: ${quote}`;
}

function piDocHas(file, quote) {
  const path = join(PI_PACKAGE, file);
  if (!existsSync(path)) return `pinned Pi doc ${file} is missing`;
  return readFileSync(path, "utf8").includes(quote) ? undefined : `pinned Pi ${file} does not contain: ${quote}`;
}

function loadTestResults() {
  if (!existsSync(RESULTS)) throw new Error(`${RESULTS} is missing. Run npm run test:coverage first.`);
  const report = readJson(RESULTS);
  const passed = new Map();
  const failed = new Set();
  for (const file of report.testResults ?? []) {
    for (const test of file.assertionResults ?? []) {
      for (const [, tag] of test.title.matchAll(TAG)) {
        if (test.status === "passed") passed.set(tag, [...(passed.get(tag) ?? []), test.title]);
        else failed.add(tag);
      }
    }
  }
  return { passed, failed, total: report.numTotalTests, failures: report.numFailedTests, success: report.success };
}

const checkCache = new Map();
function runCheck(name) {
  if (checkCache.has(name)) return checkCache.get(name);
  const scripts = {
    "generate-check": ["scripts/generate-pstack-pi-adaptor.mjs", "--check"],
    "pack-smoke": ["scripts/smoke-package.mjs"],
  };
  let outcome;
  try {
    execFileSync(process.execPath, scripts[name], { cwd: ROOT, stdio: "pipe" });
    outcome = undefined;
  } catch (error) {
    outcome = `check ${name} failed: ${String(error.stderr ?? error.message).trim().split("\n")[0]}`;
  }
  checkCache.set(name, outcome);
  return outcome;
}

function evidenceProblems(tests, checks, results) {
  const problems = [];
  for (const tag of tests) {
    if (results.failed.has(tag)) problems.push(`a test tagged [${tag}] failed`);
    else if (!results.passed.has(tag)) problems.push(`no passing test tagged [${tag}]`);
  }
  for (const check of checks) {
    const problem = runCheck(check);
    if (problem) problems.push(problem);
  }
  return problems;
}

function verifyParity(entry, results) {
  const problems = [];
  for (const field of ["id", "area", "reference", "claudeCode", "pi", "mechanism", "implementation"]) {
    if (entry[field] === undefined) problems.push(`missing field ${field}`);
  }
  const { file, lines, quote } = entry.reference ?? {};
  const quoteProblem = quoteAt(file, lines, quote);
  if (quoteProblem) problems.push(quoteProblem);
  for (const phrase of entry.adapterPhrases ?? []) {
    if (!ADAPTER_DOC.includes(phrase)) problems.push(`docs/harness/pi.md lacks: ${phrase}`);
  }
  for (const { file: docFile, quote: docQuote } of entry.piDocQuotes ?? []) {
    const problem = piDocHas(docFile, docQuote);
    if (problem) problems.push(problem);
  }
  for (const doc of entry.piDocs ?? []) {
    if (!existsSync(join(PI_PACKAGE, doc.split("#")[0]))) problems.push(`pinned Pi doc ${doc} is missing`);
  }
  for (const path of entry.implementation ?? []) {
    if (!existsSync(join(ROOT, path))) problems.push(`implementation ${path} is missing`);
  }
  const tests = entry.tests ?? [];
  const checks = entry.checks ?? [];
  if (entry.kind === "contract") {
    if ((entry.adapterPhrases ?? []).length === 0) problems.push("a contract requirement needs adapter phrases");
  } else if (tests.length + checks.length === 0) {
    problems.push("no test or check verifies this requirement");
  }
  problems.push(...evidenceProblems(tests, checks, results));
  return problems;
}

function verifyCompliance(entry, results) {
  const problems = [];
  const quoteProblem = piDocHas(entry.source.split("#")[0], entry.quote);
  if (quoteProblem) problems.push(quoteProblem);
  if (!entry.applicable) {
    if (!entry.reason) problems.push("a non-applicable requirement needs a reason");
    return problems;
  }
  for (const path of entry.implementation ?? []) {
    if (!existsSync(join(ROOT, path))) problems.push(`implementation ${path} is missing`);
  }
  const tests = entry.evidence?.tests ?? [];
  const checks = entry.evidence?.checks ?? [];
  if (tests.length + checks.length === 0) problems.push("no passing test or check is cited as evidence");
  problems.push(...evidenceProblems(tests, checks, results));
  return problems;
}

function percent(verified, total) {
  return total === 0 ? 0 : Math.round((verified / total) * 10_000) / 100;
}

function cell(text) {
  return String(text).replaceAll("|", "\\|").replaceAll("\n", " ");
}

function renderParity(parity, rows, summary) {
  const lines = [
    "# Claude Code adapter parity matrix",
    "",
    "Generated by `node scripts/verify-parity.mjs --write` from `parity/claude-code-parity.json`. Do not edit by hand.",
    "",
    `Reference: \`${parity.reference.repository}\` at \`${parity.reference.revision}\`, pinned copies in \`upstream/reference/\`. Pi: \`${parity.pi.package}@${parity.pi.version}\`.`,
    "",
    `**Parity: ${summary.verified}/${summary.total} requirements verified (${summary.percent}%).**`,
    "",
    "| ID | Reference | Claude Code | Pi | Mechanism | Implementation | Pi docs | Verification | Result |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const { entry, problems } of rows) {
    const evidence = [
      ...(entry.tests ?? []).map((t) => `tests [${t}]`),
      ...(entry.checks ?? []).map((c) => `check ${c}`),
      ...(entry.kind === "contract" ? ["adapter contract"] : []),
    ];
    const ref = `${REFERENCES[entry.reference.file] ?? entry.reference.file}:${entry.reference.lines}`;
    lines.push(
      `| ${[entry.id, ref, entry.claudeCode, entry.pi, entry.mechanism, entry.implementation.join(", "), (entry.piDocs ?? []).join(", ") || "—", evidence.join("; "), problems.length === 0 ? "PASS" : `FAIL: ${problems.join("; ")}`].map(cell).join(" | ")} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function renderCompliance(compliance, rows, summary) {
  const lines = [
    "# Pi documentation compliance matrix",
    "",
    "Generated by `node scripts/verify-parity.mjs --write` from `parity/pi-doc-compliance.json`. Do not edit by hand.",
    "",
    `Pinned docs: \`@earendil-works/pi-coding-agent@${compliance.piVersion}\` (\`node_modules/@earendil-works/pi-coding-agent/docs/\`).`,
    "",
    `**Compliance: ${summary.verified}/${summary.applicable} applicable requirements verified (${summary.percent}%). ${summary.notApplicable} not applicable.**`,
    "",
    "| ID | Source | Requirement | Applies | Implementation | Evidence | Result |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const { entry, problems } of rows) {
    const evidence = entry.applicable
      ? [
          ...(entry.evidence?.tests ?? []).map((t) => `tests [${t}]`),
          ...(entry.evidence?.checks ?? []).map((c) => `check ${c}`),
        ].join("; ")
      : `N/A: ${entry.reason}`;
    lines.push(
      `| ${[entry.id, entry.source, entry.requirement, entry.applicable ? "yes" : "no", (entry.implementation ?? []).join(", ") || "—", evidence, problems.length === 0 ? "PASS" : `FAIL: ${problems.join("; ")}`].map(cell).join(" | ")} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function syncMarkdown(path, content, failures) {
  if (write) {
    writeFileSync(path, content);
    return;
  }
  if (!existsSync(path) || readFileSync(path, "utf8") !== content) {
    failures.push(`${path.replace(`${ROOT}/`, "")} is stale. Run node scripts/verify-parity.mjs --write.`);
  }
}

function main() {
  const failures = [];
  const results = loadTestResults();
  if (!results.success || results.failures > 0) failures.push(`${results.failures} tests failed in the last run`);
  const parity = readJson(PARITY);
  const piVersion = readJson(join(PI_PACKAGE, "package.json")).version;
  if (piVersion !== parity.pi.version) failures.push(`installed Pi ${piVersion} is not the pinned ${parity.pi.version}`);
  const upstream = readJson(join(ROOT, "upstream", "manifest.json"));
  if (upstream.revision !== parity.reference.revision) failures.push("parity reference revision differs from upstream/manifest.json");

  const parityRows = parity.requirements.map((entry) => ({ entry, problems: verifyParity(entry, results) }));
  const ids = parity.requirements.map((e) => e.id);
  if (new Set(ids).size !== ids.length) failures.push("duplicate parity requirement IDs");
  const paritySummary = { total: parityRows.length, verified: parityRows.filter((r) => r.problems.length === 0).length };
  paritySummary.percent = percent(paritySummary.verified, paritySummary.total);

  const compliance = readJson(COMPLIANCE);
  if (compliance.piVersion !== parity.pi.version) failures.push("compliance matrix is not for the pinned Pi version");
  const complianceRows = compliance.requirements.map((entry) => ({ entry, problems: verifyCompliance(entry, results) }));
  const applicable = complianceRows.filter((r) => r.entry.applicable);
  const docSummary = {
    applicable: applicable.length,
    notApplicable: complianceRows.length - applicable.length,
    verified: applicable.filter((r) => r.problems.length === 0).length,
  };
  docSummary.percent = percent(docSummary.verified, docSummary.applicable);
  const naProblems = complianceRows.filter((r) => !r.entry.applicable && r.problems.length > 0);

  for (const { entry, problems } of [...parityRows, ...complianceRows]) {
    for (const problem of problems) failures.push(`${entry.id}: ${problem}`);
  }
  syncMarkdown(join(ROOT, "parity", "PARITY.md"), renderParity(parity, parityRows, paritySummary), failures);
  syncMarkdown(join(ROOT, "parity", "DOC-COMPLIANCE.md"), renderCompliance(compliance, complianceRows, docSummary), failures);

  const report = {
    upstreamRevision: parity.reference.revision,
    piVersion,
    tests: { total: results.total, failed: results.failures },
    parity: paritySummary,
    docCompliance: { ...docSummary, notApplicableWithProblems: naProblems.length },
    status: failures.length === 0 && paritySummary.percent === 100 && docSummary.percent === 100 ? "PASS" : "FAIL",
    failures,
  };
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== "PASS") process.exit(1);
}

main();
