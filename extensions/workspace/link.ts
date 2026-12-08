import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Names the directory a subagent child and its parent exchange lines through. */
export const LINK_ENV = "PI_SUBAGENT_LINK";
/** Set when the parent can answer the child's questions. */
export const ASK_ENV = "PI_SUBAGENT_ASK";
/** Set in every subagent child, whose tools read and never change anything. */
export const CHILD_ENV = "PI_SUBAGENT";

// Not .jsonl: pi takes every .jsonl under a session directory for a transcript.
export const eventsFile = (link: string) => join(link, "events.ndjson");
export const inboxFile = (link: string) => join(link, "inbox.ndjson");

export const appendLine = (file: string, record: unknown) => appendFileSync(file, `${JSON.stringify(record)}\n`);

/** Calls `onLine` for each whole line appended to `file`. The returned function reads what is left and stops. */
export function follow(file: string, onLine: (line: string) => void, everyMs = 250): () => void {
	let offset = 0;
	let partial = "";
	const drain = () => {
		let fd: number;
		try {
			fd = openSync(file, "r");
		} catch {
			return;
		}
		try {
			const size = fstatSync(fd).size;
			if (size <= offset) return;
			const chunk = Buffer.alloc(size - offset);
			offset += readSync(fd, chunk, 0, chunk.length, offset);
			const lines = (partial + chunk.toString("utf8")).split("\n");
			partial = lines.pop() ?? "";
			for (const line of lines) if (line) onLine(line);
		} finally {
			closeSync(fd);
		}
	};
	const timer = setInterval(drain, everyMs);
	return () => {
		clearInterval(timer);
		drain();
	};
}

/**
 * The child's end of the link: it takes the parent's messages as steers, or as the answer to a question it asked,
 * and in a pane, where no JSON stream reaches the parent, reports its progress and final answer.
 */
export function registerChildLink(pi: ExtensionAPI, link: string) {
	const emit = (record: unknown) => {
		try {
			appendLine(eventsFile(link), record);
		} catch {
			// The parent removed the link; the child carries on for whoever is watching its pane.
		}
	};
	let idle = true;
	// The task on the command line arrives as typed input too.
	let started = false;
	let answer: ((text: string) => void) | undefined;
	const stop = follow(inboxFile(link), (line) => {
		let message: { text?: unknown };
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (typeof message.text !== "string") return;
		if (answer) return answer(message.text);
		pi.sendUserMessage(`Message from the agent that started you:\n${message.text}`, idle ? undefined : { deliverAs: "steer" });
	});
	pi.on("session_shutdown", stop);
	pi.on("agent_start", () => {
		idle = false;
		started = true;
	});
	pi.on("agent_settled", (event, ctx) => {
		idle = true;
		if (ctx.mode === "tui") emit({ type: "settled", aborted: event.aborted });
	});
	pi.on("tool_execution_start", (event, ctx) => {
		if (ctx.mode === "tui") emit({ type: "tool_execution_start", toolName: event.toolName });
	});
	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (ctx.mode !== "tui" || message.role !== "assistant") return;
		emit({
			type: "message_end",
			message: { role: "assistant", content: message.content.filter((part) => part.type === "text"), stopReason: message.stopReason, errorMessage: message.errorMessage, usage: message.usage },
		});
	});
	pi.on("input", (event) => {
		if (event.source === "interactive" && started) emit({ type: "typed" });
	});

	if (!process.env[ASK_ENV]) return;
	const params = Type.Object({ question: Type.String({ description: "The one question, with the options you see and what each would change." }) });
	pi.registerTool({
		name: "ask_parent",
		label: "Ask parent",
		description:
			"Ask the agent that started you one question and wait for its answer. Use it only when the task and the repository cannot answer it and a wrong guess would waste the task; otherwise state your assumption in the final answer.",
		parameters: params,
		execute(_id, input, signal) {
			const waiting = Promise.withResolvers<string>();
			answer = waiting.resolve;
			signal?.addEventListener("abort", () => waiting.reject(new Error("Cancelled before the parent answered.")), { once: true });
			emit({ type: "ask", question: input.question });
			return waiting.promise
				.then((text) => ({ content: [{ type: "text" as const, text }], details: undefined }))
				.finally(() => {
					answer = undefined;
				});
		},
	});
}
