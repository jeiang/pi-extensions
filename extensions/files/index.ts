import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TObject } from "typebox";
import { EditStore } from "@oh-my-pi/pi-natives";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { effectsOf } from "../base/effects.ts";
import { sessionPatch } from "../base/hashline.ts";
import { cwd, inCwd, mainCopy, remap, remapRead } from "../base/runtime.ts";
import { hasPlaceholder, revealFor } from "../guards/secrets.ts";
import { structuredGrep } from "./grep.ts";
import { hashlineTools } from "./hashline.ts";
import { readTextTool, structuredFind, structuredLs } from "./listing.ts";
import { trackedLike } from "./similar.ts";

const READ_ONLY = new Set(["read", "grep", "find", "ls", "read_text"]);

/** Gives a write whose text shows a secret as a placeholder the value back, when the file has it already. */
const keepSecrets = (tool: string, input: Record<string, unknown>, dir: string) => {
	const texts = ["content", "old_string", "new_string", "input"].filter((key) => typeof input[key] === "string" && hasPlaceholder(input[key]));
	if (READ_ONLY.has(tool) || texts.length === 0) return;
	const effect = effectsOf(tool, input, dir);
	const before = effect.kind === "write" ? effect.paths.map((path) => (existsSync(path) ? readFileSync(path, "utf8") : "")).join("\n") : "";
	for (const key of texts) input[key] = revealFor(String(input[key]), before);
};

export default function (pi: ExtensionAPI) {
	const override = <P extends TObject, D, S>(factory: (dir: string) => ToolDefinition<P, D, S>, options: { exposure?: "codemode" | "deferred" } = {}) => {
		const template = factory(cwd());
		pi.registerTool({
			...template,
			exposure: options.exposure ?? template.exposure,
			async execute(id, params, signal, onUpdate, ctx) {
				const input = { ...params } as Record<string, unknown>;
				if ("path" in input && typeof input.path === "string") Object.assign(input, { path: remapRead(template.name, input.path) });
				if ("paths" in input && Array.isArray(input.paths)) Object.assign(input, { paths: input.paths.map(remap) });
				if ("input" in input && typeof input.input === "string") Object.assign(input, { input: sessionPatch(ctx, input.input) });
				const dir = cwd();
				keepSecrets(template.name, input, dir);
				try {
					return await factory(dir).execute(id, input as never, signal, onUpdate, inCwd(ctx, dir));
				} catch (error) {
					if (!READ_ONLY.has(template.name) || !("path" in input) || typeof input.path !== "string" || !(error instanceof Error)) throw error;
					// A read of a path the tree lacks is most often a guess one directory off, or data only the main checkout has.
					const near = await trackedLike(dir, input.path);
					const twin = mainCopy(resolve(dir, input.path));
					if (near.length === 0 && !twin) throw error;
					const hints = [twin && `The main checkout has it at ${twin}; relative paths resolve in the worktree.`, near.length > 0 && `Nearest tracked paths: ${near.join(", ")}`];
					throw new Error([error.message, ...hints].filter(Boolean).join("\n"), { cause: error });
				}
			},
		});
	};

	const store = new EditStore();
	const hashline = hashlineTools(store);
	override(hashline.read);
	override(hashline.replace);
	override(hashline.write);
	override(structuredGrep);
	override(structuredFind, { exposure: "codemode" });
	override(structuredLs, { exposure: "codemode" });
	override(readTextTool, { exposure: "codemode" });
}
