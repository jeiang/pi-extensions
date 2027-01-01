import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

export interface UsageWindow {
	label: string;
	percent: number;
	resetsAt?: number;
	/** Limits one model only; the footer shows it while the session runs that model. */
	scoped?: boolean;
	/** The model a scoped window limits, by display name. */
	model?: string;
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** Whether `window` limits `model` (an id such as claude-fable-5-2): an unscoped window limits every model, a scoped one the model it names. */
export const limits = (window: UsageWindow, model: string) => !window.scoped || (window.model !== undefined && slug(model).includes(slug(window.model)));

interface Source {
	provider: string;
	name: string;
	url: string;
	headers: Record<string, string>;
	/** oauth sends only an OAuth token; api-key accepts the provider's stored API key too. */
	credential: "oauth" | "api-key";
	parse(payload: unknown): UsageWindow[];
}

export type Report =
	| { name: string; windows: UsageWindow[]; note?: string }
	| { name: string; error: string };

/** Anthropic allows about 30 requests an hour per account on its usage endpoint, shared by every client, so one attempt every five minutes stays well under it. */
const GAP_MS = 5 * 60_000;
/** What a 429 waits: its `retry-after` reads 0 while the endpoint keeps refusing. */
const BACKOFF_MS = 15 * 60_000;
/** The poll wakes this often and fetches once the gap has passed. */
const TICK_MS = 60_000;
const TIMEOUT_MS = 10_000;
/** A fetch cannot outlast its timeouts, so a lock older than this belongs to a process that died. */
const LOCK_STALE_MS = 60_000;
/** How long to wait for another session's fetch, whose report lands in the state file. */
const LOCK_WAIT_MS = 5_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function windowLabel(seconds: number): string {
	return seconds >= 86_400 ? `${Math.round(seconds / 86_400)}d` : `${Math.max(1, Math.round(seconds / 3600))}h`;
}

/** Anthropic `GET /api/oauth/usage`: the `limits` list (session, weekly_all, weekly_scoped). */
export function parseAnthropic(payload: unknown): UsageWindow[] {
	if (!isRecord(payload) || !Array.isArray(payload.limits)) return [];
	const labels: Record<string, string> = { session: "5h", weekly_all: "7d", weekly_scoped: "7d" };
	return payload.limits.flatMap((limit): UsageWindow[] => {
		if (!isRecord(limit) || typeof limit.kind !== "string" || typeof limit.percent !== "number") return [];
		const model = isRecord(limit.scope) && isRecord(limit.scope.model) ? limit.scope.model.display_name : undefined;
		const resetsAt = typeof limit.resets_at === "string" ? Date.parse(limit.resets_at) : Number.NaN;
		return [
			{
				label: [labels[limit.kind] ?? limit.kind, typeof model === "string" ? model : undefined].filter(Boolean).join(" "),
				percent: limit.percent,
				...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
				...(limit.scope ? { scoped: true } : {}),
				...(typeof model === "string" ? { model } : {}),
			},
		];
	});
}

/** ChatGPT `GET /backend-api/wham/usage`: `rate_limit.primary_window` and `secondary_window`. */
export function parseCodex(payload: unknown): UsageWindow[] {
	if (!isRecord(payload) || !isRecord(payload.rate_limit)) return [];
	const rateLimit = payload.rate_limit;
	return [rateLimit.primary_window, rateLimit.secondary_window].flatMap((window): UsageWindow[] => {
		if (!isRecord(window) || typeof window.used_percent !== "number") return [];
		return [
			{
				label: typeof window.limit_window_seconds === "number" ? windowLabel(window.limit_window_seconds) : "window",
				percent: window.used_percent,
				...(typeof window.reset_at === "number" ? { resetsAt: window.reset_at * 1000 } : {}),
			},
		];
	});
}

/** RouterPlus `GET /v1/usage/t3code`: the monthly pass allowance and its first-day cap. */
export function parseRouterPlus(payload: unknown): UsageWindow[] {
	if (!isRecord(payload) || !Array.isArray(payload.accounts)) return [];
	const labels: Record<string, string> = { pass: "pass", "pass-first-day": "day1" };
	const account = payload.accounts.find((candidate) => isRecord(candidate) && Array.isArray(candidate.windows));
	if (!isRecord(account) || !Array.isArray(account.windows)) return [];
	return account.windows.flatMap((window): UsageWindow[] => {
		if (!isRecord(window) || typeof window.id !== "string" || typeof window.usedPercent !== "number") return [];
		const label = labels[window.id];
		if (label === undefined) return [];
		const resetsAt = typeof window.resetsAt === "string" ? Date.parse(window.resetsAt) : Number.NaN;
		return [{ label, percent: window.usedPercent, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) }];
	});
}

