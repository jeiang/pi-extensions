import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS = "fast";
const SUFFIX = "-fast";
/** Claude models that take `speed: "fast"` on Anthropic's own API: https://platform.claude.com/docs/en/build-with-claude/fast-mode#feature-availability */
const CLAUDE = new Set(["claude-fable-5-2", "claude-opus-5-5"]);

/** The same model at the other speed, where the provider lists the fast one as `<model>-fast`. */
function twin(ctx: ExtensionContext, { provider, id }: Model<Api>): Model<Api> | undefined {
	return ctx.modelRegistry.find(provider, id.endsWith(SUFFIX) ? id.slice(0, -SUFFIX.length) : id + SUFFIX);
}

/** `/fast`: the same model with faster output, at a higher price. */
export default function (pi: ExtensionAPI) {
	/** Whether Claude requests ask for fast speed, and whether the last one did. */
	let on = false;
	let sent = false;

	const setClaude = (ctx: ExtensionContext, value: boolean) => {
		on = value;
		ctx.ui.setStatus(STATUS, on ? "fast" : undefined);
	};

	pi.on("model_select", (_event, ctx) => setClaude(ctx, false));

	pi.on("before_provider_request", (event) => {
		sent = on;
		if (on) return { ...(event.payload as object), speed: "fast" };
	});

	pi.on("message_end", (event, ctx) => {
		const { message } = event;
		if (message.role !== "assistant" || !sent) return;
		const error = message.stopReason === "error" ? (message.errorMessage ?? "") : "";
		if (/^(429|529)\b/.test(error)) {
			// Fast speed has its own limits; pi's retry of this request then goes out at standard speed.
			setClaude(ctx, false);
			ctx.ui.notify(`Fast mode turned off: ${/"message":"([^"]+)"/.exec(error)?.[1] ?? error}`, "warning");
			return;
		}
		// Anthropic bills fast replies at twice the rate pi's catalog has; a fallback model's reply ran at standard speed.
		if (message.responseModel) return;
		const cost = { ...message.usage.cost };
		for (const part of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) cost[part] *= 2;
		return { message: { ...message, usage: { ...message.usage, cost } } };
	});

	pi.registerCommand("fast", {
		description: "Toggle fast mode: the same model with faster output, at a higher price",
		handler: async (_args, ctx) => {
			const { model } = ctx;
			const other = model && twin(ctx, model);
			if (other) {
				// pi applies the thinking level configured for the new model; only the speed should change.
				const level = pi.getThinkingLevel();
				await pi.setModel(other);
				pi.setThinkingLevel(level);
				ctx.ui.notify(`Fast mode ${other.id.endsWith(SUFFIX) ? "on" : "off"}: ${other.id}`, "info");
			} else if (model?.provider === "anthropic" && CLAUDE.has(model.id)) {
				setClaude(ctx, !on);
				ctx.ui.notify(on ? "Fast mode on: twice the price, which a Claude plan pays from usage credits." : "Fast mode off.", "info");
			} else ctx.ui.notify(`Fast mode is unsupported on ${model ? `${model.provider}/${model.id}` : "no model"}.`, "warning");
		},
	});
}
