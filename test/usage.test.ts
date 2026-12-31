import assert from "node:assert/strict";
import { test } from "node:test";
import { attemptFailed, chartLines, dueFor, parseAnthropic, parseCodex, parseOpencodeGo, reportsOf } from "../extensions/usage/index.ts";

test("parses Anthropic limits, marking model-scoped ones", () => {
	const windows = parseAnthropic({
		five_hour: { utilization: 14 },
		limits: [
			{ kind: "session", percent: 14, resets_at: "2026-11-20T03:30:00.003162+00:00", scope: null },
			{ kind: "weekly_all", percent: 47, resets_at: "2026-11-21T15:00:00+00:00", scope: null },
			{ kind: "weekly_scoped", percent: 35, resets_at: "bad", scope: { model: { id: null, display_name: "Fable" } } },
			{ kind: "session", percent: "14" },
			null,
		],
	});
	assert.deepEqual(windows, [
		{ label: "5h", percent: 14, resetsAt: Date.parse("2026-11-20T03:30:00.003162+00:00") },
		{ label: "7d", percent: 47, resetsAt: Date.parse("2026-11-21T15:00:00+00:00") },
		{ label: "7d Fable", percent: 35, scoped: true, model: "Fable" },
	]);
});

test("parses Codex primary and secondary windows", () => {
	const windows = parseCodex({
		rate_limit: {
			primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1795155627 },
			secondary_window: { used_percent: 100, limit_window_seconds: 604800 },
		},
	});
	assert.deepEqual(windows, [
		{ label: "5h", percent: 0, resetsAt: 1795155627000 },
		{ label: "7d", percent: 100 },
	]);
});

test("parses OpenCode Go rolling, weekly, and monthly windows", () => {
	const windows = parseOpencodeGo({
		usage: {
			rolling: { status: "ok", percent: 10, resetsAt: "2026-12-31T21:28:46.000Z" },
			weekly: { status: "ok", percent: 57, resetsAt: "2027-01-04T00:00:00.000Z" },
			monthly: { status: "ok", percent: 32, resetsAt: "bad" },
		},
	});
	assert.deepEqual(windows, [
		{ label: "5h", percent: 10, resetsAt: Date.parse("2026-12-31T21:28:46.000Z") },
		{ label: "7d", percent: 57, resetsAt: Date.parse("2027-01-04T00:00:00.000Z") },
		{ label: "30d", percent: 32 },
	]);
});

test("ignores malformed payloads", () => {
	for (const payload of [null, "x", [], { limits: "x" }, { rate_limit: [] }, { usage: "x" }]) {
		assert.deepEqual(parseAnthropic(payload), []);
		assert.deepEqual(parseCodex(payload), []);
		assert.deepEqual(parseOpencodeGo(payload), []);
	}
});

test("the chart draws one bar per window, colored by how much is used", () => {
	const now = 1_000_000;
	const lines = chartLines(
		[
			{ name: "claude", windows: [{ label: "5h", percent: 50, resetsAt: now + 90 * 60_000 }, { label: "7d Fable", percent: 100, scoped: true }] },
			{ name: "codex", error: "HTTP 401" },
		],
		now,
		(level, text) => `<${level}>${text}`,
	);
	assert.deepEqual(lines, [
		"claude",
		`  5h         <warning>${"█".repeat(12)}${"░".repeat(12)}  50% used  50% left  resets in 1h30m`,
		`  7d Fable   <error>${"█".repeat(24)} 100% used   0% left`,
		"codex: HTTP 401",
	]);
});

test("an attempt every five minutes, and a 429's wait blocks it longer", () => {
	const now = 1_800_000_000_000;
	assert.equal(dueFor(undefined, now), true);
	assert.equal(dueFor({ at: now - 4 * 60_000 }, now), false);
	assert.equal(dueFor({ at: now - 5 * 60_000 }, now), true);
	assert.equal(dueFor({ at: now - 5 * 60_000, retryAt: now + 10 * 60_000 }, now), false);
});

test("a failed refresh keeps the last windows and says why they are old", () => {
	const lines = chartLines(
		[{ name: "claude", windows: [{ label: "5h", percent: 14 }], note: "HTTP 429, next try 10:15, read 12m ago" }],
		1_800_000_000_000,
	);
	assert.equal(lines[0], "claude (HTTP 429, next try 10:15, read 12m ago)");
});

test("a report keeps the last windows through a failure, and an attempt without a login reports nothing", () => {
	const now = 1_800_000_000_000;
	const reports = reportsOf(
		{
			claude: { at: now, report: { at: now - 12 * 60_000, windows: [{ label: "5h", percent: 14 }] }, error: "HTTP 429", retryAt: now + 15 * 60_000 },
			codex: { at: now },
		},
		now,
	);
	const [report] = reports;
	assert.ok(report);
	assert.deepEqual("windows" in report ? report.windows : undefined, [{ label: "5h", percent: 14 }]);
	assert.match("note" in report ? (report.note ?? "") : "", /^HTTP 429, next try .+, read 12m ago$/);
});

test("a refused login drops the windows a failed attempt would otherwise keep", () => {
	const now = 1_800_000_000_000;
	const previous = { at: now - 60_000, report: { at: now - 60_000, windows: [{ label: "5h", percent: 14 }] } };
	assert.deepEqual(attemptFailed(previous, now, "HTTP 500").report, previous.report);
	assert.deepEqual(attemptFailed(previous, now, "HTTP 401", { drop: true }), { at: now, error: "HTTP 401" });
	assert.deepEqual(attemptFailed(previous, now, "HTTP 429", { retryAfter: "0" }), {
		at: now,
		error: "HTTP 429",
		report: previous.report,
		retryAt: now + 15 * 60_000,
	});
});
