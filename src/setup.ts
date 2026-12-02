// Which league and Sleeper user a caller's tools use. In order:
//   1. SLEEPER_LEAGUE_ID / SLEEPER_USER_ID vars (wrangler.jsonc or .dev.vars), for every caller;
//   2. the caller's own setup, saved by the `setup` tool (KV, keyed by GitHub user id when
//      AUTH_MODE is "github", else one shared setup for the deployment);
//   3. nothing: tools say to run `setup` with a Sleeper username.

import { authMode } from "./auth-config";
import { sleeper } from "./sleeper";

export interface SavedSetup {
	user_id: string;
	username: string;
	display_name?: string;
	league_id: string;
	league_name: string;
	season: string;
	saved_at: string;
}

export interface Caller {
	/** KV key suffix: "gh:<github id>" or "default". */
	key: string;
	/** Who, for messages: "GitHub user seano-vs" or "this deployment". */
	label: string;
}

const PREFIX = "setup:";

/** The caller for a request (pure; exported for tests). */
export function callerFor(env: Env, props: unknown): Caller {
	const p = props as { login?: string; id?: number } | undefined;
	if (authMode(env) === "github" && p && typeof p.id === "number") return { key: `gh:${p.id}`, label: `GitHub user ${p.login ?? p.id}` };
	return { key: "default", label: "this deployment (no login, so one shared setup)" };
}

export function envConfigured(env: Env): boolean {
	return /^\d+$/.test(String(env.SLEEPER_LEAGUE_ID ?? "").trim());
}

export async function readSetup(kv: KVNamespace, caller: Caller): Promise<SavedSetup | null> {
	return kv.get<SavedSetup>(`${PREFIX}${caller.key}`, "json").catch(() => null);
}

export async function writeSetup(kv: KVNamespace, caller: Caller, s: SavedSetup): Promise<void> {
	await kv.put(`${PREFIX}${caller.key}`, JSON.stringify(s));
}

export async function clearSetup(kv: KVNamespace, caller: Caller): Promise<void> {
	await kv.delete(`${PREFIX}${caller.key}`);
}

/** Every saved setup (the hourly job snapshots each league). */
export async function allSetups(kv: KVNamespace): Promise<SavedSetup[]> {
	const out: SavedSetup[] = [];
	let cursor: string | undefined;
	do {
		const page = await kv.list({ prefix: PREFIX, cursor });
		for (const k of page.keys) {
			const s = await kv.get<SavedSetup>(k.name, "json").catch(() => null);
			if (s?.league_id) out.push(s);
		}
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor);
	return out;
}

/** `env` with a league and user filled in (bindings and other vars come through unchanged). */
export function withLeague(env: Env, leagueId: string, userId: string): Env {
	return Object.assign(Object.create(env) as Env, { SLEEPER_LEAGUE_ID: leagueId, SLEEPER_USER_ID: userId });
}

/** The env a caller's tools run with, and where its league came from. */
export async function envFor(env: Env, caller: Caller): Promise<{ env: Env; source: "env" | "setup" | "none"; setup: SavedSetup | null }> {
	if (envConfigured(env)) return { env, source: "env", setup: null };
	const s = await readSetup(env.PLAYERS, caller);
	return s ? { env: withLeague(env, s.league_id, s.user_id), source: "setup", setup: s } : { env, source: "none", setup: null };
}

// ---------------------------------------------------------------- Sleeper lookups

export interface LeagueChoice {
	league_id: string;
	name: string;
	season: string;
	teams: number;
	format: string;
}

interface RawLeague {
	league_id?: string;
	name?: string;
	season?: string;
	total_rosters?: number;
	roster_positions?: string[];
	settings?: { type?: number };
	scoring_settings?: { rec?: number };
	status?: string;
}

/** A league as shown in the picker (pure; exported for tests). */
export function describeLeague(l: RawLeague): LeagueChoice {
	const sf = (l.roster_positions ?? []).includes("SUPER_FLEX") || (l.roster_positions ?? []).filter((p) => p === "QB").length > 1;
	const ppr = l.scoring_settings?.rec ?? 0;
	const type = l.settings?.type === 2 ? "dynasty" : l.settings?.type === 1 ? "keeper" : "redraft";
	return {
		league_id: String(l.league_id ?? ""),
		name: String(l.name ?? "Unnamed league"),
		season: String(l.season ?? ""),
		teams: Number(l.total_rosters ?? 0),
		format: [type, sf ? "superflex" : "1QB", ppr === 1 ? "PPR" : ppr === 0.5 ? "half PPR" : ppr ? `${ppr} PPR` : "standard"].join(", "),
	};
}

/**
 * Pick a league by id or name (pure; exported for tests): exact id, then exact name, then a
 * unique name substring, case-insensitive. Returns the matches when it isn't exactly one.
 */
export function pickLeague(leagues: LeagueChoice[], query: string): { pick?: LeagueChoice; matches: LeagueChoice[] } {
	const q = query.trim().toLowerCase();
	const byId = leagues.filter((l) => l.league_id === q);
	if (byId.length === 1) return { pick: byId[0], matches: byId };
	const exact = leagues.filter((l) => l.name.toLowerCase() === q);
	if (exact.length === 1) return { pick: exact[0], matches: exact };
	const part = leagues.filter((l) => l.name.toLowerCase().includes(q));
	return part.length === 1 ? { pick: part[0], matches: part } : { matches: part };
}

export async function sleeperUser(usernameOrId: string): Promise<{ user_id: string; username: string; display_name?: string } | null> {
	const u = (await sleeper.user(usernameOrId.trim()).catch(() => null)) as { user_id?: string; username?: string; display_name?: string } | null;
	return u?.user_id ? { user_id: u.user_id, username: u.username ?? usernameOrId, ...(u.display_name ? { display_name: u.display_name } : {}) } : null;
}

export async function userLeagues(userId: string, season: string): Promise<LeagueChoice[]> {
	const ls = ((await sleeper.userLeagues(userId, season).catch(() => [])) ?? []) as RawLeague[];
	return ls.map(describeLeague).filter((l) => l.league_id);
}
