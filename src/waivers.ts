// Waiver timing: when this league's waivers actually process (read from completed claims, not
// guessed from settings), and which available players are still on waivers after a drop.

import type { LeagueContext } from "./league";
import { NflData, sleeperTeam } from "./nflverse/stats";
import { sleeper, type Transaction } from "./sleeper";

export interface WaiverSchedule {
	daily: boolean;
	clear_days: number | null;
	/** The run that processes the most claims, in Eastern time, e.g. "Wednesday ~10:06 AM ET". */
	main_run: string | null;
	/** Usual processing time in Eastern and Pacific, from Sleeper's hour (Pacific) and recent runs. */
	processes_at: { eastern: string; pacific: string } | null;
	/** How dropped players clear, from the data. */
	clears: string;
	/** Raw Sleeper settings, read defensively (their meaning isn't documented). */
	settings: { waiver_day_of_week: unknown; daily_waivers_hour: unknown };
	based_on_runs: number;
	/** The main run in Pacific wall time (Sleeper's hour is Pacific), for computing release times. */
	main_pt: MainRun;
}

/** The weekly main waiver run, in Pacific wall time. */
export interface MainRun {
	weekday: string;
	hour: number;
	minute: number;
}

async function allTransactions(lc: LeagueContext, weeks?: number[]): Promise<Transaction[]> {
	const ws = weeks ?? Array.from({ length: Math.max(1, lc.week) }, (_, i) => i + 1);
	return (await Promise.all(ws.map((w) => sleeper.transactions(lc.config.leagueId, w).catch(() => [])))).flat();
}

/** Wall-clock parts of an instant in a time zone. */
export function zoned(ms: number, timeZone: string): { weekday: string; hour: number; minute: number } {
	const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", hour: "numeric", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms));
	const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
	return { weekday: get("weekday"), hour: Number(get("hour")), minute: Number(get("minute")) };
}