/** OpenCode Go `GET /zen/go/v1/usage`: rolling (5h), weekly (7d), monthly (30d). */
export function parseOpencodeGo(payload: unknown): UsageWindow[] {
	if (!isRecord(payload) || !isRecord(payload.usage)) return [];
	const usage = payload.usage;
	const windows = [["rolling", "5h"], ["weekly", "7d"], ["monthly", "30d"]] as const;
	return windows.flatMap(([key, label]): UsageWindow[] => {
		const window = usage[key];
		if (!isRecord(window) || typeof window.percent !== "number") return [];
		const resetsAt = typeof window.resetsAt === "string" ? Date.parse(window.resetsAt) : Number.NaN;
		return [{ label, percent: window.percent, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) }];
	});
}

const SOURCES: Source[] = [
	{
		provider: "anthropic",
		name: "claude",
		url: "https://api.anthropic.com/api/oauth/usage",
		headers: { "anthropic-beta": "oauth-2025-04-20" },
		credential: "oauth",
		parse: parseAnthropic,
	},
	{ provider: "openai-codex", name: "codex", url: "https://chatgpt.com/backend-api/wham/usage", headers: {}, credential: "oauth", parse: parseCodex },
	{
		provider: "opencode-go",
		name: "opencode go",
		url: "https://opencode.ai/zen/go/v1/usage",
		headers: {},
		credential: "api-key",
		parse: parseOpencodeGo,
	},
	{
		provider: "routerplus",
		name: "routerplus",
		url: "https://api.routerplus.com/v1/usage/t3code",
		headers: {},
		credential: "api-key",
		parse: parseRouterPlus,
	},
];

/** What this host knows about one source: when it last asked, what it last read, and when it may ask again. */
interface Entry {
	/** When the last request ran, whether it succeeded or failed. */
	at: number;
	/** No request before this, after a 429. */
	retryAt?: number;
	/** The last payload and when it was read, kept so a failed refresh leaves the charts their numbers. */
	report?: { windows: UsageWindow[]; at: number };
	/** Why the last request failed. */
	error?: string;
}

type State = Record<string, Entry>;

/** Every pi session on this host shares one request budget through this file. */
const stateFile = () => join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "pi-usage", "state.json");

function toEntry(value: unknown): Entry | undefined {
	if (!isRecord(value) || typeof value.at !== "number") return undefined;
	const entry: Entry = { at: value.at };
	if (typeof value.retryAt === "number") entry.retryAt = value.retryAt;
	if (typeof value.error === "string") entry.error = value.error;
	const report = value.report;
	if (isRecord(report) && typeof report.at === "number" && Array.isArray(report.windows))
		entry.report = { at: report.at, windows: report.windows as UsageWindow[] };
	return entry;
}

function readState(): State {
	try {
		const parsed: unknown = JSON.parse(readFileSync(stateFile(), "utf8"));
		if (!isRecord(parsed)) return {};
		return Object.fromEntries(
			SOURCES.flatMap((source) => {
				const entry = toEntry(parsed[source.name]);
				return entry === undefined ? [] : [[source.name, entry] as const];
			}),
		);
	} catch {
		return {};
	}
}

