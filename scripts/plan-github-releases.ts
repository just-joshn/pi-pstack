import { ok as ensure, strictEqual as ensureEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const name = "@justjoshn/pstack-pi-adaptor";
const repository = "https://github.com/just-joshn/pstack-pi-adaptor";
const source = `git+${repository}@refs/heads/main`;
const signer = `URI:${repository}/.github/workflows/stage-npm.yml@refs/heads/main`;
const provenance = "https://slsa.dev/provenance/v1";
const stableVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const firstVersion = "0.5.0";
const batchSize = 10;
const maxVersionLength = 256;
const maxNotesBytes = 8_000;
const maxPlanBytes = 100_000;
const gitMaxBuffer = 1_048_576;
const npmMaxBuffer = 4_194_304;

interface ReleaseIntent {
	version: string;
	commit: string;
	notes: string;
	latest: boolean;
}

function parseJson(text: string, label: string): unknown {
	try {
		return JSON.parse(text);
	} catch (cause) {
		throw new Error(`Invalid JSON in ${label}`, { cause });
	}
}

function field(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
	const record = value as Record<string, unknown>;
	return record[key];
}

function array(value: unknown): unknown[] {
	ensure(Array.isArray(value), "Expected an array");
	return value;
}

function compareVersions(a: string, b: string): number {
	const right = b.split(".").map(BigInt);
	for (const [i, part] of a.split(".").map(BigInt).entries()) {
		const other = right[i];
		ensure(other !== undefined, `Expected ${b} to have a component at index ${i}`);
		if (part !== other) return part > other ? 1 : -1;
	}
	return 0;
}

export function missingReleases(registry: unknown, releases: unknown): { versions: string[]; latest: string } {
	let metadata = registry;
	if (Array.isArray(metadata)) {
		ensureEqual(metadata.length, 1, "Expected one npm package result");
		metadata = metadata[0];
	}
	const latest = field(metadata, "dist-tags.latest");
	ensure(typeof latest === "string", "npm must report a latest tag");
	const released = new Set(
		array(releases)
			.flatMap(array)
			.filter((release) => field(release, "draft") === false)
			.map((release) => field(release, "tag_name")),
	);
	const versions = array(field(metadata, "versions")).filter(
		(version): version is string =>
			typeof version === "string" &&
			version.length <= maxVersionLength &&
			stableVersion.test(version) &&
			compareVersions(version, firstVersion) >= 0 &&
			!released.has(`v${version}`),
	);
	return { versions: [...new Set(versions)].sort(compareVersions).slice(0, batchSize), latest };
}

export function provenCommit(audit: unknown, version: string): string {
	ensureEqual(array(field(audit, "invalid")).length, 0, "npm signature verification failed");
	ensureEqual(array(field(audit, "missing")).length, 0, "npm signatures are missing");
	const pkg = array(field(audit, "verified")).find(
		(entry) => field(entry, "name") === name && field(entry, "version") === version,
	);
	ensure(pkg, `npm did not verify ${name}@${version}`);
	const [attestation, ...others] = array(field(pkg, "attestationBundles")).filter(
		(entry) => field(entry, "predicateType") === provenance,
	);
	ensure(attestation && others.length === 0, "Expected one verified npm provenance attestation");

	const bundle = field(attestation, "bundle");
	const certificate = field(field(field(bundle, "verificationMaterial"), "certificate"), "rawBytes");
	ensure(typeof certificate === "string", "Expected a signing certificate");
	ensureEqual(new X509Certificate(Buffer.from(certificate, "base64")).subjectAltName, signer, "Unexpected npm signer");

	const payload = field(field(bundle, "dsseEnvelope"), "payload");
	ensure(typeof payload === "string", "Expected a signed provenance statement");
	const statement = parseJson(Buffer.from(payload, "base64").toString("utf8"), "npm provenance statement");
	ensureEqual(field(statement, "predicateType"), provenance, "Unexpected provenance predicate type");
	const build = field(field(statement, "predicate"), "buildDefinition");
	const [dependency, ...rest] = array(field(build, "resolvedDependencies")).filter(
		(entry) => field(entry, "uri") === source,
	);
	ensure(dependency && rest.length === 0, "Expected one source commit from main");
	const commit = field(field(dependency, "digest"), "gitCommit");
	ensure(typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit), "Expected a full source commit SHA");
	return commit;
}