export function clock(hour: number, minute: number): string {
	const h = hour % 12 === 0 ? 12 : hour % 12;
	return `${h}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

/** A time in Eastern ("Wed Nov 4, 10:06 AM ET"). */
export function eastern(ms: number): string {
	return `${new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric" }).format(new Date(ms))}, ${(() => {
		const z = zoned(ms, "America/New_York");
		return clock(z.hour, z.minute);
	})()} ET`;
}

/**
 * Pure part of the schedule inference (exported for tests). `runs` are processing runs (one per
 * minute) with their claim counts. Hours are read in Pacific time, because Sleeper's
 * daily_waivers_hour is Pacific: a fixed UTC hour drifts by one when daylight saving changes.
 */
export function inferSchedule(runs: { at: number; claims: number }[]): { main: { weekday: string; minute: number; hour: number } | null; hourPt: number | null; minutePt: number | null } {
	if (!runs.length) return { main: null, hourPt: null, minutePt: null };
	const byDay = new Map<string, number>();
	const hours = new Map<number, number>();
	for (const r of runs) {
		const pt = zoned(r.at, "America/Los_Angeles");
		byDay.set(pt.weekday, (byDay.get(pt.weekday) ?? 0) + r.claims);
		hours.set(pt.hour, (hours.get(pt.hour) ?? 0) + r.claims);
	}
	const hourPt = [...hours.entries()].sort((a, b) => b[1] - a[1])[0]![0];
	const mainDay = [...byDay.entries()].sort((a, b) => b[1] - a[1])[0]![0];
	// The latest run on the main day at the usual hour gives the minute.
	const latest = runs.filter((r) => zoned(r.at, "America/Los_Angeles").weekday === mainDay).sort((a, b) => b.at - a.at)[0]!;
	const z = zoned(latest.at, "America/Los_Angeles");
	return { main: { weekday: mainDay, hour: z.hour, minute: z.minute }, hourPt, minutePt: z.minute };
}

/** Convert a Pacific wall time to Eastern (always +3 hours: both zones shift together). */
function ptToEt(hour: number, minute: number) {
	return { hour: (hour + 3) % 24, minute };
}

export async function waiverSchedule(lc: LeagueContext): Promise<WaiverSchedule> {
	const s = lc.league.settings;
	const txs = await allTransactions(lc);
	// One processing run moves many claims at once: group completed claims by minute.
	const runCounts = new Map<number, number>();
	for (const t of txs) {
		if (t.type !== "waiver" || t.status !== "complete" || !t.status_updated) continue;
		const m = Math.floor(t.status_updated / 60000) * 60000;
		runCounts.set(m, (runCounts.get(m) ?? 0) + 1);
	}
	const runs = [...runCounts.entries()].map(([at, claims]) => ({ at, claims }));
	const inf = inferSchedule(runs);
	const settingHour = s.daily_waivers_hour != null && Number.isFinite(Number(s.daily_waivers_hour)) ? Number(s.daily_waivers_hour) : null;
	const hourPt = settingHour ?? inf.hourPt;
	const minute = inf.main && inf.main.hour === hourPt ? inf.main.minute : (inf.minutePt ?? 0);
	const et = hourPt != null ? ptToEt(hourPt, minute) : null;
	const clearDays = s.waiver_clear_days != null ? Number(s.waiver_clear_days) : null;
	return {
		daily: Number(s.daily_waivers) === 1,
		clear_days: clearDays,
		main_run: inf.main ? `${inf.main.weekday} ~${clock(ptToEt(inf.main.hour, inf.main.minute).hour, inf.main.minute)} ET` : null,
		processes_at: hourPt != null && et ? { eastern: `${clock(et.hour, et.minute)} ET`, pacific: `${clock(hourPt, minute)} PT` } : null,
		clears:
			clearDays != null
				? `A dropped player stays on waivers about ${clearDays} days after the drop and clears at varying hours; most claims process in the main run.`
				: "Unknown clear window.",
		settings: { waiver_day_of_week: s.waiver_day_of_week ?? null, daily_waivers_hour: s.daily_waivers_hour ?? null },
		based_on_runs: runs.length,
		// Fallback Wednesday 7:05 AM PT: this league's runs through week 9 were all Wed 10:05-10:06 AM ET.
		main_pt: { weekday: inf.main?.weekday ?? "Wednesday", hour: hourPt ?? 7, minute: inf.main?.minute ?? 5 },
	};
}

// ---------------------------------------------------------------- game-start hold

/** The instant of a wall-clock time in a time zone (handles daylight saving). Pure; exported for tests. */
export function zonedEpoch(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): number {
	const guess = Date.UTC(y, mo - 1, d, h, mi);
	// Offset of the zone at (about) that instant, then correct once more for a DST boundary.
	const off = (t: number) => {
		const p = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date(t));
		const g = (k: string) => Number(p.find((x) => x.type === k)?.value);
		return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute")) - Math.floor(t / 60000) * 60000;
	};
	const first = guess - off(guess);
	return guess - off(first);
}

/** The first main run strictly after `after`. Pure; exported for tests. */
export function nextMainRun(after: number, main: MainRun): number {
	for (let d = 0; d <= 8; d++) {
		const day = new Date(after + d * 86_400_000);
		const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "numeric", day: "numeric", weekday: "long" }).formatToParts(day);
		const g = (k: string) => parts.find((x) => x.type === k)?.value ?? "";
		if (g("weekday") !== main.weekday) continue;
		const run = zonedEpoch(Number(g("year")), Number(g("month")), Number(g("day")), main.hour, main.minute, "America/Los_Angeles");
		if (run > after) return run;
	}
	return after + 7 * 86_400_000;
}

/**
 * Sleeper holds every player on waivers from his team's kickoff until the next main run, so after
 * kickoff he can only be claimed (FAAB, processed in that run), not added for $0. This league's
 * transactions bear it out: of 68 completed free-agent adds through week 10, none came between a
 * player's kickoff and the next Wednesday run, and every Wednesday add came after the 10:05 AM ET
 * run. A game not yet started leaves him free; for byes see holdStarts. Pure; exported for tests.
 */
export function gameHold(kickoffs: number[], now: number, main: MainRun): { kickoff: number; until: number } | null {
	const started = kickoffs.filter((k) => k <= now).sort((a, b) => b - a)[0];
	if (started == null) return null;
	const until = nextMainRun(started, main);
	return now < until ? { kickoff: started, until } : null;
}

/** One week's kickoffs: the week's first and last, and each playing team's (Sleeper abbreviations). */
export interface WeekKickoffs {
	week: number;
	first: number;
	last: number;
	byTeam: Map<string, number>;
}

/** Kickoff instants for the regular-season weeks given (from the schedule, live times merged in). */
export async function teamKickoffs(lc: LeagueContext, weeks: number[]): Promise<WeekKickoffs[]> {
	const out: WeekKickoffs[] = [];
	const nfl = NflData.from(lc.env, lc.season);
	for (const w of weeks) {
		const byTeam = new Map<string, number>();
		for (const g of await nfl.games(w).catch(() => [])) {
			if (g.game_type && g.game_type !== "REG") continue;
			const [y, mo, d] = String(g.gameday ?? "").split("-").map(Number);
			const [h, mi] = String(g.gametime ?? "").split(":").map(Number);
			if (!y || !mo || !d || h == null || Number.isNaN(h)) continue;
			const k = zonedEpoch(y, mo, d, h, mi ?? 0, "America/New_York");
			for (const t of [sleeperTeam(g.home_team), sleeperTeam(g.away_team)]) if (t) byTeam.set(t, k);
		}
		if (byTeam.size) out.push({ week: w, first: Math.min(...byTeam.values()), last: Math.max(...byTeam.values()), byTeam });
	}
	return out;
}

/**
 * The instants that start a game hold for a player on `team`: his team's kickoff each week, or,
 * when his team doesn't play that week (bye, or no NFL team), the week's last kickoff. This
 * league's history bounds it: bye-week players were added for $0 after that week's first kickoffs
 * (Treylon Burks, WAS bye, Thu Oct 22 9:10 PM ET after TNF; Devin Singletary, NYG bye, Sun Nov 1
 * 5:07 PM ET), yet on Tue Nov 17 Sleeper held week-10 bye players (Jalon Daniels and other TB
 * players) until the Wednesday run. So the hold starts after Sunday afternoon and by Tuesday; the
 * week's last kickoff (Monday night) is the earliest time consistent with both. Pure; exported for tests.
 */
export function holdStarts(team: string | null | undefined, weeks: WeekKickoffs[]): number[] {
	return weeks.map((w) => (team && w.byTeam.get(team)) || w.last);
}

export interface WaiverStatus {
	status: "on waivers" | "free agent";
	/** Why he's on waivers: dropped within the clear window, and/or his game has kicked off. */
	reason?: ("dropped" | "game started")[];
	dropped_by?: string;
	dropped_at?: string;
	/** When he becomes a free agent, in Eastern (the later of the two holds). */
	clears_after?: string;
	/** What to do: a FAAB claim, or add now. */
	how?: string;
	/** When he can be acquired (ms): now for a free agent, else when the claim processes. Internal; strip before output. */
	available_ms?: number;
}

/** A WaiverStatus without its internal fields, for output. */
export const publicStatus = (w: WaiverStatus | undefined): WaiverStatus | undefined => {
	if (!w) return w;
	const { available_ms: _a, ...rest } = w;
	return rest;
};

/**
 * The first week a player acquired at `availableAt` can score for you (pure; exported for tests):
 * the first week whose kickoff for his team (the week's first kickoff on a bye) comes after it.
 * A claim placed Friday of week 11 processes Wednesday of week 12, so week 11 can't count.
 */
export function firstCountedWeek(team: string | null | undefined, weeks: WeekKickoffs[], availableAt: number): number | null {
	for (const w of [...weeks].sort((a, b) => a.week - b.week)) {
		const k = (team && w.byTeam.get(team)) || w.first;
		if (k > availableAt) return w.week;
	}
	return null;
}

/**
 * For unrostered players: on waivers if dropped within the league's clear window, or if his team
 * has kicked off this week and the next main run hasn't happened (gameHold); else a free agent.
 * With both, he clears at the later time. A bye (or no NFL team) holds him from the week's last
 * kickoff, like a game that has started (holdStarts).
 */
export async function waiverStatuses(lc: LeagueContext, playerIds: string[]): Promise<Map<string, WaiverStatus>> {
	const out = new Map<string, WaiverStatus>();
	const clearDays = Number(lc.league.settings.waiver_clear_days ?? 2);
	const weeks = [lc.week - 1, lc.week].filter((w) => w >= 1);
	const txs = (await allTransactions(lc, weeks)).filter((t) => t.status === "complete" && t.drops);
	const owned = lc.ownership();
	const now = Date.now();
	// Last week's games too: Sunday's kickoffs hold players until Wednesday, after Sleeper's week has rolled over.
	const [schedule, kicks] = await Promise.all([
		waiverSchedule(lc).catch(() => null),
		teamKickoffs(lc, [lc.week - 1, lc.week].filter((w) => w >= 1)).catch(() => [] as WeekKickoffs[]),
	]);
	const main = schedule?.main_pt ?? { weekday: "Wednesday", hour: Number(lc.league.settings.daily_waivers_hour ?? 7), minute: 5 };
	for (const id of playerIds) {
		if (owned.has(id)) continue;
		const drops = txs.filter((t) => t.drops && id in t.drops).sort((a, b) => (b.status_updated ?? b.created) - (a.status_updated ?? a.created));
		const last = drops[0];
		const at = last ? (last.status_updated ?? last.created) : null;
		const dropHold = last && at && now < at + clearDays * 86_400_000 ? at + clearDays * 86_400_000 : null;
		const team = lc.players.get(id)?.team;
		const game = gameHold(holdStarts(team, kicks), now, main);
		if (dropHold == null && !game) {
			out.set(id, { status: "free agent", how: "Free agent: add now for $0.", available_ms: now });
			continue;
		}
		const until = Math.max(dropHold ?? 0, game?.until ?? 0);
		out.set(id, {
			status: "on waivers",
			reason: [...(dropHold != null ? (["dropped"] as const) : []), ...(game ? (["game started"] as const) : [])],
			...(dropHold != null ? { dropped_by: lc.team(last!.drops![id]!).owner, dropped_at: eastern(at!) } : {}),
			clears_after: eastern(until),
			how: `FAAB claim (with a drop if your roster is full), processed in the run at ${eastern(game?.until ?? until)}; he can't be added for $0 before ${eastern(until)}.`,
			available_ms: game?.until ?? until,
		});
	}
	return out;
}

