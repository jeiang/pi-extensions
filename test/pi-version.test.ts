import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
	devDependencies?: Record<string, string>;
};
const pinned = pkg.devDependencies?.["@earendil-works/pi-coding-agent"];
let installed: string | undefined;
try {
	installed = execFileSync("pi", ["--version"], { encoding: "utf8", timeout: 5000 }).trim();
} catch {
	installed = undefined;
}

test("the pi version matches the installed pi", { skip: installed === undefined ? "pi is not on PATH" : false }, () => {
	assert.ok(pinned, "package.json pins @earendil-works/pi-coding-agent");
	assert.equal(installed, pinned);
});