function writeState(state: State) {
	const file = stateFile();
	mkdirSync(dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}`;
	writeFileSync(temporary, JSON.stringify(state));
	renameSync(temporary, file);
}

/** Whether a request is due: none ran within the gap, and no 429's wait forbids it. */
export function dueFor(entry: Pick<Entry, "at" | "retryAt"> | undefined, now: number): boolean {
	return entry === undefined || (now >= (entry.retryAt ?? 0) && now - entry.at >= GAP_MS);
}

function acquire(lock: string): boolean {
	try {
		mkdirSync(lock);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		return false;
	}
}

/** Runs `work` while no other pi session fetches, so the host's sessions poll once between them. */
async function locked<T>(work: () => Promise<T>): Promise<T | undefined> {
	const lock = join(dirname(stateFile()), "lock");
	mkdirSync(dirname(lock), { recursive: true });
	const deadline = Date.now() + LOCK_WAIT_MS;
	while (!acquire(lock)) {
		if (Date.now() >= deadline) return undefined;
		try {
			if (Date.now() - statSync(lock).mtimeMs >= LOCK_STALE_MS) rmdirSync(lock);
		} catch (error) {
			// Another session can release the lock between mkdir, stat and rmdir.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	try {
		return await work();
	} finally {
		try {
			rmdirSync(lock);
		} catch {
			// A lock that went stale has been taken over by another session.
		}
	}
}

/** The credential a usage source accepts: OAuth only for Anthropic/Codex, stored API key allowed for OpenCode Go and RouterPlus. */
async function tokenFor(ctx: ExtensionContext, source: Source): Promise<string | undefined> {
	const auth = await ctx.modelRegistry.getProviderAuth(source.provider).catch(() => undefined);
	const key = auth?.auth.apiKey;
	if (!key) return undefined;
	return source.credential === "oauth" ? (auth.source === "OAuth" ? key : undefined) : key;
}

async function fetchSource(source: Source, token: string, previous: Entry | undefined, now: number): Promise<Entry> {
	try {
		const response = await fetch(source.url, {
			headers: { ...source.headers, authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!response.ok)
			return attemptFailed(previous, now, `HTTP ${response.status}`, {
				retryAfter: response.status === 429 ? response.headers.get("retry-after") : undefined,
				// A refused token is a login that is gone; its numbers must not outlive it.
				drop: response.status === 401 || response.status === 403,
			});
		return { at: now, report: { windows: source.parse(await response.json()), at: now } };
	} catch (error) {
		return attemptFailed(previous, now, error instanceof Error ? error.message : String(error));
	}
}

/** What a failed attempt leaves: the attempt stamped, the last payload kept, the error, and a 429's wait, whose `retry-after` reads 0 while the endpoint keeps refusing. */
export function attemptFailed(
	previous: Entry | undefined,
	now: number,
	error: string,
	options: { retryAfter?: string | null; drop?: boolean } = {},
): Entry {
	const seconds = Number(options.retryAfter);
	const kept = options.drop ? undefined : previous?.report;
	return {
		at: now,
		error,
		...(kept === undefined ? {} : { report: kept }),
		...(options.retryAfter === undefined
			? {}
			: { retryAt: now + Math.max(BACKOFF_MS, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0) }),
	};
}

/** What the state says about each source after a tick: a request for every source that is due. */
async function collect(ctx: ExtensionContext): Promise<State> {
	const state = await locked(async () => {
		const state = readState();
		const now = Date.now();
		let changed = false;
		for (const source of SOURCES) {
			const entry = state[source.name];
			const token = await tokenFor(ctx, source);
			if (token === undefined) {
				// Logging out takes the numbers with it at once, not at the next attempt: the footer draws what the state holds.
				if (entry?.report === undefined) continue;
				state[source.name] = { at: entry.at };
				changed = true;
			} else if (dueFor(entry, now)) {
				state[source.name] = await fetchSource(source, token, entry, now);
				changed = true;
			}
		}
		if (changed) writeState(state);
		return state;
	});
	return state ?? readState();
}

const clock = (at: number) =>
	new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function reportsOf(state: Record<string, Entry>, now: number): Report[] {
	return SOURCES.flatMap((source): Report[] => {
		const entry = state[source.name];
		if (entry === undefined) return [];
		const retry = entry.retryAt !== undefined && entry.retryAt > now ? `, next try ${clock(entry.retryAt)}` : "";
		// An attempt that found no OAuth login has nothing to report.
		if (entry.report === undefined)
			return entry.error === undefined ? [] : [{ name: source.name, error: `${entry.error}${retry}` }];
		const note = entry.error === undefined ? undefined : `${entry.error}${retry}, read ${formatSpan(now - entry.report.at)} ago`;
		return [{ name: source.name, windows: entry.report.windows, ...(note === undefined ? {} : { note }) }];
	});
}

// pi loads each extension separately, so the footer extension reads the reports from here.
const KEY = Symbol.for("pi-extensions.usage");
interface Shared {
	reports: Report[];
	onChange?: () => void;
}
const store = globalThis as typeof globalThis & { [KEY]?: Shared };
export const usageShared = (): Shared => (store[KEY] ??= { reports: [] });

/** The reports from the provider the current model uses; other providers stay hidden. */
export function reportsForProvider(reports: Report[], provider: string | undefined): Report[] {
	const name = SOURCES.find((source) => source.provider === provider)?.name;
	return name === undefined ? [] : reports.filter((report) => report.name === name);
}

/** The windows `provider`'s subscription reported last; none without an OAuth login or a report yet. */
export function providerWindows(provider: string): UsageWindow[] {
	const name = SOURCES.find((source) => source.provider === provider)?.name;
	const report = usageShared().reports.find((candidate) => candidate.name === name);
	return report && "windows" in report ? report.windows : [];
}

export type UsageLevel = "success" | "warning" | "error";
const BAR_CELLS = 24;

export function usageLevel(percent: number): UsageLevel {
	return percent >= 80 ? "error" : percent >= 50 ? "warning" : "success";
}

function formatSpan(ms: number): string {
	const minutes = Math.max(0, Math.round(ms / 60_000));
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
	return `${Math.floor(hours / 24)}d${String(hours % 24).padStart(2, "0")}h`;
}

/** One bar per window: used, remaining, and the time to its reset. */
export function chartLines(reports: Report[], now: number, color: (level: UsageLevel, text: string) => string = (_level, text) => text): string[] {
	if (reports.length === 0) return ["No subscription logins for anthropic, openai-codex, opencode-go, or routerplus"];
	return reports.flatMap((report) => {
		if (!("windows" in report)) return [`${report.name}: ${report.error}`];
		const lines = report.windows.map((window) => {
			const used = Math.min(100, Math.max(0, Math.round(window.percent)));
			const filled = Math.round((used / 100) * BAR_CELLS);
			const bar = color(usageLevel(used), "█".repeat(filled)) + "░".repeat(BAR_CELLS - filled);
			const reset = window.resetsAt === undefined ? "" : `  resets in ${formatSpan(window.resetsAt - now)}`;
			return `  ${window.label.padEnd(10)} ${bar} ${`${used}%`.padStart(4)} used ${`${100 - used}%`.padStart(4)} left${reset}`;
		});
		const header = report.note === undefined ? report.name : `${report.name} (${report.note})`;
		return [header, ...(lines.length > 0 ? lines : ["  no limits reported"])];
	});
}

interface Snapshot {
	reports: Report[];
	at: number;
}

/** Subscription usage limits (Claude, ChatGPT Codex, OpenCode Go, RouterPlus): published for the footer extension, and charted by `/usage`. */
export default function (pi: ExtensionAPI) {
	let pending: Promise<Report[]> | undefined;

	const refresh = (ctx: ExtensionContext): Promise<Report[]> => {
		if (pending) return pending;
		pending = collect(ctx)
			.then((state) => {
				const shared = usageShared();
				shared.reports = reportsOf(state, Date.now());
				shared.onChange?.();
				return shared.reports;
			})
			.finally(() => {
				pending = undefined;
			});
		return pending;
	};

	let poll: NodeJS.Timeout | undefined;

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		// Another session's report answers at once; a request goes out only once the gap has passed.
		void refresh(ctx).catch(() => {});
		clearInterval(poll);
		// A replaced session's ctx throws; the next session_start starts the poll on its own.
		poll = setInterval(() => void refresh(ctx).catch(() => {}), TICK_MS);
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (ctx.hasUI) void refresh(ctx).catch(() => {});
	});

	pi.on("session_shutdown", () => {
		clearInterval(poll);
		poll = undefined;
	});

	pi.registerEntryRenderer<Snapshot>("usage", (entry, _options, theme) =>
		entry.data ? new Text(chartLines(entry.data.reports, entry.data.at, (level, text) => theme.fg(level, text)).join("\n"), 1, 0) : undefined,
	);

	pi.registerCommand("usage", {
		description: "Chart subscription usage limits for Claude, ChatGPT Codex, OpenCode Go, and RouterPlus",
		handler: async (_args, ctx) => {
			const snapshot: Snapshot = { reports: await refresh(ctx), at: Date.now() };
			// An entry is drawn in the transcript and never sent to the model.
			if (ctx.mode === "tui") pi.appendEntry("usage", snapshot);
			else ctx.ui.notify(chartLines(snapshot.reports, snapshot.at).join("\n"), "info");
		},
	});
}
