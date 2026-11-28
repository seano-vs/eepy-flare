// League-wide player status changes from ESPN's public NFL injury feed (every team, timestamped,
// with return estimates). get_changes only diffs players on fantasy rosters; this catches a free
// agent going Questionable -> Out, or a starter landing on IR so his backup becomes a pickup.
// The hourly cron stores each fantasy-position player's latest entry in status_current and
// appends a row to status_changes whenever his status moves (including coming off the list).

import type { PlayerDb } from "./players";

const FEED = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/injuries";

/** ESPN abbreviation -> Sleeper's, where they differ. */
const TEAM: Record<string, string> = { WSH: "WAS" };
const POS: Record<string, string> = { PK: "K" };
const FANTASY = new Set(["QB", "RB", "WR", "TE", "K"]);

/** What ESPN's list shows once a player is off it. */
export const OFF_LIST = "Off injury list";

export interface StatusEntry {
	espn_id: string;
	sleeper_id: string | null;
	name: string;
	pos: string;
	team: string | null;
	/** ESPN status ("Out", "Questionable", "Injured Reserve", "Active", ...), with a designation when it matters: "Injured Reserve (designated to return)". */
	status: string;
	body: string | null;
	side: string | null;
	return_date: string | null;
	comment: string | null;
	/** When ESPN last updated the entry (ISO). */
	espn_date: string | null;
}

type Row = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v.trim() && v !== "Not Specified" ? v.trim() : null);

/** Parse ESPN's injury feed, fantasy positions only (pure; exported for tests). */
export function parseInjuryFeed(data: unknown, players?: Pick<PlayerDb, "fromEspn">): StatusEntry[] {
	const teams = (data as { injuries?: unknown })?.injuries;
	if (!Array.isArray(teams)) return [];
	const out: StatusEntry[] = [];
	const seen = new Set<string>();
	for (const t of teams as Row[]) {
		for (const i of (Array.isArray(t.injuries) ? t.injuries : []) as Row[]) {
			const a = (i.athlete ?? {}) as Row;
			const rawPos = String(((a.position ?? {}) as Row).abbreviation ?? "").toUpperCase();
			const pos = POS[rawPos] ?? rawPos;
			if (!FANTASY.has(pos)) continue;
			const id = String((a.links as Row[] | undefined)?.map((l) => String(l.href ?? "").match(/\/id\/(\d+)/)?.[1]).find(Boolean) ?? i.id ?? "");
			const name = str(a.displayName);
			const status = str(i.status);
			if (!id || !name || !status || seen.has(id)) continue;
			seen.add(id);
			const rawTeam = String(((a.team ?? {}) as Row).abbreviation ?? "").toUpperCase();
			const team = rawTeam ? (TEAM[rawTeam] ?? rawTeam) : null;
			const d = (i.details ?? {}) as Row;
			const tag = str(((d.fantasyStatus ?? {}) as Row).abbreviation);
			const desig = tag === "IR-R" ? " (designated to return)" : tag === "PUP" ? " (PUP)" : "";
			const side = str(d.side);
			out.push({
				espn_id: id,
				sleeper_id: players?.fromEspn(id, name, team, pos) ?? null,
				name,
				pos,
				team,
				status: `${status}${status === "Injured Reserve" ? desig : ""}`,
				body: str(d.type) ?? str(d.location),
				side: side && side !== "Not Specified" ? side : null,
				return_date: str(d.returnDate),
				comment: str(i.shortComment),
				espn_date: str(i.date),
			});
		}
	}
	return out;
}

export interface StatusChange extends Omit<StatusEntry, "status"> {
	from: string | null;
	to: string;
	/** When it changed: ESPN's update time when that falls after our previous check, else when we saw it. */
	at: string;
}

/**
 * Compare the feed against the stored statuses (pure; exported for tests). A first run (empty
 * `prev`) records a baseline and reports nothing. Players missing from the feed are reported as
 * coming off the list, unless the feed looks truncated (under half the stored entries).
 */
export function diffStatuses(prev: Map<string, StatusEntry & { seen_at?: string | null }>, next: StatusEntry[], now: string, lastCheck: string | null): StatusChange[] {
	if (!prev.size) return [];
	const out: StatusChange[] = [];
	const when = (e: StatusEntry) => (e.espn_date && lastCheck && e.espn_date > lastCheck && e.espn_date <= now ? new Date(e.espn_date).toISOString() : now);
	for (const e of next) {
		const p = prev.get(e.espn_id);
		const from = p ? p.status : OFF_LIST;
		if (from === e.status) continue;
		// A player appearing as Active was never reported injured to us: nothing changed.
		if (!p && e.status === "Active") continue;
		const { status: _s, ...rest } = e;
		out.push({ ...rest, from, to: e.status, at: when(e) });
	}
	const live = new Set(next.map((e) => e.espn_id));
	// "Active" entries (back from injury) leaving the list is routine cleanup, not news.
	const prevListed = [...prev.values()].filter((p) => p.status !== OFF_LIST && p.status !== "Active");
	if (next.length >= 0.5 * prevListed.length) {
		for (const p of prevListed) {
			if (live.has(p.espn_id)) continue;
			const { status: _s, seen_at: _a, ...rest } = p;
			out.push({ ...rest, comment: null, from: p.status, to: OFF_LIST, at: now });
		}
	}
	return out;
}

