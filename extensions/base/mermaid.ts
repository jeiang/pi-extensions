import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { Marked } from "@earendil-works/pi-tui";
import { render, toAnsi } from "lovely-mermaid";

/** The chart with its ranks running the other way: a long chain is narrow from top to bottom, a broad tree from left to right. */
const turned = (source: string) =>
	source.replace(/^([ \t]*(?:flowchart|graph|direction)[ \t]+)(LR|RL|TB|TD|BT)\b/gm, (_, head: string, to: string) => head + (to.includes("L") ? "TB" : "LR"));

/** A row as inline code, which keeps its spacing. The fence is longer than any run of backticks in the row. */
function codeSpan(row: string): string {
	const fence = "`".repeat(1 + Math.max(0, ...(row.match(/`+/g) ?? []).map((run) => run.length)));
	return fence + (row || "\u00a0") + fence;
}

/** A Markdown transform that draws Mermaid blocks as pi does in replies; pi does not export its own. */
export function drawMermaid(theme: Theme): (markdown: string, width: number) => string {
	const sgr = (color: ThemeColor) => theme.getFgAnsi(color).slice(2, -1);
	const draw = (block: string, source: string, width: number) => {
		const asText = (why: string) => `${block}\n${codeSpan(theme.fg("warning", `Mermaid diagram not drawn: ${why}`))}\n`;
		let art = render(source);
		if (art && art.width > width) {
			const other = render(turned(source));
			if (other && other.width < art.width) art = other;
		}
		if (!art) return asText("unsupported type or syntax");
		if (art.warnings[0]) return asText(art.warnings[0]);
		if (art.width > width) return asText(`needs ${art.width} columns, ${width} available`);
		const colors = { border: sgr("borderMuted"), text: sgr("text"), edge: sgr("accent"), edgeLabel: sgr("text"), title: `1;${sgr("accent")}` };
		// Two trailing spaces keep each row on a line of its own.
		return `${toAnsi(art, colors).map(codeSpan).join("  \n")}\n`;
	};
	return (markdown, width) =>
		new Marked()
			.lexer(markdown)
			.map((token) => (token.type === "code" && /^mermaid(\s|$)/i.test(token.lang ?? "") ? draw(token.raw, token.text, width) : token.raw))
			.join("");
}
