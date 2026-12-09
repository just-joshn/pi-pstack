#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
const ADAPTER = "docs/harness/pi.md";
const GITHUB = "https://github.com/cursor/plugins";
const TEAM_KIT_DEPS = ["deslop", "control-cli", "control-ui"];
const LINK = /\]\(([^)\s]+)\)/g;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const TERMS = [
  { key: "`Task`", re: /`Task`|\bTask (tool|subagent|call)/ },
  { key: "`AskQuestion`", re: /AskQuestion/ },
  { key: "todolist", re: /\btodo ?list\b/i },
  { key: "generalPurpose", re: /generalPurpose/ },
  { key: "poteto-agent", re: /poteto-agent/ },
  { key: "comment-sicko", re: /comment-sicko/ },
  { key: "`readonly: true`", re: /readonly: (true|false)|readonly\/Ask/ },
  { key: '`environment: "cloud"`', re: /environment: "(cloud|local)"/ },
  { key: "cloud_base_branch", re: /cloud_base_branch/ },
  { key: "`run_in_background: true`", re: /run_in_background/ },
  { key: "`resume`", re: /`resume`/ },
  { key: "`file_attachments`", re: /file_attachments/ },
  { key: "claude-", re: /\bclaude-[a-z]+-\d/ },
  { key: "grok-", re: /\bgrok-\d/ },
  { key: "gpt-", re: /\bgpt-\d/ },
  { key: "inherit-parent", re: /inherit-parent/ },
  { key: "pstack-models.mdc", re: /pstack-models\.mdc/ },
  { key: ".cursor/skills/", re: /\.cursor\/skills/ },
  { key: "~/.cursor/plugins/", re: /\.cursor\/plugins|\.cursor-plugin/ },
  { key: ".cursor/rules/", re: /\.cursor\/rules|always-applied rule/ },
  { key: "agent-transcripts", re: /agent-transcripts|\.cursor\/projects/ },
  {
    key: "Cursor-only features",
    re: /Bugbot|Cursor [Aa]utomation|cursor\.(sh|com)\/automations|[Cc]loud [Aa]gent|built-in PR tool/,
  },
];
const ROUTE_KEY = "Run another pstack skill";

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      if (name === ".DS_Store" || name === "node_modules") return [];
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : [full];
    });
}

function readEntry(path) {
  return {
    bytes: readFileSync(path),
    executable: (statSync(path).mode & 0o111) !== 0,
  };
}

function parseFrontmatterName(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return undefined;
  const nameLine = match[1].match(/^name:\s*["']?([^"'\r\n]+)["']?\s*$/m);
  return nameLine?.[1]?.trim();
}

function parseArgs(argv) {
  let source;
  let check = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--source" && argv[i + 1]) {
      source = resolvePath(argv[i + 1]);
      i += 1;
    }
  }
  return { source, check };
}

function checkAdapterCoverage(adapterText, usedKeys) {
  const missing = [];
  for (const key of usedKeys) {
    if (!adapterText.includes(key)) {
      missing.push(`${ADAPTER} does not document Cursor term: ${key}`);
    }
  }
  return missing;
}

