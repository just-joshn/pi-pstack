#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FORBIDDEN_PATTERNS = [/\.env($|\.)/, /\.DS_Store$/, /(^|\/)\.git(\/|$)/, /(^|\/)node_modules(\/|$)/];
const EXPECTED_SKILL_COUNT = 63;

function parseTarballOut(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--tarball-out" && argv[i + 1]) {
      return resolve(argv[i + 1]);
    }
  }
  return undefined;
}

const tarballOut = parseTarballOut(process.argv.slice(2));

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

  if (tarballOut) {
    mkdirSync(dirname(tarballOut), { recursive: true });
    copyFileSync(tarballPath, tarballOut);
  }

  console.log(
    `OK tarball smoke test passed (${tarList.length} files, 0 extension errors, ${skills.length} skills discovered from installed tarball)`,
  );
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
