import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const claude = readFileSync(0, "utf8");
const pi = readFileSync(new URL("../harness/pstack/pi/docs/harness/pi.md", import.meta.url), "utf8");

function outline(guide, host) {
	const rows = [];
	for (const line of guide.split("\n")) {
		if (line.startsWith("## ")) rows.push(line);
		const row = /^\| (.*?) \| (.*?) \|$/.exec(line);
		if (!row) continue;
		const [, label, mapping] = row;
		if (label === "---" || label === "`Read`, `Write`, `Edit`, `Bash`") continue;
		if (label === "Cursor") assert.equal(mapping, host, "Unexpected mapping table header");
		rows.push(label);
	}
	return rows;
}

assert.deepEqual(outline(pi, "Pi"), outline(claude, "Claude Code"), "The Pi guide must mirror the Claude Code outline");
console.log("The Pi guide preserves the pinned Claude Code sections and Cursor rows.");
