import { truncateTail } from "@earendil-works/pi-coding-agent";

const pathsOf = (input: Record<string, unknown>): string[] => [
	...(typeof input.path === "string" ? [input.path] : []),
	...(Array.isArray(input.paths) ? input.paths.filter((path): path is string => typeof path === "string") : []),
	...(typeof input.input === "string" ? [...input.input.matchAll(/\[([^\]#\n]+)#/g)].map((match) => match[1] ?? "") : []),
];

/** The argument that names what a tool call was about, for one line of a digest. */
export const summaryOf = (input: Record<string, unknown>): string | undefined =>
	[input.command, input.pattern, pathsOf(input)[0], input.op, input.action].find((value) => typeof value === "string");

export const clip = (text: string, limit: number) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
};

export const duration = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`);

/** The last `lines` lines of `output`, cut to `maxBytes` (pi's default when omitted), and whether that left anything out. */
export function lastLines(output: string, lines: number, maxBytes?: number) {
	const { content, truncated } = truncateTail(output.replace(/\n$/, ""), { maxLines: Math.max(1, Math.floor(lines)), ...(maxBytes ? { maxBytes } : {}) });
	return { content, truncated };
}
