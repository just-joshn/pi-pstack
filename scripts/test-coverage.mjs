import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { Session } from "node:inspector";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const THRESHOLDS = { lines: 85, branches: 80, functions: 90, statements: 85 };
const JITI_WRAPPER =
	/^\((?:async )?function \(exports, require, module, __filename, __dirname, jitiImport, jitiESMResolve\) \{ /;
const INLINE_MAP = /\/\/# sourceMappingURL=data:application\/json[^,]*,([A-Za-z0-9+/=]+)/;

function isRuntimeTypeScript(path) {
	return /\.[cm]?ts$/.test(path) && !/\.d\.[cm]?ts$/.test(path);
}

function installedSource(url, temp) {
	if (!url.startsWith("file:")) return;
	const [fixture, pkg, src, ...parts] = relative(temp, fileURLToPath(url)).split(sep);
	if (fixture.startsWith("pstack-verify-") && pkg === "package" && src === "src" && isRuntimeTypeScript(url))
		return [src, ...parts].join("/");
}

function captureJitiSource(raw) {
	// Jiti runs extensions in a VM. Node records the ranges but omits the VM's source maps.
	process.env.JITI_SOURCE_MAPS = "1";
	const session = new Session();
	const sources = {};
	session.connect();
	session.on("Debugger.scriptParsed", ({ params: { scriptId, url } }) => {
		if (!installedSource(url, dirname(raw))) return;
		session.post("Debugger.getScriptSource", { scriptId }, (error, { scriptSource } = {}) => {
			if (!error) sources[scriptId] = { url, scriptSource };
		});
	});
	session.post("Debugger.enable");
	process.on("exit", () => {
		if (Object.keys(sources).length) writeFileSync(join(raw, `sources-${process.pid}.json`), JSON.stringify(sources));
	});
}

async function addInstalledCoverage(report, raw, root) {
	const names = new Set(await readdir(raw));
	let found = false;
	for (const name of names) {
		const pid = /^coverage-(\d+)-\d+-0\.json$/.exec(name)?.[1];
		if (!pid) continue;
		const { result } = JSON.parse(await readFile(join(raw, name), "utf8"));
		const scripts = result.filter(({ url }) => installedSource(url, dirname(raw)));
		if (!scripts.length) continue;
		const sourceFile = `sources-${pid}.json`;
		assert(names.has(sourceFile), "Missing Pi source capture. Forward PSTACK_COVERAGE_NODE_OPTIONS in the fixture.");
		const sources = JSON.parse(await readFile(join(raw, sourceFile), "utf8"));
		const entries = [];
		for (const { scriptId, url, functions } of scripts) {
			const path = installedSource(url, dirname(raw));
			const captured = sources[scriptId];
			assert(captured?.url === url, `Missing executed source for ${path}.`);
			const code = captured.scriptSource;
			const wrapper = JITI_WRAPPER.exec(code);
			const inlineMap = INLINE_MAP.exec(code);
			assert(wrapper && inlineMap, `Could not remap Jiti coverage for ${path}.`);
			assert(functions[0]?.ranges[0]?.endOffset === code.length, `Coverage offsets do not match ${path}.`);
			const map = JSON.parse(Buffer.from(inlineMap[1], "base64").toString("utf8"));
			const original = join(root, path);
			const originalText = await readFile(original, "utf8");
			assert(
				map.sources.length === 1 && map.sourcesContent[0] === originalText,
				`Unexpected source map for ${path}.`,
			);
			const offset = wrapper[0].length;
			const source = code.slice(offset, inlineMap.index);
			entries.push({
				url: pathToFileURL(`${original}.js`).href,
				source,
				sourceMap: { ...map, sources: [pathToFileURL(original).href] },
				functions: functions.map((fn) => ({
					...fn,
					ranges: fn.ranges.map(({ startOffset, endOffset, count }) => ({
						startOffset: Math.max(0, startOffset - offset),
						endOffset: Math.min(source.length, endOffset - offset),
						count,
					})),
				})),
			});
		}
		if (await report.add(entries)) found = true;
	}
	assert(found, "No coverage from the installed Pi extension was collected.");
}

async function runCoverage() {
	const root = resolve(import.meta.dirname, "..");
	const temp = await realpath(await mkdtemp(join(tmpdir(), "pstack-coverage-")));
	const raw = join(temp, "v8");
	try {
		const tests = spawnSync(process.execPath, ["--test", "scripts/test/package.test.mjs"], {
			cwd: root,
			env: {
				...process.env,
				TMPDIR: temp,
				TMP: temp,
				TEMP: temp,
				NODE_V8_COVERAGE: raw,
				PSTACK_COVERAGE_NODE_OPTIONS: `--import=${import.meta.url}`,
			},
			stdio: "inherit",
			timeout: 600_000,
		});
		if (tests.error) throw tests.error;
		if (tests.signal) throw new Error(`Package tests terminated by ${tests.signal}.`);
		if (tests.status !== 0) {
			process.exitCode = tests.status;
			return;
		}
		const { default: coverageReport } = await import("monocart-coverage-reports");
		const report = coverageReport({
			baseDir: root,
			outputDir: join(root, "coverage"),
			cacheDir: join(temp, "report-cache"),
			clean: false,
			reports: ["console-details", "v8-json"],
			v8Ignore: false,
			all: {
				dir: join(root, "src"),
				filter: isRuntimeTypeScript,
				transformer(entry) {
					entry.source = stripTypeScriptTypes(entry.source);
				},
			},
		});
		await addInstalledCoverage(report, raw, root);
		const results = await report.generate();
		assert(results?.files.length, "The coverage report has no extension source files.");
		for (const [metric, minimum] of Object.entries(THRESHOLDS)) {
			const { covered, total, pct } = results.summary[metric];
			if (total && covered * 100 >= total * minimum) continue;
			console.error(`${metric} coverage ${pct}% is below ${minimum}%.`);
			process.exitCode = 1;
		}
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	await runCoverage();
} else if (process.env.NODE_V8_COVERAGE) {
	captureJitiSource(process.env.NODE_V8_COVERAGE);
}
