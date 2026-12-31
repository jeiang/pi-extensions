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
const LEVEL_ENTRY = "subagent-level";
/** How strong a model a child runs on, weakest first; an agent file's `model` is its normal one. */
export const LEVELS = ["light", "normal", "strong"] as const;
export type Level = (typeof LEVELS)[number];
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// pi loads each extension separately, so a module-level map would not be shared between them.
const KEY = Symbol.for("pi-extensions.workspace.agentOverrides");
const LEVEL_KEY = Symbol.for("pi-extensions.workspace.agentLevels");
const store = globalThis as typeof globalThis & { [KEY]?: Map<string, Overrides>; [LEVEL_KEY]?: Map<string, Level> };
const sessions = (store[KEY] ??= new Map<string, Overrides>());
const levels = (store[LEVEL_KEY] ??= new Map<string, Level>());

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

/** The strongest level the user allows in this session, which is also what a call without one gets. */
export const allowedLevel = (ctx: ExtensionContext): Level => levels.get(ctx.sessionManager.getSessionId()) ?? "normal";

export function setLevel(pi: ExtensionAPI, ctx: ExtensionContext, level: Level) {
	levels.set(ctx.sessionManager.getSessionId(), level);
	pi.appendEntry(LEVEL_ENTRY, { level });
}

/** The model this session runs `agent`'s children on, when it differs from the agent file's: the one the user picked for it, else that of `level`, which is never above what the user allows. */
export function agentModel(ctx: ExtensionContext, agent: { name: string; light?: string; strong?: string }, level?: Level): string | undefined {
	const picked = of(ctx)[agent.name]?.model;
	if (picked) return picked;
	const allowed = allowedLevel(ctx);
	const at = level && LEVELS.indexOf(level) < LEVELS.indexOf(allowed) ? level : allowed;
	return at === "normal" ? undefined : agent[at];
}

/** Whether the user turned `agent` off for this session. */
export const agentOff = (ctx: ExtensionContext, agent: string): boolean => of(ctx)[agent]?.off === true;

/** Takes the branch's last saved overrides and level; pi restores session state per branch. */
export function restoreOverrides(ctx: ExtensionContext) {
	const branch = ctx.sessionManager.getBranch();
	const saved = <T>(type: string) => (branch.findLast((entry) => entry.type === "custom" && entry.customType === type) as { data?: T } | undefined)?.data;
	const id = ctx.sessionManager.getSessionId();
	sessions.set(id, saved<Overrides>(ENTRY) ?? {});
	levels.set(id, saved<{ level: Level }>(LEVEL_ENTRY)?.level ?? "normal");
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

/** Returns every agent to its file and the session to the normal level. */
export function resetOverrides(pi: ExtensionAPI, ctx: ExtensionContext) {
	save(pi, ctx, {});
	setLevel(pi, ctx, "normal");
}
