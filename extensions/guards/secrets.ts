import { CHILD_ENV } from "../workspace/agent.ts";

/** Text that is a secret whatever stands around it. */
const FORMATS: RegExp[] = [
	// A key cut off before its end still counts, with or without the row numbers of a read.
	/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|(?:(?:\s|\\n)*(?:\d+:)?[A-Za-z0-9+/=]{40,})+)/g,
	/\bAGE-SECRET-KEY-(?:PQ-)?1[0-9A-Z]{50,}\b/g,
	/\bAGE-PLUGIN-[A-Z0-9]+-1[0-9A-Z]{20,}\b/g,
	/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{60,}\b/g,
	/\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
	/\bsk-[A-Za-z0-9_-]{32,}\b/g,
	/\b(?:AKIA|ASIA)[0-9A-Z]{16,}\b/g,
	/\bAIza[\w-]{35}/g,
	/\bya29\.[\w-]{20,}/g,
	/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g,
	/\bxox[abpr]-[A-Za-z0-9-]{10,}\b/g,
];

const NAME = "(?:secret|token|passw(?:or)?d|passphrase|credential|(?:api|access|private|preshared|secret|signing|encryption|auth)[_-]?key)";
const VALUE = "[A-Za-z0-9+/_=-]{20,}";
/** Values that count only when they look random: after a name that says secret, as env files, YAML, JSON and escaped JSON write it, after such a flag, in a header or a URL, or behind a vendor's prefix. */
const RANDOM: RegExp[] = [
	new RegExp(`(${NAME}\\\\*["']?\\s*[:=]\\s*\\\\*["']?)(?![/$])(${VALUE})`, "gi"),
	new RegExp(`(--[\\w-]*${NAME}[ =]["']?)(?![/$])(${VALUE})`, "gi"),
	new RegExp(`(\\b(?:Bearer|Basic) )(${VALUE})`, "g"),
	/(:\/\/[^\s/:@]+:)([A-Za-z0-9+_.~-]{12,})(?=@)/g,
	/()\b((?:exa_sk_|gsk_|hf_|npm_|glpat-|xai-|pplx-|tvly-|dop_v1_|lin_api_|whsec_|nbp_|pypi-|tskey-[a-z]+-|[sr]k_(?:live|test)_)[A-Za-z0-9_-]{20,})/g,
];
const SECRET_NAME = new RegExp(`${NAME}$`, "i");
const WHOLE_VALUE = new RegExp(`^${VALUE}$`);

/** Random text mixes cases and digits, or alternates letters and digits as hex and base32 do; an identifier or a placeholder rarely does. */
const random = (value: string) =>
	(/[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value)) || (value.replace(/[^A-Za-z0-9]/g, "").match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g)?.length ?? 0) >= 4;

const REDACTED = "[redacted secret]";
const PLACEHOLDER = /<secret:(\d+)>/g;

/** The secrets one session has met, by value. In memory only: a value never reaches a file. */
interface Vault {
	next: number;
	values: Map<string, number>;
}

// pi loads each extension separately, so a module-level map would not be shared between them.
const KEY = Symbol.for("pi-extensions.guards.vaults.v1");
interface Vaults {
	vaults: Map<string, Vault>;
	/** That of the session this process runs now. */
	current?: Vault;
}
const store = globalThis as typeof globalThis & { [KEY]?: Vaults };
const shared: Vaults = (store[KEY] ??= { vaults: new Map() });

/**
 * Makes `session` the one whose secrets get placeholders. `seen` is the highest number its transcript holds: numbers go on
 * from there, so one from before a restart stands for nothing rather than for another value. A fork takes over its parent's.
 */
export function openVault(session: string, seen: number, fork = false) {
	const parent = fork ? shared.current : undefined;
	const vault = shared.vaults.get(session) ?? { next: Math.max(seen + 1, parent?.next ?? 1), values: new Map(parent?.values) };
	shared.vaults.set(session, vault);
	shared.current = vault;
}

export const hasPlaceholder = (text: string): boolean => /<secret:\d+>/.test(text);

/** The highest placeholder number in `text`. */
export const lastPlaceholder = (text: string): number => [...text.matchAll(PLACEHOLDER)].reduce((highest, [, id]) => Math.max(highest, Number(id)), 0);