const DDL = [
	"CREATE TABLE IF NOT EXISTS status_current (espn_id TEXT PRIMARY KEY, sleeper_id TEXT, name TEXT, pos TEXT, team TEXT, status TEXT, body TEXT, side TEXT, return_date TEXT, comment TEXT, espn_date TEXT, seen_at TEXT)",
	"CREATE TABLE IF NOT EXISTS status_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, espn_id TEXT, sleeper_id TEXT, name TEXT, pos TEXT, team TEXT, from_status TEXT, to_status TEXT, body TEXT, side TEXT, return_date TEXT, comment TEXT, espn_date TEXT)",
	"CREATE INDEX IF NOT EXISTS status_changes_at ON status_changes (at)",
];
const KEEP_DAYS = 60;

/** Fetch the feed, record changes, refresh the current table. Throws on a failed or empty fetch (nothing is changed then). */
export async function syncStatuses(db: D1Database, players: Pick<PlayerDb, "fromEspn">, fetcher: typeof fetch = fetch): Promise<{ entries: number; changes: number; baseline: boolean }> {
	const res = await fetcher(FEED, { headers: { accept: "application/json" } });
	if (!res.ok) throw new Error(`ESPN injuries HTTP ${res.status}`);
	const next = parseInjuryFeed(await res.json(), players);
	if (!next.length) throw new Error("ESPN injuries feed had no fantasy-position entries");
	await db.batch(DDL.map((s) => db.prepare(s)));
	const prevRows = (await db.prepare("SELECT * FROM status_current").all<Row>()).results ?? [];
	const prev = new Map(prevRows.map((r) => [String(r.espn_id), r as unknown as StatusEntry & { seen_at: string | null }]));
	const lastCheck = (await db.prepare("SELECT value FROM nfl_meta WHERE key = 'status_feed_checked'").first<string>("value").catch(() => null)) ?? null;
	const now = new Date().toISOString();
	const changes = diffStatuses(prev, next, now, lastCheck);
	const stmts: D1PreparedStatement[] = [];
	for (const c of changes) {
		stmts.push(
			db
				.prepare("INSERT INTO status_changes (at, espn_id, sleeper_id, name, pos, team, from_status, to_status, body, side, return_date, comment, espn_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.bind(c.at, c.espn_id, c.sleeper_id, c.name, c.pos, c.team, c.from, c.to, c.body, c.side, c.return_date, c.comment, c.espn_date),
		);
		if (c.to === OFF_LIST) stmts.push(db.prepare("UPDATE status_current SET status = ?, seen_at = ? WHERE espn_id = ?").bind(OFF_LIST, now, c.espn_id));
	}
	// Only rows that moved (status, ESPN update time, team or mapping) are rewritten.
	for (const e of next) {
		const p = prev.get(e.espn_id);
		if (p && p.status === e.status && p.espn_date === e.espn_date && p.team === e.team && p.sleeper_id === e.sleeper_id) continue;
		stmts.push(
			db
				.prepare("INSERT OR REPLACE INTO status_current (espn_id, sleeper_id, name, pos, team, status, body, side, return_date, comment, espn_date, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.bind(e.espn_id, e.sleeper_id, e.name, e.pos, e.team, e.status, e.body, e.side, e.return_date, e.comment, e.espn_date, now),
		);
	}
	stmts.push(db.prepare("DELETE FROM status_changes WHERE at < ?").bind(new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString()));
	stmts.push(db.prepare("INSERT OR REPLACE INTO nfl_meta (key, value) VALUES ('status_feed_checked', ?)").bind(now));
	for (let i = 0; i < stmts.length; i += 200) await db.batch(stmts.slice(i, i + 200));
	return { entries: next.length, changes: changes.length, baseline: !prev.size };
}

/** Statuses that take a player out of the lineup (his backup's opportunity). */
export const SIDELINED = /^(Out|Doubtful|Injured Reserve|Suspension|Physically Unable|Non[- ]Football)/i;

export async function readChanges(db: D1Database, sinceIso: string): Promise<Row[]> {
	try {
		return (await db.prepare("SELECT * FROM status_changes WHERE at >= ? ORDER BY at DESC, id DESC").bind(sinceIso).all<Row>()).results ?? [];
	} catch (e) {
		if (/no such table/i.test(String(e))) return [];
		throw e;
	}
}

export async function feedCheckedAt(db: D1Database): Promise<string | null> {
	return db.prepare("SELECT value FROM nfl_meta WHERE key = 'status_feed_checked'").first<string>("value").catch(() => null);
}

/** Current ESPN status per Sleeper id (for the backups shown next to a change). */
export async function currentStatuses(db: D1Database, sleeperIds: string[]): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	if (!sleeperIds.length) return out;
	try {
		for (let i = 0; i < sleeperIds.length; i += 90) {
			const part = sleeperIds.slice(i, i + 90);
			const rows = await db.prepare(`SELECT sleeper_id, status FROM status_current WHERE sleeper_id IN (${part.map(() => "?").join(",")})`).bind(...part).all<Row>();
			for (const r of rows.results ?? []) if (r.status !== OFF_LIST) out.set(String(r.sleeper_id), String(r.status));
		}
	} catch {
		// table not created yet
	}
	return out;
}
