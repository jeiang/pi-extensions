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

const othersIn = (dir: string) => jsonFiles(dir).flatMap((file) => (file === HOLDER ? [] : (readJson<Party>(join(dir, file)) ?? [])));

/**
 * Clears away the claim of a session that died. What is left of it keeps its place for good: another session that
 * read the same holder a moment ago would otherwise move away the claim that followed.
 */
function bury(name: string, dead: Party) {
	const grave = liveDir("claims", `.${encodeURIComponent(name)}.${dead.id}.${dead.at}`);
	try {
		renameSync(dirOf(name), grave);
	} catch {
		// Another session was faster.
		return;
	}
	for (const other of othersIn(grave)) rmSync(join(grave, `${other.id}.json`), { force: true });
}

export function claimOf(name: string): Claim | undefined {
	const dir = dirOf(name);
	const holder = readJson<Party>(join(dir, HOLDER));
	return holder && alive(holder) ? { name, holder, others: othersIn(dir) } : undefined;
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
			bury(name, holder);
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
	const old = spare();
	renameSync(dirOf(name), old);
	const others = othersIn(old);
	rmSync(old, { recursive: true, force: true });
	return others;
}

/** Takes the change of session `id` off the list. */
export const withdraw = (name: string, id: string) => rmSync(join(dirOf(name), `${id}.json`), { force: true });