export function releaseNotes(changelog: string, version: string): string {
	const sections = changelog.split(/^## /m).slice(1);
	const section = sections.find((entry) => {
		const heading = entry.split(/\s/, 1)[0];
		return heading === version || heading === `[${version}]`;
	});
	ensure(section, `Missing changelog entry for ${version}`);
	const notes = section.slice(section.indexOf("\n") + 1).trim();
	ensure(notes && section.includes("\n"), `Empty changelog entry for ${version}`);
	ensure(Buffer.byteLength(notes) <= maxNotesBytes, `Changelog entry for ${version} exceeds 8 KB`);
	return `${notes}\n\n[View on npm](https://www.npmjs.com/package/${name}/v/${version})`;
}

function git(args: string[]): string {
	return execFileSync("git", args, { encoding: "utf8", timeout: 15_000, maxBuffer: gitMaxBuffer });
}

function withNpm<T>(use: (npm: (args: string[], cwd?: string) => unknown, root: string) => T): T {
	const root = mkdtempSync(join(tmpdir(), "npm-release-sync-"));
	const { PATH } = process.env;
	try {
		return use((args, cwd = root) => {
			const output = execFileSync("npm", args, {
				cwd,
				env: Object.fromEntries([
					["PATH", PATH],
					["HOME", root],
					["NPM_CONFIG_USERCONFIG", join(root, "user.npmrc")],
					["NPM_CONFIG_GLOBALCONFIG", join(root, "global.npmrc")],
					["NPM_CONFIG_REGISTRY", "https://registry.npmjs.org/"],
					["NPM_CONFIG_FETCH_RETRIES", "1"],
					["NPM_CONFIG_UPDATE_NOTIFIER", "false"],
					["NPM_CONFIG_IGNORE_SCRIPTS", "true"],
					["NPM_CONFIG_ALLOW_GIT", "none"],
					["NPM_CONFIG_ALLOW_REMOTE", "none"],
					["NPM_CONFIG_ALLOW_FILE", "none"],
					["NPM_CONFIG_ALLOW_DIRECTORY", "none"],
				]),
				encoding: "utf8",
				timeout: 90_000,
				maxBuffer: npmMaxBuffer,
			});
			return parseJson(output, "npm response");
		}, root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function plan(releases: unknown): ReleaseIntent[] {
	return withNpm((npm, root) => {
		const { versions, latest } = missingReleases(
			npm(["view", name, "versions", "dist-tags.latest", "--json"]),
			releases,
		);
		return versions.map((version) => {
			const cwd = mkdtempSync(join(root, "version-"));
			writeFileSync(join(cwd, "package.json"), '{"private":true}\n');
			npm(
				[
					"install",
					"--json",
					"--ignore-scripts",
					"--no-audit",
					"--no-fund",
					"--legacy-peer-deps",
					"--save-exact",
					`${name}@${version}`,
				],
				cwd,
			);
			const commit = provenCommit(
				npm(["audit", "signatures", "--json", "--include-attestations", "--legacy-peer-deps"], cwd),
				version,
			);
			git(["merge-base", "--is-ancestor", commit, "HEAD"]);
			const manifest = parseJson(git(["show", `${commit}:package.json`]), `${commit}:package.json`);
			ensureEqual(field(manifest, "name"), name, "Unexpected package name at the attested commit");
			ensureEqual(field(manifest, "version"), version, "Unexpected package version at the attested commit");
			return {
				version,
				commit,
				notes: releaseNotes(git(["show", `${commit}:CHANGELOG.md`]), version),
				latest: latest === version,
			};
		});
	});
}

if (import.meta.main) {
	const releaseList = process.argv[2];
	ensure(releaseList, "Pass the paginated GitHub release list");
	const output = JSON.stringify(plan(parseJson(readFileSync(releaseList, "utf8"), "GitHub releases")));
	ensure(Buffer.byteLength(output) <= maxPlanBytes, "Release plan exceeds 100 KB");
	process.stdout.write(output);
}
