// Live kickoff times and results from ESPN's public scoreboard feed, layered over nflverse's
// schedule. nflverse's games.csv can lag NFL flex changes by weeks: in Nov 2026 it still had
// PIT @ PHI (week 11) at 4:25 PM after the NFL moved it to 1 PM and JAX @ NYG to 4:25 on Nov 9.
// The hourly cron stores ESPN's times in nfl_live_games; NflData.games() merges them in, so every
// tool (schedule, lock timeline, waiver holds, weather) reads the live time. Where ESPN and
// nflverse disagree the row keeps nflverse's time in `nflverse_kickoff` so tools can flag it.

type Row = Record<string, unknown>;

const ESPN = "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard";

/** ESPN abbreviation -> nflverse abbreviation, where they differ. */
const TO_NFLVERSE: Record<string, string> = { WSH: "WAS", LAR: "LA" };

export interface LiveGame {
	season: string;
	week: number;
	away_team: string;
	home_team: string;
	/** ET date "YYYY-MM-DD", time "HH:MM", weekday "Sunday". */
	gameday: string;
	gametime: string;
	weekday: string;
	/** "scheduled" | "in_progress" | "final" (also "postponed"/"canceled" as ESPN reports them). */
	status: string;
	away_score: number | null;
	home_score: number | null;
}

const etParts = (ms: number) => {
	const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "long", hourCycle: "h23" }).formatToParts(new Date(ms));
	const g = (k: string) => p.find((x) => x.type === k)?.value ?? "";
	return { gameday: `${g("year")}-${g("month")}-${g("day")}`, gametime: `${g("hour")}:${g("minute")}`, weekday: g("weekday") };
};

function status(s: unknown): string {
	const t = (s as { type?: { state?: unknown; name?: unknown; completed?: unknown } } | undefined)?.type;
	const name = String(t?.name ?? "");
	if (/POSTPONED/.test(name)) return "postponed";
	if (/CANCEL/.test(name)) return "canceled";
	if (t?.completed === true || t?.state === "post") return "final";
	if (t?.state === "in") return "in_progress";
	return "scheduled";
}

/** Parse one week of ESPN's scoreboard (pure; exported for tests). Rows without both teams or a valid date are skipped. */
export function parseScoreboard(data: unknown, season: string, week: number): LiveGame[] {
	const events = (data as { events?: unknown })?.events;
	if (!Array.isArray(events)) return [];
	const out: LiveGame[] = [];
	for (const e of events as Row[]) {
		const comp = (e.competitions as Row[] | undefined)?.[0];
		const teams = (comp?.competitors as Row[] | undefined) ?? [];
		const side = (h: string) => teams.find((c) => c.homeAway === h);
		const abbr = (c: Row | undefined) => {
			const a = String((c?.team as Row | undefined)?.abbreviation ?? "").toUpperCase();
			return TO_NFLVERSE[a] ?? a;
		};
		const away = side("away");
		const home = side("home");
		const ms = Date.parse(String(e.date ?? comp?.date ?? ""));
		if (!abbr(away) || !abbr(home) || !Number.isFinite(ms)) continue;
		const st = status(comp?.status ?? e.status);
		const score = (c: Row | undefined) => {
			const n = Number(c?.score);
			return st === "final" && c?.score != null && Number.isFinite(n) ? n : null;
		};
		out.push({ season, week, away_team: abbr(away), home_team: abbr(home), ...etParts(ms), status: st, away_score: score(away), home_score: score(home) });
	}
	return out;
}

export const LIVE_TABLE_DDL =
	"CREATE TABLE IF NOT EXISTS nfl_live_games (season TEXT, week INTEGER, away_team TEXT, home_team TEXT, gameday TEXT, gametime TEXT, weekday TEXT, status TEXT, away_score REAL, home_score REAL, checked_at TEXT, PRIMARY KEY (season, week, away_team, home_team))";

/**
 * Overlay live rows on nflverse game rows (pure; exported for tests). Kickoff comes from ESPN; a
 * different nflverse time is kept as `nflverse_kickoff`. Final scores fill in where nflverse has
 * none yet. Each row gets `status` and `final` (nflverse score present, or ESPN says final).
 */
