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

/** Checks in a row a player must be missing from the feed before he's reported off the list. */
export const OFF_LIST_AFTER = 2;

export type StoredEntry = StatusEntry & { seen_at?: string | null; /** Consecutive checks missing from the feed. */ missing?: number | null };

/**
 * Listed players missing from this feed (pure; exported for tests). Empty when the feed looks
 * truncated (under half the stored injured entries), so a bad fetch can't clear everyone.
 * "Active" entries leaving the list is routine cleanup and isn't tracked.
 */
export function missingFromFeed(prev: Map<string, StoredEntry>, next: StatusEntry[]): StoredEntry[] {
	const live = new Set(next.map((e) => e.espn_id));
	const listed = [...prev.values()].filter((p) => p.status !== OFF_LIST && p.status !== "Active");
	if (next.length < 0.5 * listed.length) return [];
	return listed.filter((p) => !live.has(p.espn_id));
}

/**
 * Compare the feed against the stored statuses (pure; exported for tests). A first run (empty
 * `prev`) records a baseline and reports nothing. A player is reported off the list only after
 * OFF_LIST_AFTER checks in a row without him: ESPN drops entries briefly (Terrance Ferguson, LAR,
 * season-ending IR, vanished for one check on Nov 28 2026).
 */
export function diffStatuses(prev: Map<string, StoredEntry>, next: StatusEntry[], now: string, lastCheck: string | null): StatusChange[] {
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
	for (const p of missingFromFeed(prev, next)) {
		if ((p.missing ?? 0) + 1 < OFF_LIST_AFTER) continue;
		const { status: _s, seen_at: _a, missing: _m, ...rest } = p;
		out.push({ ...rest, comment: null, from: p.status, to: OFF_LIST, at: now });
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
	const cols = ((await db.prepare("SELECT name FROM pragma_table_info('status_current')").all<{ name: string }>()).results ?? []).map((r) => r.name);
	if (!cols.includes("missing")) await db.prepare("ALTER TABLE status_current ADD COLUMN missing INTEGER DEFAULT 0").run();
	const prevRows = (await db.prepare("SELECT * FROM status_current").all<Row>()).results ?? [];
	const prev = new Map(prevRows.map((r) => [String(r.espn_id), r as unknown as StoredEntry]));
	const lastCheck = (await db.prepare("SELECT value FROM nfl_meta WHERE key = 'status_feed_checked'").first<string>("value").catch(() => null)) ?? null;
	const now = new Date().toISOString();
	const changes = diffStatuses(prev, next, now, lastCheck);
	// Back on the list with the status he had before an "off list" in the last 3 days: say it was a blip.
	const returning = changes.filter((c) => c.from === OFF_LIST);
	if (returning.length) {
		const since = new Date(Date.now() - 3 * 86_400_000).toISOString();
		const recent = (await db.prepare(`SELECT espn_id, from_status FROM status_changes WHERE to_status = ? AND at >= ? AND espn_id IN (${returning.map(() => "?").join(",")}) ORDER BY at DESC`).bind(OFF_LIST, since, ...returning.map((c) => c.espn_id)).all<Row>()).results ?? [];
		for (const c of returning) {
			const r = recent.find((x) => x.espn_id === c.espn_id);
			if (r && r.from_status === c.to) c.comment = `Back on ESPN's list as ${c.to}: the earlier "${OFF_LIST}" was a feed blip, not a change.${c.comment ? ` ${c.comment}` : ""}`;
		}
	}
	const stmts: D1PreparedStatement[] = [];
	// Missing this check but not yet reported: count it. Present again: reset.
	const reported = new Set(changes.filter((c) => c.to === OFF_LIST).map((c) => c.espn_id));
	for (const p of missingFromFeed(prev, next)) if (!reported.has(p.espn_id)) stmts.push(db.prepare("UPDATE status_current SET missing = COALESCE(missing, 0) + 1 WHERE espn_id = ?").bind(p.espn_id));
	for (const c of changes) {
		stmts.push(
			db
				.prepare("INSERT INTO status_changes (at, espn_id, sleeper_id, name, pos, team, from_status, to_status, body, side, return_date, comment, espn_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.bind(c.at, c.espn_id, c.sleeper_id, c.name, c.pos, c.team, c.from, c.to, c.body, c.side, c.return_date, c.comment, c.espn_date),
		);
		if (c.to === OFF_LIST) stmts.push(db.prepare("UPDATE status_current SET status = ?, seen_at = ?, missing = 0 WHERE espn_id = ?").bind(OFF_LIST, now, c.espn_id));
	}
	// Only rows that moved (status, ESPN update time, team or mapping) are rewritten.
	for (const e of next) {
		const p = prev.get(e.espn_id);
		if (p && p.status === e.status && p.espn_date === e.espn_date && p.team === e.team && p.sleeper_id === e.sleeper_id && !p.missing) continue;
		stmts.push(
			db
				.prepare("INSERT OR REPLACE INTO status_current (espn_id, sleeper_id, name, pos, team, status, body, side, return_date, comment, espn_date, seen_at, missing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)")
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

/** Feed health for get_nfl_data_status. Null when the feed has never run. */
export async function feedSummary(db: D1Database): Promise<Record<string, unknown> | null> {
	try {
		const checked = await feedCheckedAt(db);
		if (!checked) return null;
		const cur = await db.prepare(`SELECT COUNT(*) AS n, SUM(status NOT IN ('Active', ?)) AS injured, SUM(sleeper_id IS NULL AND status NOT IN ('Active', ?)) AS unmatched FROM status_current`).bind(OFF_LIST, OFF_LIST).first<Row>();
		const day = new Date(Date.now() - 86_400_000).toISOString();
		const ch = await db.prepare("SELECT COUNT(*) AS n, MAX(at) AS last FROM status_changes WHERE at >= ?").bind(day).first<Row>();
		const last = await db.prepare("SELECT MAX(at) AS last FROM status_changes").first<string>("last");
		return { checked_at: checked, tracked: cur?.n ?? 0, injured_listed: cur?.injured ?? 0, unmatched_to_sleeper: cur?.unmatched ?? 0, changes_last_24h: ch?.n ?? 0, last_change_at: last ?? null };
	} catch {
		return null;
	}
}
