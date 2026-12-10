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
// The Claude Code adapter is the behavioral spec for this port; a pinned copy lets parity checks cite its lines offline.
const REFERENCE_ADAPTER = "docs/harness/claude-code.md";
const REFERENCE_COPY = "upstream/reference/claude-code.md";
const REFERENCE_GENERATOR = "scripts/generate-pstack-harness-trees.mjs";
const REFERENCE_GENERATOR_COPY = "upstream/reference/generate-pstack-harness-trees.mjs";
const CLAUDE_CODE_TREE = "harness/pstack/claude-code";
const ADAPTER_LINE =
  /^In (?:Claude Code|Pi), read \[the (?:Claude Code|Pi) adapter\]\([^)]*\) once per session before you follow this skill\. It maps the Cursor names in pstack skills to (?:Claude Code|Pi)\.$/gm;
const GITHUB = "https://github.com/cursor/plugins";
const TEAM_KIT_DEPS = ["deslop", "control-cli", "control-ui"];
const LINK = /\]\(([^)\s]+)\)/g;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_NAME = 64;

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

// Both harness trees reduced to one canonical form: the host's adapter line and links to the Claude Code adapter
// become placeholders, and links to PSTACK-README.md point back at README.md at the same relative depth. Equal digests mean the Pi tree carries every
// file of the Claude Code tree with identical bytes and modes apart from those host-specific lines.
function equivalenceDigest(fileMap) {
  const canonical = new Map();
  for (const [rel, entry] of fileMap) {
    if (!rel.endsWith(".md")) {
      canonical.set(rel, entry);
      continue;
    }
    const text = entry.bytes
      .toString("utf8")
      .replace(ADAPTER_LINE, "<ADAPTER-LINE>")
      .replace(/\]\((?:\S*\/)?claude-code\.md([#?][^)]*)?\)/g, "](<CLAUDE-CODE-ADAPTER>$1)")
      .replace(/\]\(((?![a-z][a-z0-9+.-]*:)[^)\s]*?)PSTACK-README\.md/g, "]($1README.md");
    canonical.set(rel, { bytes: Buffer.from(text), executable: entry.executable });
  }
  return digestFiles(canonical);
}

function claudeCodeShape(treeRoot) {
  const skip = new Set(["LICENSE", "plugin.json", ".claude-plugin/plugin.json", REFERENCE_ADAPTER]);
  const map = new Map();
  for (const full of walk(treeRoot)) {
    const rel = relative(treeRoot, full);
    if (!skip.has(rel)) map.set(rel, readEntry(full));
  }
  return map;
}

function piShape(fileMap) {
  const map = new Map();
  for (const [rel, entry] of fileMap) {
    if (rel.startsWith("licenses/")) continue;
    if (TEAM_KIT_DEPS.some((dep) => rel.startsWith(`skills/${dep}/`))) continue;
    map.set(rel === "PSTACK-README.md" ? "README.md" : rel, entry);
  }
  return map;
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
    if (!SKILL_NAME.test(skillName) || skillName.length > MAX_SKILL_NAME) {
      problems.push(`skills/${skillName}: not lowercase words joined by hyphens, at most ${MAX_SKILL_NAME} characters`);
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
      if (!target || target.split("/")[0] === ".." || hasPath(files, target)) {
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
      if (target && !hasPath(files, target)) {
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

  const reference = readFileSync(join(pstackRoot, REFERENCE_ADAPTER));
  const referenceGenerator = readFileSync(join(sourceRoot, REFERENCE_GENERATOR));
  const claudeCodeDigest = equivalenceDigest(claudeCodeShape(join(sourceRoot, CLAUDE_CODE_TREE)));
  const piDigest = equivalenceDigest(piShape(files));
  if (claudeCodeDigest !== piDigest) {
    console.error(`FAIL Pi tree differs from ${CLAUDE_CODE_TREE} beyond the adapter line and rewritten links`);
    process.exit(1);
  }
  const manifest = {
    repository: GITHUB,
    revision,
    referenceAdapter: {
      source: `pstack/${REFERENCE_ADAPTER}`,
      copy: REFERENCE_COPY,
      sha256: createHash("sha256").update(reference).digest("hex"),
      generatorCopy: REFERENCE_GENERATOR_COPY,
      generatorSha256: createHash("sha256").update(referenceGenerator).digest("hex"),
    },
    claudeCodeEquivalenceDigest: claudeCodeDigest,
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

  return { files, manifest, reference, referenceGenerator };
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
  const referencePath = join(ROOT, REFERENCE_COPY);
  const referenceSha = existsSync(referencePath)
    ? createHash("sha256").update(readFileSync(referencePath)).digest("hex")
    : "missing";
  if (referenceSha !== manifest.referenceAdapter?.sha256) {
    problems.push(`${REFERENCE_COPY} does not match the pinned Claude Code adapter (got ${referenceSha})`);
  }
  const generatorPath = join(ROOT, REFERENCE_GENERATOR_COPY);
  const generatorSha = existsSync(generatorPath)
    ? createHash("sha256").update(readFileSync(generatorPath)).digest("hex")
    : "missing";
  if (generatorSha !== manifest.referenceAdapter?.generatorSha256) {
    problems.push(`${REFERENCE_GENERATOR_COPY} does not match the pinned upstream generator (got ${generatorSha})`);
  }
  const equivalence = equivalenceDigest(piShape(onDisk));
  if (equivalence !== manifest.claudeCodeEquivalenceDigest) {
    problems.push(`Pi tree is not equivalent to the pinned Claude Code tree (got ${equivalence})`);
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
    `OK pstack-pi-adaptor tree verified (${manifest.pstack.skillCount} pstack + ${manifest.teamKit.skillCount} team-kit skills, ${manifest.wrappedSkillCount} wrapped, digest ${actualDigest.slice(0, 12)}, equivalent to the Claude Code tree)`,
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

const { files, manifest, reference, referenceGenerator } = generateFromSource(source);

if (check) {
  const onDisk = collectOnDiskTree();
  const drifted = [...new Set([...files.keys(), ...onDisk.keys()])].sort().filter((key) => {
    const want = files.get(key);
    const have = onDisk.get(key);
    return !want || !have || !want.bytes.equals(have.bytes) || want.executable !== have.executable;
  });
  const referencePath = join(ROOT, REFERENCE_COPY);
  if (!existsSync(referencePath) || !readFileSync(referencePath).equals(reference)) drifted.push(REFERENCE_COPY);
  const generatorPath = join(ROOT, REFERENCE_GENERATOR_COPY);
  if (!existsSync(generatorPath) || !readFileSync(generatorPath).equals(referenceGenerator)) {
    drifted.push(REFERENCE_GENERATOR_COPY);
  }
  const committed = existsSync(join(ROOT, "upstream", "manifest.json"))
    ? readFileSync(join(ROOT, "upstream", "manifest.json"), "utf8")
    : "";
  if (committed !== `${JSON.stringify(manifest, null, 2)}\n`) drifted.push("upstream/manifest.json");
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
mkdirSync(join(ROOT, "upstream", "reference"), { recursive: true });
writeFileSync(join(ROOT, REFERENCE_COPY), reference);
writeFileSync(join(ROOT, REFERENCE_GENERATOR_COPY), referenceGenerator);
writeFileSync(join(ROOT, "upstream", "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

console.log(
  `Generated pstack-pi-adaptor tree: ${manifest.pstack.skillCount} pstack skills + ${manifest.teamKit.skillCount} team-kit skills (${manifest.wrappedSkillCount} wrapped), ${manifest.agents.length} agents, digest ${manifest.treeDigestSha256.slice(0, 12)}`,
);
