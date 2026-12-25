import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hideIn, maskSecrets } from "../guards/secrets.ts";

const STORE = join(".atel", "events.sqlite");
/** atel's consent markers, so a session keeps one choice whether its own adapter or this one records it. */
const OFF_MARKER = "atel.capture-off.v1";
const ON_MARKER = "atel.capture-on.v1";
const RECORDING = "● atel REC";
const TIMEOUT_MS = 10_000;
/** The length from which a text that only scripts got leaves the event for a file. */
const LONG = 16_384;

/** The agent directory: where settings and sessions live, and where the global switch lives. */
export const agentDir = (env: NodeJS.ProcessEnv = process.env) => env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");

/** Its existence arms every session; `/atel global off` removes it. */
export const globalSwitch = (env: NodeJS.ProcessEnv = process.env) => join(agentDir(env), "atel");

export const databasePath = (root: string) => join(root, STORE);

/**
 * The stores this session may write to, most specific first. A subagent runs in
 * `<project>/subagents/<parent id>`, so it shares the project's store instead of one store per child.
 */
export function storeRoots(ctx: ExtensionContext): string[] {
	const dir = ctx.sessionManager.getSessionDir();
	if (!dir || !isAbsolute(dir)) return [];
	const parent = dirname(dir);
	return basename(parent) === "subagents" ? [dirname(parent), dir] : [dir];
}

/** The store that exists right now, or empty. */
export function eventsRoot(ctx: ExtensionContext): string {
	return storeRoots(ctx).find((root) => existsSync(databasePath(root))) ?? "";
}

export interface Capture {
	captureTools: boolean;
	capturePrompts: boolean;
	captureUsage: boolean;
}

/** The switches atel documents; prompts and usage default to whatever tool capture is. */
export function captureFrom(env: NodeJS.ProcessEnv): Capture {
	const captureTools = env.ATEL_PI_TOOLS !== "0";
	return {
		captureTools,
		capturePrompts: env.ATEL_PI_PROMPTS === undefined ? captureTools : env.ATEL_PI_PROMPTS === "1",
		captureUsage: env.ATEL_PI_USAGE === undefined ? captureTools : env.ATEL_PI_USAGE === "1",
	};
}

/** Global flags precede the command, so `init` comes last. */
export const initArgs = (root: string) => ["--project", root, "init", "--storage-only"];

/** One event as the argv and stdin atel's own pi adapter sends, so its normalizer reads ours unchanged. */
export function ingest(event: Record<string, unknown>, where: { root: string; execution: string; session: string; cwd: string }) {
	const argv = [
		"--project",
		where.root,
		"ingest",
		"--harness",
		"pi",
		"--session",
		where.execution,
		"--source-session",
		where.session,
		"--cwd",
		where.cwd,
	];
	return { argv, input: JSON.stringify(event) };
}

/**
 * A tool's result with each long text in its `structuredContent` moved to a file named by its hash, so one that
 * scripts read many times is stored once. `content` stays: the model saw it, and `atel action --output` prints it.
 */
export function fileLongText(result: any, root: string) {
	if (!result?.structuredContent) return result;
	const dir = join(dirname(databasePath(root)), "files");
	const move = (_key: string, value: unknown) => {
		// UTF-8 has no form for half a surrogate pair, so a file could not hold such a text unchanged.
		if (typeof value !== "string" || value.length < LONG || !value.isWellFormed()) return value;
		const file = join(dir, createHash("sha256").update(value).digest("hex"));
		try {
			if (!existsSync(file)) {
				mkdirSync(dir, { recursive: true });
				const part = `${file}.${process.pid}`;
				writeFileSync(part, value);
				renameSync(part, file);
			}
		} catch {
			// The event keeps a text that no file could take.
			return value;
		}
		return { file, bytes: Buffer.byteLength(value) };
	};
	return { ...result, structuredContent: JSON.parse(JSON.stringify(result.structuredContent, move)) };
}

