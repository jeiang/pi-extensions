import { type ExtensionAPI, keyHint } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { hideSecrets } from "../guards/secrets.ts";

export function sendWake(pi: ExtensionAPI, customType: string, content: string, details: { error?: boolean; usage?: unknown }) {
	pi.sendMessage({ customType, content: hideSecrets(content), display: true, details }, { triggerTurn: true, deliverAs: "steer" });
}

/** Body lines a collapsed wake-up shows. */
const PREVIEW_LINES = 10;

/**
 * Shows a background job's wake-up message as plain text with its first line as the title, instead of the
 * tinted box pi gives custom messages and compactions. `show` reshapes the body for display only.
 */
export function registerWakeRenderer(pi: ExtensionAPI, customType: string, show: (body: string) => string = (body) => body) {
	pi.registerMessageRenderer<{ error?: boolean }>(customType, (message, { expanded, outputPad }, theme) => {
		const text = typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		const [title = "", ...rest] = text.split("\n");
		const body = rest.length > 0 ? show(rest.join("\n")).split("\n") : [];
		const shown = expanded ? body : body.slice(0, PREVIEW_LINES);
		const hidden = body.length - shown.length;
		const more = hidden > 0 ? [`${theme.fg("muted", `... (${hidden} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`] : [];
		return new Text([theme.fg(message.details?.error ? "error" : "accent", title), ...shown, ...more].join("\n"), outputPad, 0);
	});
}