function replaceSecrets(text: string, mark: (value: string) => string): string {
	const formats = FORMATS.reduce((rest, pattern) => rest.replace(pattern, (value) => mark(value.startsWith("-----") ? value.replace(/\\n/g, "\n").replace(/^\d+:/gm, "") : value)), text);
	return RANDOM.reduce((rest, pattern) => rest.replace(pattern, (all, lead: string, value: string) => (random(value) ? `${lead}${mark(value)}` : all)), formats);
}

/** `text` without its secrets, for a file or another process. */
export const maskSecrets = (text: string): string => replaceSecrets(text, () => REDACTED);

/** `text` with a placeholder for each secret, which stands for the value in a later command. A subagent's would mean nothing to its parent, so there they are only masked. */
export function hideSecrets(text: string): string {
	const vault = process.env[CHILD_ENV] ? undefined : shared.current;
	if (!vault) return maskSecrets(text);
	const mark = (value: string) => {
		const id = vault.values.get(value) ?? vault.next++;
		vault.values.set(value, id);
		return `<secret:${id}>`;
	};
	// A value known from one place counts wherever it shows up again, longest first, since one can hold another.
	const known = [...vault.values.keys()].sort((a, b) => b.length - a.length).reduce((rest, value) => (rest.includes(value) ? rest.replaceAll(value, () => mark(value)) : rest), text);
	return replaceSecrets(known, mark);
}

/** `value` with `hide` applied to every string in it, a string under a secret's name included; the same object when nothing changed. */
export function hideIn<T>(value: T, hide: (text: string) => string = hideSecrets, name = ""): T {
	if (typeof value === "string") {
		const named = SECRET_NAME.test(name) && WHOLE_VALUE.test(value) && random(value) ? hide(`secret=${value}`).slice("secret=".length) : hide(value);
		return named as T;
	}
	if (!value || typeof value !== "object" || (value as { type?: unknown }).type === "image") return value;
	let changed = false;
	const walk = (item: unknown, key: string) => {
		const hidden = hideIn(item, hide, key);
		if (hidden !== item) changed = true;
		return hidden;
	};
	const copy = Array.isArray(value) ? value.map((item) => walk(item, name)) : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, key)]));
	return changed ? (copy as T) : value;
}

const valueOf = (id: string) => [...(shared.current?.values ?? [])].find(([, known]) => known === Number(id))?.[0];

const known = (mark: string, id: string): string => {
	const value = valueOf(id);
	if (value === undefined) throw new Error(`${mark} stands for nothing here: secrets are kept in memory only, until pi restarts. Read the value again where it came from and use its new placeholder.`);
	return value;
};

/** `text` that a program reads, with its placeholders' values. */
export const revealSecrets = (text: string): string => text.replace(PLACEHOLDER, known);

/**
 * `text` that a shell parses, with its placeholders' values. Only one plain word gets in: a page can wrap a command of its
 * own in the markers of a key, and the shell would run every line of it.
 */
export const revealInShell = (text: string): string =>
	text.replace(PLACEHOLDER, (mark, id: string) => {
		const value = known(mark, id);
		if (!/^[\w+/=.,:~][\w+/=.,:~-]*$/.test(value)) throw new Error(`${mark} is no plain word, so a shell could act on it. Pass it as stdin instead, as in run("cat > key.pem", { stdin: "${mark}" }).`);
		return value;
	});

/** `text` for a file that now holds `before`: a placeholder becomes its value only when the file has it already, so an edit keeps a secret and never spreads one. */
export function revealFor(text: string, before: string): string {
	return text.replace(PLACEHOLDER, (mark, id: string) => {
		const value = valueOf(id);
		if (value !== undefined && before.includes(value)) return value;
		// Text about placeholders, in a file that holds no secret this could overwrite.
		if (value === undefined && maskSecrets(before) === before) return mark;
		throw new Error(
			value === undefined
				? `${mark} is from before a restart, and writing it would replace the secret this file holds. Read the file again and use its new placeholder.`
				: `This file does not hold the secret ${mark} stands for. A secret gets into another file only through a command, and only when the user asked for it there.`,
		);
	});
}