export default function atel(pi: ExtensionAPI) {
	let execution = randomUUID();
	let disabled = false;
	let failed = false;

	function report(ctx: ExtensionContext, message: string) {
		if (failed) return;
		failed = true;
		if (ctx.mode === "tui") ctx.ui.setStatus("atel", `atel: ${message}`);
		process.stderr.write(`atel: ${message}\n`);
	}

	function send(ctx: ExtensionContext, event: Record<string, unknown>): boolean {
		const root = eventsRoot(ctx);
		if (!root) return false;
		const { argv, input } = ingest("result" in event ? { ...event, result: fileLongText(event.result, root) } : event, {
			root,
			execution,
			session: ctx.sessionManager.getSessionId(),
			cwd: ctx.cwd,
		});
		const result = spawnSync("atel", argv, { input, stdio: ["pipe", "ignore", "ignore"], timeout: TIMEOUT_MS });
		if (!result.error && result.status === 0) return true;
		report(ctx, `could not record ${event.type}`);
		return false;
	}

	function record(ctx: ExtensionContext, event: Record<string, unknown>) {
		if (disabled) return;
		const root = eventsRoot(ctx);
		// Init arms the session; a project without a database records nothing.
		if (!root || !existsSync(databasePath(root))) return;
		if (send(ctx, event) && ctx.mode === "tui" && event.type === "session_start") ctx.ui.setStatus("atel", RECORDING);
	}

	/** Creates this session's store once, when the global switch is on. */
	function arm(ctx: ExtensionContext) {
		if (eventsRoot(ctx) || !existsSync(globalSwitch())) return;
		const [root] = storeRoots(ctx);
		if (!root) return;
		const result = spawnSync("atel", initArgs(root), { stdio: ["ignore", "ignore", "ignore"], timeout: TIMEOUT_MS });
		if (result.error || result.status !== 0) report(ctx, "could not create the store");
	}

	pi.on("session_start", (event, ctx) => {
		execution = randomUUID();
		disabled = false;
		failed = false;
		const session = ctx.sessionManager.getSessionId();
		// A manual /atel init targets the project's store, never a subagent's own directory.
		const root = storeRoots(ctx)[0] ?? "";
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.data !== session) continue;
			if (entry.customType === OFF_MARKER) disabled = true;
			if (entry.customType === ON_MARKER) disabled = false;
		}
		arm(ctx);
		pi.registerCommand("atel", {
			description: "Record evidence for this session: /atel init, on, off, global",
			handler: async (args, commandCtx) => {
				const action = args.trim();
				if (action === "global" || action.startsWith("global ")) {
					const setting = action.slice("global".length).trim();
					if (setting === "on") {
						mkdirSync(dirname(globalSwitch()), { recursive: true });
						writeFileSync(globalSwitch(), "");
						arm(commandCtx);
					} else if (setting === "off") {
						rmSync(globalSwitch(), { force: true });
					} else {
						commandCtx.ui.notify("Every session records: " + (existsSync(globalSwitch()) ? "on" : "off") + " (/atel global on|off)", "info");
						return;
					}
					// REC only when this session will really record: the switch alone does not override /atel off or a failed arm.
					if (commandCtx.mode === "tui") commandCtx.ui.setStatus("atel", setting === "on" && !disabled && eventsRoot(commandCtx) ? RECORDING : undefined);
					commandCtx.ui.notify(
						setting === "on"
							? "Every session now records into its project's store; the stores that exist keep recording."
							: "New sessions stop creating a store; the stores that exist keep recording.",
						"info",
					);
					return;
				}
				if (!root) {
					commandCtx.ui.notify("This session is not saved, so there is nowhere to record it.", "warning");
					return;
				}
				if (action === "init") {
					const result = spawnSync("atel", initArgs(root), {
						stdio: ["ignore", "pipe", "pipe"],
						timeout: TIMEOUT_MS,
					});
					if (result.error || result.status !== 0) {
						const why = result.error?.message ?? result.stderr.toString().trim();
						commandCtx.ui.notify("atel init failed: " + why, "error");
						return;
					}
					if (commandCtx.mode === "tui") commandCtx.ui.setStatus("atel", RECORDING);
					commandCtx.ui.notify("Recording into " + databasePath(root) + ".", "info");
					return;
				}
				if (action === "on") {
					if (!existsSync(databasePath(root))) {
						commandCtx.ui.notify("Run /atel init first: this project has no database.", "warning");
						return;
					}
					// Confirm atel can record before showing REC; a resumed session keeps its off choice if it cannot.
					if (disabled && !send(commandCtx, { type: "capture.resumed", ...switches() })) {
						commandCtx.ui.notify("Atel could not record; this session stays off.", "error");
						return;
					}
					disabled = false;
					pi.appendEntry(ON_MARKER, session);
					if (commandCtx.mode === "tui") commandCtx.ui.setStatus("atel", RECORDING);
					commandCtx.ui.notify("Recording for this session.", "info");
					return;
				}
				if (action === "off") {
					if (!disabled) {
						disabled = true;
						pi.appendEntry(OFF_MARKER, session);
						if (commandCtx.mode === "tui") commandCtx.ui.setStatus("atel", undefined);
					}
					commandCtx.ui.notify("Recording off for this session.", "info");
					return;
				}
				commandCtx.ui.notify("Usage: /atel init|on|off|global", "info");
			},
		});
		record(ctx, { type: event.type, reason: event.reason, ...switches() });
	});

	pi.on("session_shutdown", (event, ctx) => {
		try {
			record(ctx, { type: event.type, reason: event.reason });
		} finally {
			if (ctx.mode === "tui") ctx.ui.setStatus("atel", undefined);
		}
	});
	pi.on("turn_start", (event, ctx) => record(ctx, { type: event.type, turnIndex: event.turnIndex }));
	pi.on("turn_end", (event, ctx) => record(ctx, { type: event.type, turnIndex: event.turnIndex }));
	// Finalized messages only: no stream deltas, no provider requests, no second copy of the reply in turn_end.
	pi.on("message_end", (event, ctx) => {
		const capture = captureFrom(process.env);
		const message = event.message;
		if (message.role === "user" && capture.capturePrompts) {
			const content =
				typeof message.content === "string"
					? message.content
					: message.content.filter((part) => part.type === "text").map((part) => ({ type: "text", text: part.text }));
			if (content.length === 0) return;
			record(ctx, { type: event.type, message: { role: message.role, content, timestamp: message.timestamp } });
		} else if (message.role === "assistant" && capture.captureUsage) {
			// The completion and its counters; never the content, diagnostics, or headers.
			const usage = message.usage;
			const cost = usage?.cost;
			record(ctx, {
				type: event.type,
				message: {
					role: message.role,
					provider: message.provider,
					api: message.api,
					model: message.model,
					responseModel: message.responseModel,
					responseId: message.responseId,
					stopReason: message.stopReason,
					timestamp: message.timestamp,
					durationMs: message.durationMs,
					usage: usage && {
						input: usage.input,
						output: usage.output,
						cacheRead: usage.cacheRead,
						cacheWrite: usage.cacheWrite,
						cacheWrite1h: usage.cacheWrite1h,
						imageOutput: usage.imageOutput,
						reasoning: usage.reasoning,
						totalTokens: usage.totalTokens,
						cost: cost && {
							input: cost.input,
							output: cost.output,
							cacheRead: cost.cacheRead,
							cacheWrite: cost.cacheWrite,
							total: cost.total,
							totalFromProvider: cost.totalFromProvider,
						},
					},
				},
			});
		}
	});
	// Allowlisted fields: an omitted payload must stay distinguishable from an explicit null result.
	pi.on("tool_execution_start", (event, ctx) => {
		const capture = captureFrom(process.env);
		record(ctx, {
			type: event.type,
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			parentToolCallId: event.parentToolCallId,
			args: capture.captureTools ? hideIn(event.args, maskSecrets) : undefined,
		});
	});
	pi.on("tool_execution_end", (event, ctx) => {
		const capture = captureFrom(process.env);
		record(ctx, {
			type: event.type,
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			parentToolCallId: event.parentToolCallId,
			isError: event.isError,
			durationMs: event.durationMs,
			result: capture.captureTools ? hideIn(event.result, maskSecrets) : undefined,
		});
	});
}

/** The switches atel's own adapter sends beside an event's type, not under a key of their own. */
const switches = () => {
	const capture = captureFrom(process.env);
	return {
		toolCapture: capture.captureTools ? "full" : "metadata",
		capturePrompts: capture.capturePrompts,
		captureUsage: capture.captureUsage,
	};
};
