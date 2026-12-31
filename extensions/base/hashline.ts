import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionPath } from "./cwd.ts";

/** Text a reader wants as it stands. */
export const PROSE = /^\.(mdx?|txt|jsonl?|jsonc|ya?ml|toml|lock|html?|css|csv|xml|diff|patch|log)$/i;
/** A whole read of a longer code file answers with its outline. */
export const OUTLINE_CHARS = 16_000;

/** Only headers and move directives name files; a body row may itself contain a header. */
function mapPatchPaths(patch: string, map: (path: string) => string): string {
	return patch.replace(/^[ \t]*(?:\[([^\r\n]+)#([\da-fA-F]+)\]|MV[ \t]+(?:"([^"\r\n]+)"|([^\r\n]+?)))[ \t]*$/gm,
		(_row, source, tag, quoted, bare) => {
			const path = (source ?? quoted ?? bare).replace(/^@/, "");
			const mapped = map(path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path);
			return source ? `[${mapped}#${tag}]` : `MV "${mapped}"`;
		});
}

export function sessionPatch(ctx: ExtensionContext, patch: string): string {
	return mapPatchPaths(patch, (path) => sessionPath(ctx, path));
}

export function patchTargets(cwd: string, mode: "hashline" | "replace", input: Record<string, unknown>): string[] {
	if (mode === "replace") return [String(input.path ?? "")].filter(Boolean).map((path) => resolve(cwd, path.replace(/^@/, "")));
	const paths: string[] = [];
	mapPatchPaths(String(input.input ?? ""), (path) => {
		paths.push(resolve(cwd, path));
		return path;
	});
	return paths;
}
