#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FORBIDDEN_PATTERNS = [/\.env($|\.)/, /\.DS_Store$/, /(^|\/)\.git(\/|$)/, /(^|\/)node_modules(\/|$)/];
const EXPECTED_SKILL_COUNT = 63;

// Usage: smoke-package.mjs [--tarball-out <file>] [<pi-version> ...]. Each listed Pi version is installed from npm and
// runs the packaged extension; with no versions, the pinned dev dependency runs it.
function parseArgs(argv) {
  let tarballOut;
  const versions = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--tarball-out" && argv[i + 1]) {
      tarballOut = resolve(argv[i + 1]);
      i += 1;
    } else if (/^\d+\.\d+\.\d+$/.test(argv[i])) {
      versions.push(argv[i]);
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return { tarballOut, versions };
}

const { tarballOut, versions } = parseArgs(process.argv.slice(2));
const PINNED_CLI = join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");

function installPi(version, workDir) {
  const prefix = join(workDir, `pi-${version}`);
  run("npm", ["install", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", `@earendil-works/pi-coding-agent@${version}`], workDir);
  return join(prefix, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
}

function pi(cli, args, cwd, input) {
  return execFileSync(process.execPath, [cli, ...args], {
    cwd,
    input,
    encoding: "utf8",
    env: { ...process.env, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_PSTACK_PI_BIN: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

// Installs the extracted tarball with `pi install <dir>` (docs/packages.md) into a throwaway agent dir, then runs a
// real read-only delegation from a repo outside this checkout. The faux model reports the <pstack> root it was given,
// proving the installed copy, not this checkout, handled the call.
async function runInstalledPackage(pkgRoot, workDir, cli, label) {
  const agentDir = join(workDir, `agent-${label}`);
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  copyFileSync(join(ROOT, "test", "fixtures", "faux-provider.ts"), join(agentDir, "extensions", "faux-provider.ts"));
  pi(cli, ["--agent-dir", agentDir, "install", pkgRoot], workDir);
  const repo = join(workDir, `outside-repo-${label}`);
  mkdirSync(repo);
  run("git", ["init", "-q"], repo);
  const brief = 'CALL pstack_task {"prompt":"smoke","readonly":true}';
  const out = pi(cli, ["--agent-dir", agentDir, "--model", "pstack-faux/faux-reasoner", "-p"], repo, brief);
  for (const expected of ["status: completed", "TOOLS=bash,find,grep,ls,read", `ROOT=${realpathSync(pkgRoot)}`]) {
    if (!out.includes(expected)) throw new Error(`Pi ${label}: installed package run is missing "${expected}":\n${out}`);
  }
}

function run(cmd, args, cwd) {
  const isWin = process.platform === "win32";
  const bin = isWin && cmd === "npm" ? "npm.cmd" : cmd;
  return execFileSync(bin, args, {
    cwd,
    encoding: "utf8",
    shell: isWin && cmd === "npm",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const workDir = mkdtempSync(join(tmpdir(), "pstack-pi-adaptor-pack-"));
try {
  const packOut = run("npm", ["pack", "--ignore-scripts", "--pack-destination", workDir], ROOT);
  const tarballName = packOut.split(/\r?\n/).at(-1)?.trim();
  if (!tarballName) throw new Error("npm pack did not report a tarball filename");
  const tarballPath = join(workDir, tarballName);

  const tarList = run("tar", ["-tzf", tarballPath], workDir)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const entry of tarList) {
    for (const pattern of FORBIDDEN_PATTERNS) {
      if (pattern.test(entry)) {
        throw new Error(`Forbidden entry in packed tarball: ${entry}`);
      }
    }
  }

  const requiredFiles = [
    "package/extensions/pstack-pi-adaptor.ts",
    "package/docs/harness/pi.md",
    "package/agents/poteto-agent.md",
    "package/agents/comment-sicko.md",
    "package/upstream/manifest.json",
    "package/skills/poteto-mode/SKILL.md",
    "package/skills/deslop/SKILL.md",
    "package/skills/control-cli/SKILL.md",
    "package/skills/control-ui/SKILL.md",
  ];
  const entrySet = new Set(tarList);
  for (const file of requiredFiles) {
    if (!entrySet.has(file)) throw new Error(`Missing required file in tarball: ${file}`);
  }

  const extractDir = join(workDir, "extracted");
  mkdirSync(extractDir, { recursive: true });
  run("tar", ["-xzf", tarballPath, "-C", extractDir], workDir);
  const pkgRoot = join(extractDir, "package");
  if (!existsSync(join(pkgRoot, "package.json"))) {
    throw new Error("Extracted package.json missing");
  }

  const pkgJson = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
  const declaredExts = (pkgJson.pi?.extensions ?? []).map((p) => join(pkgRoot, p));
  const declaredSkills = (pkgJson.pi?.skills ?? []).map((p) => join(pkgRoot, p));
  if (declaredExts.length === 0 || declaredSkills.length === 0) {
    throw new Error("package.json pi.extensions or pi.skills manifest is empty");
  }

  const loader = new DefaultResourceLoader({
    cwd: pkgRoot,
    agentDir: join(workDir, "agent"),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalExtensionPaths: declaredExts,
    additionalSkillPaths: declaredSkills,
  });
  await loader.reload();

  const extResult = loader.getExtensions();
  if (extResult.errors.length > 0) {
    throw new Error(`Tarball extension load errors: ${JSON.stringify(extResult.errors)}`);
  }
  const skills = loader.getSkills().skills;
  if (skills.length !== EXPECTED_SKILL_COUNT) {
    throw new Error(`Expected ${EXPECTED_SKILL_COUNT} skills in tarball, found ${skills.length}`);
  }

  const targets = versions.length > 0 ? versions.map((v) => [v, installPi(v, workDir)]) : [["pinned", PINNED_CLI]];
  for (const [label, cli] of targets) await runInstalledPackage(pkgRoot, workDir, cli, label);

  if (tarballOut) {
    mkdirSync(dirname(tarballOut), { recursive: true });
    copyFileSync(tarballPath, tarballOut);
  }

  console.log(
    `OK tarball smoke test passed (${tarList.length} files, 0 extension errors, ${skills.length} skills discovered; pi install + real delegation outside the checkout on Pi ${targets.map(([label]) => label).join(", ")})`,
  );
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