function resolveUpstreamLink(pstackRoot, fromRel, href) {
  const target = href.replace(/[#?].*/, "");
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined;
  const resolved = posix.join(posix.dirname(fromRel), target).replace(/\/$/, "");
  return existsSync(join(pstackRoot, resolved)) ? resolved : undefined;
}

function hasPath(fileMap, relPath) {
  return fileMap.has(relPath) || [...fileMap.keys()].some((k) => k.startsWith(`${relPath}/`));
}

function digestFiles(fileMap) {
  const hash = createHash("sha256");
  for (const key of [...fileMap.keys()].sort()) {
    const entry = fileMap.get(key);
    hash.update(`${key}\0${entry.executable ? "1" : "0"}\0`);
    hash.update(entry.bytes);
    hash.update("\n");
  }
  return hash.digest("hex");
}

function generateFromSource(sourceRoot) {
  const pstackRoot = join(sourceRoot, "pstack");
  const teamKitRoot = join(sourceRoot, "cursor-team-kit");
  if (!existsSync(join(pstackRoot, "skills"))) {
    throw new Error(`Upstream pstack/skills not found under ${sourceRoot}`);
  }
  if (!existsSync(join(teamKitRoot, "skills"))) {
    throw new Error(`Upstream cursor-team-kit/skills not found under ${sourceRoot}`);
  }

  const pstackSkills = readdirSync(join(pstackRoot, "skills"))
    .filter((name) => existsSync(join(pstackRoot, "skills", name, "SKILL.md")))
    .sort();
  const allSkillNames = [...pstackSkills, ...TEAM_KIT_DEPS].sort();

  const adapterText = readFileSync(join(ROOT, ADAPTER), "utf8");
  const adapterLine =
    `In Pi, read [the Pi adapter](../../${ADAPTER}) once per session before you follow this skill. ` +
    "It maps the Cursor names in pstack skills to Pi.";

  const problems = [];
  const usedKeys = new Set();
  const wrappedSkills = [];
  const files = new Map();

  function classifySkill(skillDir, skillName) {
    const others = allSkillNames.filter((n) => n !== skillName).join("|");
    const route = new RegExp(`the \\*\\*(?<bold>${others})\\*\\* skill|\`/(?<command>${others})\``, "g");
    const linksToSkill = (line, name) => line.includes(`(../${name}/`);
    const namesBareSkill = (line) =>
      [...line.matchAll(route)].some(({ groups }) => !linksToSkill(line, groups.bold ?? groups.command));

    const found = new Set();
    for (const mdPath of walk(skillDir).filter((p) => p.endsWith(".md"))) {
      const text = readFileSync(mdPath, "utf8");
      for (const term of TERMS) {
        if (term.re.test(text)) found.add(term.key);
      }
      if (text.split("\n").some(namesBareSkill)) found.add(ROUTE_KEY);
    }

    const skillMd = readFileSync(join(skillDir, "SKILL.md"), "utf8");
    const fmName = parseFrontmatterName(skillMd);
    if (!SKILL_NAME.test(skillName)) {
      problems.push(`skills/${skillName}: invalid folder name`);
    }
    if (fmName !== skillName) {
      problems.push(`skills/${skillName}/SKILL.md: frontmatter name "${fmName}" !== "${skillName}"`);
    }

    const wrap = found.size > 0 && /^# /m.test(skillMd);
    if (found.size > 0 && !wrap) {
      problems.push(`skills/${skillName}/SKILL.md uses Cursor names but has no H1`);
    }
    for (const key of found) usedKeys.add(key);
    return { wrap, found };
  }

  for (const skill of pstackSkills) {
    const skillDir = join(pstackRoot, "skills", skill);
    const { wrap } = classifySkill(skillDir, skill);
    if (wrap) wrappedSkills.push(skill);
    for (const full of walk(skillDir)) {
      const rel = relative(pstackRoot, full);
      files.set(rel, readEntry(full));
    }
    if (wrap) {
      const rel = `skills/${skill}/SKILL.md`;
      const text = files.get(rel).bytes.toString("utf8");
      files.get(rel).bytes = Buffer.from(text.replace(/^(# .*)\n+/m, `$1\n\n${adapterLine}\n\n`));
    }
  }

  for (const dep of TEAM_KIT_DEPS) {
    const depDir = join(teamKitRoot, "skills", dep);
    if (!existsSync(join(depDir, "SKILL.md"))) {
      problems.push(`Missing cursor-team-kit dependency skill: ${dep}`);
      continue;
    }
    const { wrap } = classifySkill(depDir, dep);
    if (wrap) wrappedSkills.push(dep);
    for (const full of walk(depDir)) {
      const rel = posix.join("skills", dep, relative(depDir, full));
      files.set(rel, readEntry(full));
    }
    if (wrap) {
      const rel = `skills/${dep}/SKILL.md`;
      const text = files.get(rel).bytes.toString("utf8");
      files.get(rel).bytes = Buffer.from(text.replace(/^(# .*)\n+/m, `$1\n\n${adapterLine}\n\n`));
    }
  }

  for (const full of walk(join(pstackRoot, "agents"))) {
    files.set(relative(pstackRoot, full), readEntry(full));
  }
  for (const full of walk(join(pstackRoot, "docs", "guide"))) {
    files.set(relative(pstackRoot, full), readEntry(full));
  }
  files.set("PSTACK-README.md", readEntry(join(pstackRoot, "README.md")));

  files.set("licenses/pstack-LICENSE", readEntry(join(pstackRoot, "LICENSE")));
  if (existsSync(join(teamKitRoot, "LICENSE"))) {
    files.set("licenses/cursor-team-kit-LICENSE", readEntry(join(teamKitRoot, "LICENSE")));
  }

  problems.push(...checkAdapterCoverage(adapterText, usedKeys));

  for (const [rel, entry] of files) {
    if (!rel.endsWith(".md")) continue;
    const fromUpstream = rel === "PSTACK-README.md" ? "README.md" : rel;
    const text = entry.bytes.toString("utf8").replace(LINK, (link, href) => {
      const target = resolveUpstreamLink(pstackRoot, fromUpstream, href);
      if (target === "README.md") {
        const suffix = href.slice(href.search(/[#?]|$/));
        return `](${posix.relative(posix.dirname(rel), "PSTACK-README.md")}${suffix})`;
      }
      if (!target || target.split("/")[0] === ".." || hasPath(files, target) || target === ADAPTER) {
        return link;
      }
      const kind = statSync(join(pstackRoot, target)).isDirectory() ? "tree" : "blob";
      const suffix = href.slice(href.search(/[#?]|$/));
      return `](${GITHUB}/${kind}/main/pstack/${target}${suffix})`;
    });
    entry.bytes = Buffer.from(text);
  }

  for (const [rel, entry] of files) {
    if (!rel.endsWith(".md")) continue;
    for (const [, href] of entry.bytes.toString("utf8").matchAll(LINK)) {
      const target = resolveUpstreamLink(pstackRoot, rel, href);
      if (target && !hasPath(files, target) && target !== ADAPTER) {
        problems.push(`${rel} links to ${href} (${target}), which is not in the generated tree`);
      }
    }
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`FAIL ${problem}`);
    process.exit(1);
  }

  const pstackPlugin = JSON.parse(readFileSync(join(pstackRoot, ".cursor-plugin", "plugin.json"), "utf8"));
  const teamKitPluginPath = join(teamKitRoot, ".cursor-plugin", "plugin.json");
  const teamKitPlugin = existsSync(teamKitPluginPath)
    ? JSON.parse(readFileSync(teamKitPluginPath, "utf8"))
    : { version: "unknown" };

  let revision = "unknown";
  try {
    revision = execFileSync("git", ["-C", sourceRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    revision = "unknown";
  }

  const manifest = {
    repository: GITHUB,
    revision,
    pstack: {
      version: pstackPlugin.version,
      skillCount: pstackSkills.length,
      skills: pstackSkills,
    },
    teamKit: {
      version: teamKitPlugin.version,
      skillCount: TEAM_KIT_DEPS.length,
      skills: TEAM_KIT_DEPS,
    },
    agents: readdirSync(join(pstackRoot, "agents"))
      .filter((f) => f.endsWith(".md"))
      .sort(),
    wrappedSkillCount: wrappedSkills.length,
    wrappedSkills: wrappedSkills.sort(),
    cursorTermsMapped: [...usedKeys].sort(),
    treeDigestSha256: digestFiles(files),
  };

  return { files, manifest };
}

function collectOnDiskTree() {
  const dirs = ["skills", "agents", "docs/guide", "licenses"];
  const map = new Map();
  for (const dir of dirs) {
    const absDir = join(ROOT, dir);
    for (const full of walk(absDir)) {
      const rel = relative(ROOT, full);
      if (rel === "licenses/README.md") continue;
      map.set(rel, readEntry(full));
    }
  }
  const upstreamReadme = join(ROOT, "PSTACK-README.md");
  if (existsSync(upstreamReadme)) {
    map.set("PSTACK-README.md", readEntry(upstreamReadme));
  }
  return map;
}

function checkCommittedTree() {
  const manifestPath = join(ROOT, "upstream", "manifest.json");
  if (!existsSync(manifestPath)) {
    console.error("FAIL upstream/manifest.json is missing. Run generate-pstack-pi-adaptor.mjs --source <cursor-plugins>.");
    process.exit(1);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const adapterText = readFileSync(join(ROOT, ADAPTER), "utf8");
  const onDisk = collectOnDiskTree();
  const actualDigest = digestFiles(onDisk);

  const problems = [];
  if (actualDigest !== manifest.treeDigestSha256) {
    problems.push(`Generated tree digest mismatch: expected ${manifest.treeDigestSha256}, got ${actualDigest}`);
  }
  problems.push(...checkAdapterCoverage(adapterText, manifest.cursorTermsMapped));

  for (const skill of [...manifest.pstack.skills, ...manifest.teamKit.skills]) {
    const rel = `skills/${skill}/SKILL.md`;
    if (!onDisk.has(rel)) {
      problems.push(`Missing skill: ${rel}`);
      continue;
    }
    const text = onDisk.get(rel).bytes.toString("utf8");
    const fmName = parseFrontmatterName(text);
    if (fmName !== skill) {
      problems.push(`${rel}: frontmatter name "${fmName}" !== "${skill}"`);
    }
  }

  for (const [rel, entry] of onDisk) {
    if (!rel.endsWith(".md")) continue;
    for (const [, href] of entry.bytes.toString("utf8").matchAll(LINK)) {
      const target = href.replace(/[#?].*/, "");
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const resolved = posix.join(posix.dirname(rel), target).replace(/\/$/, "");
      if (!existsSync(join(ROOT, resolved))) {
        problems.push(`Dangling relative link in ${rel}: ${href} -> ${resolved}`);
      }
    }
  }

  if (problems.length > 0) {
    for (const p of problems) console.error(`FAIL ${p}`);
    process.exit(1);
  }
  console.log(
    `OK pstack-pi-adaptor tree verified (${manifest.pstack.skillCount} pstack + ${manifest.teamKit.skillCount} team-kit skills, ${manifest.wrappedSkillCount} wrapped, digest ${actualDigest.slice(0, 12)})`,
  );
}

const { source, check } = parseArgs(process.argv.slice(2));

if (check && !source) {
  checkCommittedTree();
  process.exit(0);
}

if (!source) {
  console.error("Usage: node scripts/generate-pstack-pi-adaptor.mjs --source <cursor-plugins-dir> [--check]");
  process.exit(1);
}

const { files, manifest } = generateFromSource(source);

if (check) {
  const onDisk = collectOnDiskTree();
  const drifted = [...new Set([...files.keys(), ...onDisk.keys()])].sort().filter((key) => {
    const want = files.get(key);
    const have = onDisk.get(key);
    return !want || !have || !want.bytes.equals(have.bytes) || want.executable !== have.executable;
  });
  if (drifted.length > 0) {
    for (const p of drifted.slice(0, 20)) console.error(`DRIFT ${p}`);
    process.exit(1);
  }
  console.log("OK pstack-pi-adaptor matches upstream source.");
  process.exit(0);
}

for (const dir of ["skills", "agents", "docs/guide"]) {
  rmSync(join(ROOT, dir), { recursive: true, force: true });
}
for (const [rel, { bytes, executable }] of files) {
  const full = join(ROOT, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, bytes);
  chmodSync(full, executable ? 0o755 : 0o644);
}
mkdirSync(join(ROOT, "upstream"), { recursive: true });
writeFileSync(join(ROOT, "upstream", "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

console.log(
  `Generated pstack-pi-adaptor tree: ${manifest.pstack.skillCount} pstack skills + ${manifest.teamKit.skillCount} team-kit skills (${manifest.wrappedSkillCount} wrapped), ${manifest.agents.length} agents, digest ${manifest.treeDigestSha256.slice(0, 12)}`,
);
