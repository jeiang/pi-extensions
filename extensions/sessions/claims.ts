import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { alive, jsonFiles, liveDir, readJson, writeJson } from "./live.ts";

/** A session on a claim, and what it wants done under it. */
export interface Party {
	id: string;
	pid: number;
	at: number;
	name: string;
	change: string;
}

export interface Claim {
	name: string;
	holder: Party;
	/** The sessions whose changes the holder takes along. */
	others: Party[];
}

const HOLDER = "holder.json";
const TRIES = 50;
/** A claim is a directory: only one session can move its own into place, and moving it away ends the claim in one step. */
const dirOf = (name: string) => liveDir("claims", encodeURIComponent(name));
const spare = () => liveDir("claims", `.${randomUUID()}`);

/** Moves the claim away and returns the sessions on its list; undefined when another session was faster. */
function end(name: string): Party[] | undefined {
	const grave = spare();
	try {
		renameSync(dirOf(name), grave);
	} catch {
		return undefined;
	}
	const others = jsonFiles(grave).flatMap((file) => (file === HOLDER ? [] : (readJson<Party>(join(grave, file)) ?? [])));
	rmSync(grave, { recursive: true, force: true });
	return others;
}

export function claimOf(name: string): Claim | undefined {
	const dir = dirOf(name);
	const holder = readJson<Party>(join(dir, HOLDER));
	if (!holder || !alive(holder)) return undefined;
	return { name, holder, others: jsonFiles(dir).flatMap((file) => (file === HOLDER ? [] : (readJson<Party>(join(dir, file)) ?? []))) };
}

export function claims(): Claim[] {
	try {
		return readdirSync(liveDir("claims")).flatMap((name) => (name.startsWith(".") ? [] : (claimOf(decodeURIComponent(name)) ?? [])));
	} catch {
		return [];
	}
}

export const heldBy = (id: string): Claim[] => claims().filter(({ holder }) => holder.id === id);

/** Gives `me` the claim, or puts its change on the list of the session that holds it. */
export function take(name: string, me: Party): Claim {
	const dir = dirOf(name);
	for (let i = 0; i < TRIES; i++) {
		const draft = spare();
		mkdirSync(draft, { recursive: true, mode: 0o700 });
		writeJson(join(draft, HOLDER), me);
		try {
			renameSync(draft, dir);
			return { name, holder: me, others: [] };
		} catch {
			// It is held: a directory does not move over one that has files.
			rmSync(draft, { recursive: true, force: true });
		}
		const holder = readJson<Party>(join(dir, HOLDER));
		if (!holder) continue;
		if (!alive(holder)) {
			end(name);
			continue;
		}
		try {
			if (holder.id === me.id) writeJson(join(dir, HOLDER), { ...me, at: holder.at });
			else writeJson(join(dir, `${me.id}.json`), me);
		} catch {
			// The holder released it just now.
			continue;
		}
		const claim = claimOf(name);
		if (claim) return claim;
	}
	throw new Error(`Could not claim ${name}: ${dir} can be neither made nor read.`);
}

/** Ends the claim of session `id` and returns the sessions on its list. */
export function release(name: string, id: string): Party[] {
	if (claimOf(name)?.holder.id !== id) throw new Error(`This session does not hold ${name}.`);
	return end(name) ?? [];
}

/** Takes the change of session `id` off the list. */
export const withdraw = (name: string, id: string) => rmSync(join(dirOf(name), `${id}.json`), { force: true });