/** The one league_status string every tool prints: the owner, "free agent", or the claim window. */
export function statusLabel(owner: string | undefined, w: WaiverStatus | undefined): string {
	if (owner) return owner;
	if (!w) return "unrostered (waiver status unavailable)";
	return w.status === "on waivers" ? `on waivers until ${w.clears_after} (claim)` : "free agent";
}

/** league_status for each player (owner, free agent, or on waivers until ...). Never throws. */
export async function leagueStatuses(lc: LeagueContext, ids: (string | undefined)[]): Promise<Map<string, string>> {
	const owned = lc.ownership();
	const want = [...new Set(ids.filter((x): x is string => !!x))];
	const w = await waiverStatuses(lc, want.filter((id) => !owned.has(id))).catch(() => new Map<string, WaiverStatus>());
	return new Map(want.map((id) => [id, statusLabel(owned.has(id) ? lc.team(owned.get(id)!).owner : undefined, w.get(id))]));
}

/** Replace the "available" placeholder on rows with the real league_status. */
export async function resolveAvailable<T extends Record<string, unknown>>(lc: LeagueContext, rows: T[], idOf: (r: T, i: number) => string | undefined): Promise<T[]> {
	const ids = rows.map((r, i) => (r.league_status === "available" ? idOf(r, i) : undefined));
	if (!ids.some(Boolean)) return rows;
	const st = await leagueStatuses(lc, ids);
	return rows.map((r, i) => (ids[i] && st.has(ids[i]!) ? { ...r, league_status: st.get(ids[i]!)! } : r));
}
