declare module "agent-ste/src/host/lint.mjs" {
	export interface Violation {
		ruleId: string;
		message: string;
		line: number;
		column: number;
		severity: "hard" | "soft";
	}
	export type Engine = { readonly rules: Record<string, string> };
	export function ruleNames(): string[];
	export function newEngine(config: { rules: Record<string, string> }): Engine;
	export function lint(engine: Engine, text: string): Violation[];
	/** The prose of a file by its extension: the whole of a Markdown or text file, the comments of a source file. */
	export function fileSubject(path: string, content: string): { text: string; label: string } | undefined;
}
declare module "agent-ste/src/host/config.mjs" {
	/** Reads `~/.config/ste/config.json` and the nearest `.ste.json`; throws on a file it cannot read. */
	export function loadConfig(from: string, names: string[]): { rules: Record<string, string> };
}
