#!/usr/bin/env node

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = join(ROOT, "upstream", "manifest.json");
const ADAPTER_PATH = join(ROOT, "docs", "harness", "pi.md");
const EXTENSION_PATH = join(ROOT, "extensions", "pstack-pi-adaptor.ts");
const SKILLS_DIR = join(ROOT, "skills");

const REQUIRED_TOOLS = ["pstack_task", "pstack_task_status", "pstack_ask", "pstack_todo", "pstack_models"];
const REQUIRED_COMMANDS = ["poteto-mode", "loop", "pstack-todos"];
const REQUIRED_OTHER_TERMS = ["/loop", "Custom Mode", "deslop", "control-cli", "control-ui", "pstack-models.md"];

async function main() {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const adapterText = readFileSync(ADAPTER_PATH, "utf8");
  const failures = [];

  for (const term of [...manifest.cursorTermsMapped, ...REQUIRED_OTHER_TERMS]) {
    if (!adapterText.includes(term)) {
      failures.push(`docs/harness/pi.md missing mapping for: ${term}`);
    }
  }

  for (const tool of REQUIRED_TOOLS) {
    if (!adapterText.includes(`\`${tool}\``)) {
      failures.push(`docs/harness/pi.md does not document registered tool: ${tool}`);
    }
  }

  for (const agentFile of manifest.agents) {
    if (!existsSync(join(ROOT, "agents", agentFile))) {
      failures.push(`Missing agent file: agents/${agentFile}`);
    }
  }

  const tmpAgentDir = mkdtempSync(join(tmpdir(), "pstack-pi-adaptor-parity-"));
  let extResult;
  let skillsResult;
  try {
    const loader = new DefaultResourceLoader({
      cwd: ROOT,
      agentDir: tmpAgentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      additionalExtensionPaths: [EXTENSION_PATH],
      additionalSkillPaths: [SKILLS_DIR],
    });
    await loader.reload();
    extResult = loader.getExtensions();
    skillsResult = loader.getSkills();
  } finally {
    rmSync(tmpAgentDir, { recursive: true, force: true });
  }
  if (extResult.errors.length > 0) {
    for (const err of extResult.errors) {
      failures.push(`Pi extension load error (${err.path}): ${err.error}`);
    }
  }

  const loadedTools = new Set();
  const loadedCommands = new Set();
  for (const ext of extResult.extensions) {
    for (const toolName of ext.tools.keys()) loadedTools.add(toolName);
    for (const cmdName of ext.commands.keys()) loadedCommands.add(cmdName);
  }

  for (const tool of REQUIRED_TOOLS) {
    if (!loadedTools.has(tool)) failures.push(`Extension did not register required tool: ${tool}`);
  }
  for (const cmd of REQUIRED_COMMANDS) {
    if (!loadedCommands.has(cmd)) failures.push(`Extension did not register required command: ${cmd}`);
  }

  const discoveredSkillNames = new Set(skillsResult.skills.map((s) => s.name));
  const expectedSkills = [...manifest.pstack.skills, ...manifest.teamKit.skills];
  for (const name of expectedSkills) {
    if (!discoveredSkillNames.has(name)) {
      failures.push(`Pi DefaultResourceLoader did not discover skill: ${name}`);
    }
  }

  const report = {
    upstreamRepository: manifest.repository,
    upstreamRevision: manifest.revision,
    pstackVersion: manifest.pstack.version,
    teamKitVersion: manifest.teamKit.version,
    expectedSkillCount: expectedSkills.length,
    discoveredSkillCount: discoveredSkillNames.size,
    wrappedSkillCount: manifest.wrappedSkillCount,
    agentsCount: manifest.agents.length,
    cursorTermsMappedCount: manifest.cursorTermsMapped.length,
    registeredTools: [...loadedTools].sort(),
    registeredCommands: [...loadedCommands].sort(),
    extensionLoadErrors: extResult.errors.length,
    skillDiagnostics: skillsResult.diagnostics.length,
    status: failures.length === 0 ? "PASS" : "FAIL",
    failures,
  };

  console.log(JSON.stringify(report, null, 2));
  if (failures.length > 0) {
    process.exit(1);
  }
}

await main();
