import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { missingReleases, releaseNotes } from "../scripts/plan-github-releases.ts";

test("release planner uses the current Pi changelog and still reads previous release headings", () => {
	const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
	assert.match(releaseNotes(changelog, version), /Rebuild the package for Pi/);
	assert.match(releaseNotes("## 1.0.0\n\nPrevious release notes.\n", "1.0.0"), /Previous release notes\./);
	assert.throws(() => releaseNotes(changelog, "99.0.0"), /Missing changelog entry/);
});

test("release planner selects only unreleased stable versions", () => {
	assert.deepEqual(
		missingReleases({ versions: ["0.0.0-stage", "1.0.0", "2.0.0"], "dist-tags.latest": "2.0.0" }, [
			[{ draft: false, tag_name: "v1.0.0" }],
		]),
		{ versions: ["2.0.0"], latest: "2.0.0" },
	);
});
