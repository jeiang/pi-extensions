import type { CompactionEntry, ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

/** Entries before the second-to-last compaction are summarized; the retained two-compaction window is what memory keeps. */
const KEEP_COMPACTIONS = 2;

type Mutable = Record<string, unknown>;
type Part = Record<string, unknown>;

interface SlimmableSession {
	getBranch(): readonly SessionEntry[];
	getEntries(): readonly SessionEntry[];
}

export interface SlimResult {
	slimmed: number;
	anchor?: string;
}

const slimmed = new WeakSet<object>();

/** Secret placeholder tags in text, kept so a new secret never reuses their numbers. */
function secretTags(value: unknown, tags = new Set<string>()): Set<string> {
	if (typeof value === "string") {
		for (const match of value.match(/<secret:\d+>/g) ?? []) tags.add(match);
	} else if (Array.isArray(value)) {
		for (const item of value) secretTags(item, tags);
	} else if (value && typeof value === "object") {
		const object = value as Record<string, unknown>;
		// Image payloads are base64; scanning them is wasted work and they cannot carry placeholders.
		if (object.type === "image") return tags;
		for (const [key, item] of Object.entries(object)) {
			if (key === "data" && typeof item === "string" && item.length > 256) continue;
			secretTags(item, tags);
		}
	}
	return tags;
}

function omitted(label: string, tags: Set<string>): string {
	return `[${label} omitted from memory${tags.size === 0 ? "" : `; secret references: ${[...tags].join(", ")}`}]`;
}

/** A string or content-part list with image data and old thinking removed; text stays for digests and search. */
function slimContent(content: unknown): [unknown, boolean] {
	if (typeof content === "string" || !Array.isArray(content)) return [content, false];
	let changed = false;
	const parts = content.map((part) => {
		if (!part || typeof part !== "object") return part;
		const value = part as Part;
		switch (value.type) {
			case "image":
				changed = true;
				return { type: "text", text: "[image]" };
			case "thinking":
				changed = true;
				return { type: "thinking", thinking: "[thinking omitted from memory]" };
			case "toolCall": {
				const tags = secretTags(value);
				const note = omitted("arguments", tags);
				const next: Part = { type: "toolCall", id: value.id, name: value.name, arguments: { omitted: note } };
				if (value.namespace !== undefined) next.namespace = value.namespace;
				changed = true;
				return next;
			}
			default:
				return part;
		}
	});
	return changed ? [parts, true] : [content, false];
}

function slimToolResult(message: Mutable): boolean {
	const tags = new Set<string>();
	const content = message.content;
	if (Array.isArray(content)) {
		for (const part of content) if (part && typeof part === "object" && (part as Part).type !== "image") secretTags(part, tags);
	} else {
		secretTags(content, tags);
	}
	secretTags(message.details, tags);
	secretTags(message.nestedCalls, tags);
	const note = omitted("earlier tool result", tags);
	let changed = false;
	const current = Array.isArray(content) && content.length === 1 ? content[0] as Part | undefined : undefined;
	if (current?.type !== "text" || current.text !== note) {
		message.content = [{ type: "text", text: note }];
		changed = true;
	}
	if ("nestedCalls" in message) {
		delete message.nestedCalls;
		changed = true;
	}
	// Questionnaire details hold the picks the digest shows.
	if (message.toolName !== "questionnaire" && "details" in message) {
		delete message.details;
		changed = true;
	}
	return changed;
}

function slimSystem(message: Mutable): boolean {
	const tags = new Set<string>();
	secretTags(message.content, tags);
	secretTags(message.sections, tags);
	secretTags(message.toolsAdded, tags);
	secretTags(message.toolsRemoved, tags);
	const note = omitted("earlier system message", tags);
	let changed = false;
	if (message.content !== note) {
		message.content = note;
		changed = true;
	}
	for (const key of ["sections", "toolsAdded", "toolsRemoved"]) {
		if (key in message) {
			delete message[key];
			changed = true;
		}
	}
	return changed;
}

function slimMessage(entry: SessionEntry & Mutable): boolean {
	const message = entry.message as Mutable | undefined;
	if (!message || typeof message !== "object") return false;
	switch (message.role) {
		case "toolResult":
			return slimToolResult(message);
		case "system":
			return slimSystem(message);
		case "bashExecution": {
			const tags = secretTags(message.output);
			const note = omitted("earlier command output", tags);
			if (message.output === note) return false;
			message.output = note;
			return true;
		}
		default: {
			const content = message.content;
			const [next, changed] = slimContent(content);
			if (!changed) return false;
			message.content = next;
			return true;
		}
	}
}

function slimEntry(entry: SessionEntry): boolean {
	if (slimmed.has(entry)) return false;
	slimmed.add(entry);
	if (entry.type === "message") return slimMessage(entry as SessionEntry & Mutable);
	if (entry.type === "custom_message") {
		const value = entry as unknown as Mutable;
		const [content, changed] = slimContent(value.content);
		if (!changed) return false;
		value.content = content;
		return true;
	}
	if (entry.type === "custom" && entry.customType === "image") {
		const value = entry as unknown as Mutable;
		if (value.data === undefined) return false;
		value.data = undefined;
		return true;
	}
	return false;
}

/**
 * Keep the model context and tree state, but drop the heavy payloads of entries older than the
 * retained two-compaction window. The session file is never rewritten; it keeps the full history.
 */
export function slimSession(session: SlimmableSession): SlimResult {
	const branch = session.getBranch();
	const compactions = branch.filter((entry): entry is CompactionEntry => entry.type === "compaction");
	const latest = compactions.at(-1);
	const previous = compactions.at(-KEEP_COMPACTIONS);
	if (!latest || !previous) return { slimmed: 0 };
	let anchor = branch.indexOf(previous);
	// The newest compaction's kept tail can start before the previous compaction.
	const kept = branch.findIndex((entry) => entry.id === latest.firstKeptEntryId);
	if (kept >= 0 && kept < anchor) anchor = kept;
	let count = 0;
	for (const entry of branch.slice(0, anchor)) {
		if (slimEntry(entry)) count++;
	}
	if (count > 0) {
		const bun = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun;
		try {
			bun?.gc?.(true);
		} catch {
			// Collection is an optimization; the references are dropped either way.
		}
	}
	return { slimmed: count, anchor: branch[anchor]?.id };
}

export default function (pi: ExtensionAPI) {
	const slim = (ctx: { sessionManager: SlimmableSession }) => slimSession(ctx.sessionManager);
	pi.on("session_start", (_event, ctx) => {
		slim(ctx);
	});
	pi.on("session_compact", (_event, ctx) => {
		slim(ctx);
	});
}