export function mergeLive(games: Row[], live: Row[]): Row[] {
	const key = (r: Row) => `${r.week}|${r.away_team}|${r.home_team}`;
	const byKey = new Map(live.map((l) => [key(l), l]));
	return games
		.map((g): Row => {
			const l = byKey.get(key(g));
			const nvFinal = typeof g.home_score === "number" && typeof g.away_score === "number";
			if (!l) return { ...g, status: nvFinal ? "final" : "scheduled", final: nvFinal };
			const moved = l.gameday && l.gametime && (l.gameday !== g.gameday || l.gametime !== g.gametime);
			const fill = !nvFinal && l.status === "final" && typeof l.home_score === "number" && typeof l.away_score === "number";
			return {
				...g,
				...(l.gameday && l.gametime ? { gameday: l.gameday, gametime: l.gametime, weekday: l.weekday ?? g.weekday } : {}),
				...(moved ? { nflverse_kickoff: `${g.weekday ?? ""} ${g.gameday} ${g.gametime} ET`.trim(), kickoff_source: "espn" } : {}),
				...(fill ? { home_score: l.home_score, away_score: l.away_score } : {}),
				status: nvFinal ? "final" : String(l.status ?? "scheduled"),
				final: nvFinal || l.status === "final",
				live_checked_at: l.checked_at,
			};
		})
		.sort((a, b) => `${a.gameday} ${a.gametime} ${a.game_id}`.localeCompare(`${b.gameday} ${b.gametime} ${b.game_id}`));
}

/**
 * Fetch ESPN for `weeks` (regular season only) and upsert nfl_live_games. Fail-soft per week:
 * a failed week keeps its last stored rows. Returns rows written and the weeks that failed.
 */
export async function syncLiveGames(db: D1Database, season: string, weeks: number[], fetcher: typeof fetch = fetch): Promise<{ rows: number; failed: number[]; moved: string[] }> {
	await db.prepare(LIVE_TABLE_DDL).run();
	const now = new Date().toISOString();
	const failed: number[] = [];
	const rows: LiveGame[] = [];
	for (const w of weeks.filter((x) => x >= 1 && x <= 18)) {
		try {
			const res = await fetcher(`${ESPN}?dates=${season}&seasontype=2&week=${w}`, { headers: { accept: "application/json" } });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const parsed = parseScoreboard(await res.json(), season, w);
			if (!parsed.length) throw new Error("no games");
			rows.push(...parsed);
		} catch {
			failed.push(w);
		}
	}
	if (rows.length) {
		await db.batch(
			rows.map((r) =>
				db
					.prepare("INSERT OR REPLACE INTO nfl_live_games (season, week, away_team, home_team, gameday, gametime, weekday, status, away_score, home_score, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
					.bind(r.season, r.week, r.away_team, r.home_team, r.gameday, r.gametime, r.weekday, r.status, r.away_score, r.home_score, now),
			),
		);
	}
	// Report games whose live time differs from nflverse (logged by the cron).
	const moved: string[] = [];
	try {
		const ws = [...new Set(rows.map((r) => r.week))];
		if (ws.length) {
			const nv = await db
				.prepare(`SELECT week, away_team, home_team, gameday, gametime FROM nfl_games WHERE season = ? AND week IN (${ws.map(() => "?").join(",")})`)
				.bind(Number(season), ...ws)
				.all<Row>();
			const byKey = new Map((nv.results ?? []).map((g) => [`${g.week}|${g.away_team}|${g.home_team}`, g]));
			for (const r of rows) {
				const g = byKey.get(`${r.week}|${r.away_team}|${r.home_team}`);
				if (g && (g.gameday !== r.gameday || g.gametime !== r.gametime)) moved.push(`wk${r.week} ${r.away_team}@${r.home_team} ${g.gameday} ${g.gametime} -> ${r.gameday} ${r.gametime}`);
			}
		}
	} catch {
		// reporting only
	}
	return { rows: rows.length, failed, moved };
}
