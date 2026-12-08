import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** What a session changed about one agent. */
export interface AgentOverride {
	/** `provider/model[:level]` its children run on, in place of the agent file's model. */
	model?: string;
	/** The session may not run it. */
	off?: boolean;
}

type Overrides = Record<string, AgentOverride>;

const ENTRY = "subagent-overrides";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// pi loads each extension separately, so a module-level map would not be shared between them.
const KEY = Symbol.for("pi-extensions.workspace.agentOverrides");
const store = globalThis as typeof globalThis & { [KEY]?: Map<string, Overrides> };
const sessions = (store[KEY] ??= new Map<string, Overrides>());

const of = (ctx: ExtensionContext): Overrides => sessions.get(ctx.sessionManager.getSessionId()) ?? {};

/** `provider/model[:level]` in its parts, or undefined when it names no provider. */
export function parseModelSpec(spec: string): { provider: string; id: string; level?: string } | undefined {
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) return undefined;
	const colon = spec.lastIndexOf(":");
	const level = colon > slash ? spec.slice(colon + 1) : "";
	const leveled = THINKING_LEVELS.includes(level);
	return { provider: spec.slice(0, slash), id: spec.slice(slash + 1, leveled ? colon : undefined), ...(leveled ? { level } : {}) };
}

/** The model this session runs `agent`'s children on, when it differs from the agent file's. */
export const agentModel = (ctx: ExtensionContext, agent: string): string | undefined => of(ctx)[agent]?.model;

/** Whether the user turned `agent` off for this session. */
export const agentOff = (ctx: ExtensionContext, agent: string): boolean => of(ctx)[agent]?.off === true;

/** Takes the branch's last saved overrides; pi restores session state per branch. */
export function restoreOverrides(ctx: ExtensionContext) {
	const saved = ctx.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === ENTRY)
		.at(-1);
	sessions.set(ctx.sessionManager.getSessionId(), saved?.type === "custom" ? ((saved.data as Overrides | undefined) ?? {}) : {});
}

function save(pi: ExtensionAPI, ctx: ExtensionContext, next: Overrides) {
	sessions.set(ctx.sessionManager.getSessionId(), next);
	pi.appendEntry<Overrides>(ENTRY, next);
}

/** Changes what the session overrides for `agents` and saves it; `model: undefined` returns to the agent file's model. */
export function setAgent(pi: ExtensionAPI, ctx: ExtensionContext, agents: string | string[], patch: AgentOverride) {
	const next = { ...of(ctx) };
	for (const agent of [agents].flat()) {
		const { model, off } = { ...next[agent], ...patch };
		if (model || off) next[agent] = { ...(model ? { model } : {}), ...(off ? { off: true } : {}) };
		else delete next[agent];
	}
	save(pi, ctx, next);
}

/** Returns every agent to its file. */
export const resetOverrides = (pi: ExtensionAPI, ctx: ExtensionContext) => save(pi, ctx, {});
