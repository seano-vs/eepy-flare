// Tools backed by the nflverse mirror in D1: usage trends, expected points,
// injury/practice reports and the schedule with Vegas lines.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { asOf } from "./asof";
import { LeagueContext } from "./league";
import { NflData, expectedPoints, fillPlayedWeeks, leaguePoints, sleeperTeam, unmappedRules } from "./nflverse/stats";
import { describeInjury, isUnavailable, weeklyStale } from "./nflverse/context";
import { latestHeadlines, newsLine, practiceFromNews, roleSignal } from "./news";
import { rankWaiverTargets } from "./waiver-targets";
import { gameWeather, weatherFetchedAt, type GameWeather } from "./weather";
import { adpFetchedAt, dynastyAdp, isDynasty } from "./dynasty";
import { poolFetchedAt, weekPool } from "./scoring";
import { READ_ONLY, fail, fmt, ok } from "./result";
import { round } from "./scoring";
import { resolveAvailable } from "./waivers";
import { feedSummary } from "./status-feed";
import { injuryOutlooks, playerHistory } from "./injuries/outlook";

type Row = Record<string, unknown>;

const num = (r: Row | undefined, k: string): number => {
	const v = r?.[k];
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
};
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const pct = (x: number) => round(x * 100, 1);

const SORTS = ["waiver", "xfp", "buy_low", "sell_high", "targets", "target_share", "wopr", "carries", "snap_pct", "air_yards", "red_zone", "points"] as const;

export function registerNflTools(server: McpServer, env: Env): void {
	const load = async () => {
		const lc = await LeagueContext.load(env);
		return { lc, nfl: NflData.from(env, lc.season) };
	};

	/** Display for an nflverse row: the Sleeper player when mapped, else the nflverse name. */
	const label = (lc: LeagueContext, sleeperId: string | undefined, r: Row) =>
		sleeperId && lc.players.get(sleeperId) ? fmt(lc.ref(sleeperId)) : `${String(r.name ?? "?")} ${String(r.position ?? "")} ${sleeperTeam(r.team) ?? "FA"}`;

	const ownerOf = (lc: LeagueContext, owned: Map<string, number>, sleeperId: string | undefined) =>
		sleeperId && owned.has(sleeperId) ? lc.team(owned.get(sleeperId)!).owner : "available";

	// ------------------------------------------------------------ usage
	server.registerTool(
		"get_player_usage",
		{
			title: "Player usage trends",
			description:
				"Week-by-week usage from nflverse for 1-6 players: snap share, targets, target share, air-yards share, WOPR, carries, red-zone/goal-line/end-zone/deep usage (play-by-play), production, " +
				"points under this league's scoring, expected fantasy points (ffopportunity, re-scored for this league), Next Gen Stats (separation, YAC over expected, rush yards over expected, CPOE, time to throw) and the current injury/practice report.",
			inputSchema: z.object({
				players: z.array(z.string()).min(1).max(6).describe("Names (e.g. 'Puka Nacua') or Sleeper ids."),
				weeks: z.number().int().min(1).max(18).optional().describe("How many recent weeks (default 4)."),
			}),
			annotations: READ_ONLY,
		},
		async ({ players, weeks }) => {
			try {
				const { lc, nfl } = await load();
				const frame = await nfl.weekFrame();
				if (!frame.latest) return ok({ note: "No nflverse stats for this season yet." });
				const resolved = players.map((q) => lc.players.resolve(q));
				const ids = await nfl.ids(resolved.map((p) => p.id));
				const owned = lc.ownership();
				const scoring = lc.league.scoring_settings;
				// Only each team's current report: an older entry would read as a current injury.
				const gsisIds = [...ids.values()].map((x) => x.gsis_id).filter((x): x is string => !!x);
				const injuries = gsisIds.length
					? (await nfl.currentInjuries(`AND gsis_id IN (${gsisIds.map(() => "?").join(",")})`, ...gsisIds)).rows
					: [];
				const byes = await nfl.teamByes().catch(() => new Map<string, Set<number>>());
				const out = [];
				const spans: string[] = [];
				for (const p of resolved) {
					// Each player's window ends at his team's latest played week (Thursday's game doesn't make Sunday's teams "did not play").
					const latest = frame.latestFor(p.team);
					const from = Math.max(1, latest - (weeks ?? 4) + 1);
					const pend = frame.pending(p.team);
					spans.push(`${from}-${latest}`);
					const id = ids.get(p.id);
					const base = { player: fmt(p), league_status: ownerOf(lc, owned, p.id), weeks_covered: `${from}-${latest}` };
					if (!id?.gsis_id) {
						out.push({ ...base, note: "No nflverse id mapping for this player." });
						continue;
					}
					const ngsTable = p.pos === "QB" ? "nfl_ngs_passing" : p.pos === "RB" ? "nfl_ngs_rushing" : "nfl_ngs_receiving";
					const [statsRaw, opp, snaps, pbp, ngs] = await Promise.all([
						nfl.byPlayer("nfl_player_week", "gsis_id", id.gsis_id, from, latest),
						nfl.byPlayer("nfl_opportunity", "gsis_id", id.gsis_id, from, latest),
						id.pfr_id ? nfl.byPlayer("nfl_snaps", "pfr_id", id.pfr_id, from, latest) : Promise.resolve([] as Row[]),
						nfl.byPlayer("nfl_pbp_week", "gsis_id", id.gsis_id, from, latest),
						nfl.byPlayer(ngsTable, "gsis_id", id.gsis_id, from, latest),
					]);
					// Weeks on the field without a target or carry have no stats row upstream: count them as zeros.
					const stats = fillPlayedWeeks(statsRaw, snaps, id.gsis_id, nfl.season);
					const oppBy = new Map(opp.map((r) => [r.week as number, r]));
					const snapBy = new Map(snaps.map((r) => [r.week as number, r]));
					const pbpBy = new Map(pbp.map((r) => [r.week as number, r]));
					const isQb = p.pos === "QB";
					const rows = stats.map((r) => {
						const w = r.week as number;
						const o = oppBy.get(w);
						const s = snapBy.get(w);
						const pts = leaguePoints(r, scoring);
						// A filled week had no opportunities, so its expected points are zero too.
						const xfp = o ? expectedPoints(o, scoring) : r.filled_from_snaps ? 0 : null;
						const pb = pbpBy.get(w);
						return {
							week: w,
							opp: sleeperTeam(r.opp),
							...(r.filled_from_snaps ? { no_touches: true } : {}),
							...(s ? { snap_pct: pct(num(s, "offense_pct")) } : {}),
							...(isQb
								? {
										att: num(r, "attempts"),
										pass_yd: num(r, "passing_yards"),
										pass_td: num(r, "passing_tds"),
										int: num(r, "passing_interceptions"),
									}
								: {}),
							carries: num(r, "carries"),
							rush_yd: num(r, "rushing_yards"),
							...(isQb
								? {}
								: {
										targets: num(r, "targets"),
										tgt_share: pct(num(r, "target_share")),
										air_share: pct(num(r, "air_yards_share")),
										wopr: round(num(r, "wopr"), 2),
										rec: num(r, "receptions"),
										rec_yd: num(r, "receiving_yards"),
									}),
							td: num(r, "rushing_tds") + num(r, "receiving_tds"),
							...(pb ? redZone(pb, p.pos) : {}),
							pts,
							...(xfp != null ? { xfp, diff: round(pts - xfp, 1) } : {}),
						};
					});
					const per = (k: string) => round(avg(rows.map((x) => num(x as Row, k))), 1);
					const inj = injuries.find((i) => i.gsis_id === id.gsis_id);
					const rzTotals = pbp.length ? redZoneTotals(pbp, p.pos, rows.length) : {};
					// Show byes and missed weeks as rows, so a gap isn't mistaken for missing data (averages use games played).
					const played = new Set(rows.map((x) => x.week));
					const teamByes = byes.get(p.team ?? "") ?? new Set<number>();
					const gapsRows = Array.from({ length: latest - from + 1 }, (_, i) => from + i)
						.filter((w) => !played.has(w))
						.map((w) => (teamByes.has(w) ? { week: w, bye: true } : { week: w, did_not_play: true }));
					const pendRow = pend ? [{ week: pend.week, [pend.status === "final, stats not loaded yet" ? "stats_pending" : "not_played_yet"]: true, ...(pend.kickoff ? { kickoff: pend.kickoff } : {}) }] : [];
					out.push({
						...base,
						weeks: [...rows, ...gapsRows, ...pendRow].sort((a, b) => a.week - b.week),
						per_game: {
							games: rows.length,
							...(snaps.length ? { snap_pct: per("snap_pct") } : {}),
							...(isQb ? { pass_yd: per("pass_yd"), pass_td: per("pass_td") } : { targets: per("targets"), tgt_share: per("tgt_share"), wopr: round(avg(rows.map((x) => num(x as Row, "wopr"))), 2) }),
							carries: per("carries"),
							...rzTotals,
							pts: per("pts"),
							...(opp.length || rows.some((x) => "xfp" in x) ? { xfp: per("xfp"), diff: per("diff") } : {}),
						},
						...(ngs.length ? { next_gen: nextGen(ngs, p.pos) } : {}),
						...(inj ? { injury_report: `${describeInjury(inj) ?? "On report"} (week ${inj.week})` } : {}),
					});
				}
				const gaps = unmappedRules(scoring);
				return ok({
					as_of: await asOf(lc, ["usage", "injury_report", "lines"], { teams: resolved.map((p) => p.team) }),
					weeks: [...new Set(spans)].join(", ") || `${frame.latest}`,
					players: await resolveAvailable(lc, out as Row[], (_r, i) => resolved[i]?.id),
					note:
						"pts = this league's scoring applied to nflverse box scores. xfp = expected points for the same usage (ffopportunity model), re-scored for this league; diff = pts - xfp (negative = unlucky). " +
						"Red zone from play-by-play: rz_tgt/rz_car inside the 20 (with share of team), ez_tgt = targets at or past the goal line, gl_car = carries inside the 5, deep_tgt = 20+ air yards. " +
						"next_gen = NFL Next Gen Stats averages over the weeks the player qualified. " +
						"no_touches = he played offensive snaps but had no target or carry (nflverse omits those weeks; they count as zeros here). " +
						"not_played_yet = his team's game that week hasn't been played (stats_pending: final, box score not in nflverse yet); each player's weeks_covered ends at his team's last played week." +
						(gaps.length ? ` Not reproduced: ${gaps.join(", ")}.` : ""),
				});
			} catch (e) {
				return fail(e);
			}
		},
	);

	// ------------------------------------------------------------ leaders
	server.registerTool(
		"get_opportunity_leaders",
		{
			title: "Opportunity leaders",
			description:
				"Rank players by usage or expected fantasy points over recent weeks (nflverse + ffopportunity, scored for this league). " +
				"Use available_only for waiver targets (players listed Out, Doubtful, IR or suspended are hidden unless include_injured); sort buy_low (scoring well below expected) or sell_high (well above expected) for trade targets, or red_zone for touchdown equity.",
			inputSchema: z.object({
				position: z.enum(["QB", "RB", "WR", "TE"]).optional(),
				weeks: z.number().int().min(1).max(18).optional().describe("Recent weeks to aggregate (default 3)."),
				sort: z.enum(SORTS).optional().describe("Default: waiver with available_only (projection + expected points + news), else xfp."),
				available_only: z.boolean().optional().describe("Only players not on a roster in this league."),
				include_injured: z.boolean().optional().describe("With available_only, keep players listed Out/Doubtful/IR/suspended (default false)."),
				limit: z.number().int().min(1).max(50).optional().describe("Default 15."),
			}),
			annotations: READ_ONLY,
		},
		async ({ position, weeks, sort, available_only, include_injured, limit }) => {
			try {
				const { lc, nfl } = await load();
				const latest = await nfl.latestWeek();
				if (!latest) return ok({ note: "No nflverse stats for this season yet." });
				const span = weeks ?? 3;
				const from = Math.max(1, latest - span + 1);
				const posFilter = position ? "AND position = ?" : "";
				const posArgs = position ? [position] : [];
				const [stats, opps, snaps, pbp, maps] = await Promise.all([
					nfl.weekRange("nfl_player_week", from, latest, posFilter, ...posArgs),
					nfl.weekRange("nfl_opportunity", from, latest, posFilter, ...posArgs),
					nfl.weekRange("nfl_snaps", from, latest, posFilter, ...posArgs),
					nfl.weekRange("nfl_pbp_week", from, latest),
					nfl.idMaps(),
				]);
				const scoring = lc.league.scoring_settings;
				type Agg = { r: Row; games: number; pts: number; xfp: number; oppGames: number; tgt: number; share: number[]; wopr: number[]; car: number; air: number; snap: number[]; rz: number };
				const agg = new Map<string, Agg>();
				for (const r of stats) {
					const g = String(r.gsis_id);
					let a = agg.get(g);
					if (!a) agg.set(g, (a = { r, games: 0, pts: 0, xfp: 0, oppGames: 0, tgt: 0, share: [], wopr: [], car: 0, air: 0, snap: [], rz: 0 }));
					a.games++;
					a.pts += leaguePoints(r, scoring);
					a.tgt += num(r, "targets");
					a.car += num(r, "carries");
					a.air += num(r, "receiving_air_yards");
					a.share.push(num(r, "target_share"));
					a.wopr.push(num(r, "wopr"));
				}
				for (const o of opps) {
					const a = agg.get(String(o.gsis_id));
					if (!a) continue;
					a.xfp += expectedPoints(o, scoring);
					a.oppGames++;
				}
				for (const p of pbp) {
					const a = agg.get(String(p.gsis_id));
					if (a) a.rz += num(p, "rz_targets") + num(p, "rz_carries");
				}
				const gsisOfSleeper = maps.bySleeper;
				const sleeperOfGsis = maps.byGsis;
				const statWeeks = new Set(stats.map((r) => `${r.gsis_id}|${r.week}`));
				for (const s of snaps) {
					const sid = maps.byPfr.get(String(s.pfr_id));
					const g = sid ? gsisOfSleeper.get(sid) : undefined;
					const a = g ? agg.get(g) : undefined;
					if (!a) continue;
					a.snap.push(num(s, "offense_pct"));
					// On the field with no touches: nflverse has no stats row, so count a zero game.
					if (num(s, "offense_snaps") > 0 && !statWeeks.has(`${g}|${s.week}`)) {
						a.games++;
						a.share.push(0);
						a.wopr.push(0);
						a.oppGames++;
					}
				}
				const owned = lc.ownership();
				const minGames = Math.min(2, span);
				let rows = [...agg.entries()]
					.filter(([, a]) => a.games >= minGames)
					.map(([g, a]) => {
						const sid = sleeperOfGsis.get(g);
						const ppg = a.pts / a.games;
						const xpg = a.oppGames ? a.xfp / a.oppGames : null;
						return {
							sid,
							player: label(lc, sid, a.r),
							league_status: ownerOf(lc, owned, sid),
							games: a.games,
							...(a.snap.length ? { snap_pct: pct(avg(a.snap)) } : {}),
							targets: round(a.tgt / a.games, 1),
							tgt_share: pct(avg(a.share)),
							wopr: round(avg(a.wopr), 2),
							carries: round(a.car / a.games, 1),
							air_yards: round(a.air / a.games, 1),
							rz_opps: round(a.rz / a.games, 1),
							pts: round(ppg, 1),
							...(xpg != null ? { xfp: round(xpg, 1), diff: round(ppg - xpg, 1) } : {}),
						};
					});
				if (available_only) {
					rows = rows.filter((r) => r.league_status === "available");
					if (!include_injured) {
						const cur = await nfl.currentInjuries();
						const report = new Map(cur.rows.map((r) => [maps.byGsis.get(String(r.gsis_id)), r.report_status]));
						rows = rows.filter((r) => !isUnavailable(r.sid ? lc.players.get(r.sid) : undefined, r.sid ? report.get(r.sid) : undefined));
					}
				}
				const key = sort ?? (available_only ? "waiver" : "xfp");
				const val = (r: (typeof rows)[number]): number => {
					const x = r as unknown as Row;
					switch (key) {
						case "buy_low":
							return -num(x, "diff") + num(x, "xfp") / 100; // most below expected first
						case "sell_high":
							return num(x, "diff");
						case "target_share":
							return num(x, "tgt_share");
						case "points":
							return num(x, "pts");
						case "red_zone":
							return num(x, "rz_opps");
						default:
							return num(x, key);
					}
				};
				if (key === "buy_low" || key === "sell_high") rows = rows.filter((r) => "xfp" in r && (r.xfp ?? 0) >= 6);
				const compact = ({ sid: _sid, ...r }: (typeof rows)[number] | Row) =>
					Object.fromEntries(
						Object.entries(r).filter(([k, v]) => !(v === 0 && ["targets", "tgt_share", "wopr", "carries", "air_yards"].includes(k))),
					);
				const n = limit ?? 15;
				let out: Row[];
				let rankedIds: string[] = [];
				if (key === "waiver") {
					// This week's projection + recent expected points, re-ranked by headlines; includes
					// players with little usage yet (a newly named starter) that a usage sort would miss.
					const ranked = await rankWaiverTargets(lc, { position, includeInjured: include_injured, limit: n });
					rankedIds = ranked.targets.map((t) => t.id);
					const byId = new Map(rows.map((r) => [r.sid, r]));
					out = ranked.targets.map((t) => ({
						...(byId.get(t.id) ? compact(byId.get(t.id)!) : { player: fmt(lc.ref(t.id)), league_status: "available", note: "under 2 games of usage in the window" }),
						proj_week: t.proj_week,
						...(t.xfp_recent != null ? { xfp_recent: t.xfp_recent } : {}),
						...(t.role_news ? { role_news: t.role_news.kind === "negative" ? `Warning: ${t.role_news.reason}` : t.role_news.reason } : {}),
						...(t.news ? { news: newsLine(t.news) } : {}),
					}));
				} else {
					rows.sort((a, b) => val(b) - val(a));
					const top = rows.slice(0, n);
					const heads = available_only ? await latestHeadlines(top.map((r) => r.sid).filter((x): x is string => !!x), 96) : new Map();
					out = top.map((r) => {
						const h = r.sid ? heads.get(r.sid) : undefined;
						const sig = h ? roleSignal(h.title) : null;
						return { ...compact(r), ...(sig ? { role_news: sig.kind === "negative" ? `Warning: ${sig.reason}` : sig.reason } : {}), ...(h ? { news: newsLine(h) } : {}) };
					});
				}
				// "available" isn't actionable: say whether each one is a free agent now or a claim.
				const sids = key === "waiver" ? rankedIds : rows.slice(0, n).map((r) => r.sid);
				out = await resolveAvailable(lc, out, (_o, i) => sids[i]);
				return ok({
					as_of: await asOf(lc, ["stats", "projections", "news"]),
					weeks: `${from}-${latest}`,
					sort: key,
					players: out,
					note:
						"Per-game averages. pts/xfp use this league's scoring; diff = pts - xfp. rz_opps = red-zone targets + carries. buy_low/sell_high only consider players with 6+ xfp per game. " +
						"sort=waiver (default with available_only) blends this week's Sleeper projection with recent expected points and re-ranks by the latest headline; check role_news before adding anyone.",
				});
			} catch (e) {
				return fail(e);
			}
		},
	);

	// ------------------------------------------------------------ injury history
	server.registerTool(
		"get_injury_history",
		{
			title: "Injury history and outlook",
			description:
				"Each player's injury episodes since 2013 (official report, injured reserve and snap counts from nflverse): body part, week, games missed, return week and first-game-back snap share, plus seasons played through a listing. " +
				"For a currently injured player, base rates for that injury at his position: chance to play when Questionable (by last practice), games missed, chance back within 1/2/4 games, first-game-back snap share and re-aggravation. " +
				"Injuries placed straight on IR without a report row show as 'undisclosed'.",
			inputSchema: z.object({
				players: z.array(z.string()).min(1).max(6).describe("Names or Sleeper ids. 'roster' alone means your injured players."),
			}),
			annotations: READ_ONLY,
		},
		async ({ players }) => {
			try {
				const { lc, nfl } = await load();
				if (!env.NFL_DB) return fail("The nflverse mirror (D1) isn't configured.");
				const ids =
					players.length === 1 && /^(roster|my roster|mine)$/i.test(players[0]!)
						? (lc.myRoster().players ?? []).filter((id) => lc.players.get(id)?.injury)
						: players.map((q) => lc.players.resolve(q).id);
				if (!ids.length) return ok({ players: [], note: "No injured players on your roster." });
				const [map, news] = await Promise.all([nfl.ids(ids), latestHeadlines(ids, 72)]);
				const gs = ids.map((id) => map.get(id)?.gsis_id).filter((g): g is string => !!g);
				const [hist, outlooks] = await Promise.all([playerHistory(env.NFL_DB, gs), injuryOutlooks(lc, ids, news)]);
				const loaded = await env.NFL_DB.prepare("SELECT COUNT(*) AS n, MIN(season) AS lo, MAX(season) AS hi FROM nfl_injury_episodes").first<{ n: number; lo: number; hi: number }>().catch(() => null);
				return ok({
					as_of: await asOf(lc, ["injury_tags", "injury_report", "injury_history", "news"], { teams: ids.map((id) => lc.players.get(id)?.team) }),
					history_loaded: loaded?.n ? `${loaded.n} episodes, ${loaded.lo}-${loaded.hi}` : "not loaded yet (the hourly job backfills one season per run)",
					players: ids.map((id) => {
						const g = map.get(id)?.gsis_id;
						const h = (g ? hist.get(g) : undefined) ?? [];
						const missed = h.filter((x) => x.kind === "missed");
						const byBody: Record<string, number> = {};
						for (const x of h) byBody[x.body] = (byBody[x.body] ?? 0) + 1;
						return {
							player: fmt(lc.ref(id)),
							...(outlooks.get(id) ? { current: outlooks.get(id) } : {}),
							summary: { episodes: h.length, missed_time: missed.length, games_missed: missed.reduce((a, x) => a + x.games_missed, 0), by_body: byBody },
							episodes: h.map((x) => ({
								season: x.season,
								team: x.team,
								kind: x.kind,
								body: x.body,
								week: x.start_week,
								...(x.start_date ? { listed: x.start_date.slice(0, 10) } : {}),
								...(x.in_game ? { hurt_in_game: true } : {}),
								games_missed: x.games_missed,
								return_week: x.return_week,
								...(x.ongoing ? { still_out: true } : x.censored ? { out_for_season: true } : {}),
								...(x.pre_snap_pct != null ? { usual_snaps: x.pre_snap_pct } : {}),
								...(x.return_snap_pct != null && x.kind === "missed" ? { return_snaps: x.return_snap_pct, ...(x.return2_snap_pct != null ? { second_game_snaps: x.return2_snap_pct } : {}) } : {}),
								...(x.first_status ? { first_status: x.first_status } : {}),
								...(x.first_practice ? { first_practice: x.first_practice } : {}),
								...(x.recurred ? { recurred: true } : {}),
							})),
							...(g ? {} : { note: "No nflverse id mapping for this player." }),
						};
					}),
					note:
						"Episodes come from public weekly data, not medical records: 'missed' = team games without his snaps after an injury on the report or injured reserve; 'played_through' = listed with a game status and played. " +
						"Rates are for regulars (median snap share 40%+). Severity words come from the latest headline. Season-ending episodes count as censored in 'back within'.",
				});
			} catch (e) {
				return fail(e);
			}
		},
	);

	// ------------------------------------------------------------ injuries
	server.registerTool(
		"get_injury_report",
		{
			title: "Injury report",
			description:
				"Official NFL injury report from nflverse: game status (Out/Doubtful/Questionable) and practice participation (DNP/Limited/Full). " +
				"Default: players on your roster. Or pass an NFL team (e.g. 'DET') or a fantasy team/owner name.",
			inputSchema: z.object({
				team: z.string().optional().describe("'me' (default), an NFL team abbreviation, or a fantasy team/owner name."),
				week: z.number().int().min(1).max(22).optional().describe("Report week (default: latest published)."),
			}),
			annotations: READ_ONLY,
		},
		async ({ team, week }) => {
			try {
				const { lc, nfl } = await load();
				const q = (team ?? "me").trim();
				const nflTeam = /^[A-Za-z]{2,3}$/.test(q) && q.toLowerCase() !== "me" ? q.toUpperCase() : null;
				const teamArgs = nflTeam ? [nflTeam === "LAR" ? "LA" : nflTeam] : [];
				let w: number;
				let reportRows: Row[];
				let published: Set<string> | null = null;
				if (week) {
					w = week;
					reportRows = await nfl.weekRange("nfl_injuries", w, w, nflTeam ? "AND team = ?" : "", ...teamArgs);
				} else {
					const cur = await nfl.currentInjuries(nflTeam ? "AND team = ?" : "", ...teamArgs);
					w = cur.week;
					reportRows = cur.rows;
					published = cur.published;
				}
				if (!w) return ok({ note: "No injury reports published for this season yet." });
				const maps = await nfl.idMaps();
				const owned = lc.ownership();
				const fmtRow = (r: Row) => {
					const sid = maps.byGsis.get(String(r.gsis_id));
					return {
						player: label(lc, sid, r),
						...(r.week !== w ? { report_week: r.week } : {}),
						...(nflTeam ? { league_status: ownerOf(lc, owned, sid) } : {}),
						game_status: (r.report_status as string) || null,
						injury: (r.report_injury as string) || (r.practice_injury as string) || null,
						practice: (r.practice_status as string) || null,
					};
				};
				const note =
					"game_status is the final designation (empty until the team's last report of the week). " +
					(reportRows.some((r) => r.week !== w) ? `report_week marks teams that haven't posted their week ${w} report yet.` : "");
				if (nflTeam) {
					return ok({ as_of: await asOf(lc, ["injury_report"], { teams: [nflTeam] }), week: w, team: nflTeam, report: await resolveAvailable(lc, reportRows.map(fmtRow) as Row[], (_r, i) => maps.byGsis.get(String(reportRows[i]!.gsis_id))), note });
				}
				const roster = lc.findRoster(q);
				const mine = new Set(roster.players ?? []);
				const onReport = reportRows.filter((r) => mine.has(maps.byGsis.get(String(r.gsis_id)) ?? ""));
				const reported = new Set(onReport.map((r) => maps.byGsis.get(String(r.gsis_id))));
				const sleeperOnly = [...mine]
					.filter((id) => !reported.has(id))
					.map((id) => lc.players.get(id))
					.filter((p) => p?.injury)
					.map((p) => fmt(p!));
				// Teams missing from the mirror's current week: read practice status from headlines.
				const playing = published ? await nfl.opponents(w).catch(() => new Map()) : new Map();
				const missing = published
					? [...new Set([...mine].map((id) => lc.players.get(id)?.team).filter((t): t is string => !!t && playing.has(t) && !published!.has(t)))].sort()
					: [];
				const missingSet = new Set(missing);
				const outlooks = await injuryOutlooks(lc, [...mine]);
				const prac = missing.length ? await practiceFromNews([...mine].filter((id) => missingSet.has(lc.players.get(id)?.team ?? "")), 72) : new Map();
				return ok({
					as_of: await asOf(lc, ["injury_report", "injury_tags", ...(prac.size ? (["news"] as const) : [])], { teams: [...mine].map((id) => lc.players.get(id)?.team) }),
					week: w,
					team: lc.team(roster.roster_id).owner,
					report: onReport.map((r) => {
						const sid = maps.byGsis.get(String(r.gsis_id));
						return { ...fmtRow(r), ...(sid && outlooks.get(sid) ? { injury_outlook: outlooks.get(sid) } : {}) };
					}),
					...(sleeperOnly.length ? { flagged_by_sleeper_only: sleeperOnly } : {}),
					...(missing.length
						? {
								not_in_nflverse_yet: {
									teams: missing,
									...(prac.size ? { practice_from_news: [...prac].map(([id, p]) => ({ player: fmt(lc.ref(id)), practice: p.practice, ...(p.day ? { day: p.day } : {}), headline: p.title, source: p.source, ...(p.published_et ? { reported: p.published_et } : {}), age_hours: p.age_hours })) } : {}),
									note: "nflverse updates a few times a day, so these teams may already have posted. practice_from_news is read from headlines.",
								},
							}
						: {}),
					note,
				});
			} catch (e) {
				return fail(e);
			}
		},
	);

	// ------------------------------------------------------------ schedule
	server.registerTool(
		"get_nfl_schedule",
		{
			title: "NFL schedule and lines",
			description:
				"NFL games for a week with kickoff time, Vegas spread and total, implied team totals, scores, which of your players are in each game, and game-time weather for upcoming outdoor games (Open-Meteo forecast at the home stadium: temperature, wind, gusts, precipitation, with flags for wind, rain/snow and cold).",
			inputSchema: z.object({
				week: z.number().int().min(1).max(22).optional().describe("Default: the current week."),
				team: z.string().optional().describe("Only this NFL team's game (e.g. 'KC')."),
			}),
			annotations: READ_ONLY,
		},
		async ({ week, team }) => {
			try {
				const { lc, nfl } = await load();
				const w = week ?? lc.week;
				let games = await nfl.games(w);
				const t = team?.trim().toUpperCase();
				if (t) games = games.filter((g) => sleeperTeam(g.home_team) === t || sleeperTeam(g.away_team) === t);
				if (t && !games.length) {
					const all = await nfl.games(w);
					return ok({ week: w, team: t, games: [], ...(all.length ? { bye: true, note: `${t} is on bye in week ${w}.` } : { note: `No schedule for week ${w} yet.` }) });
				}
				const upcoming = games.filter((g) => typeof g.home_score !== "number");
				const weather = upcoming.length ? await gameWeather(upcoming).catch(() => new Map<string, GameWeather>()) : new Map<string, GameWeather>();
				let mine: Map<string, string[]> = new Map();
				try {
					for (const id of lc.myRoster().players ?? []) {
						const p = lc.players.get(id);
						if (!p?.team) continue;
						mine.set(p.team, [...(mine.get(p.team) ?? []), p.name]);
					}
				} catch {
					mine = new Map();
				}
				return ok({
					as_of: await asOf(lc, ["lines", "weather"], { weatherAt: weatherFetchedAt(weather.values()) }),
					week: w,
					games: games.map((g) => {
						const home = sleeperTeam(g.home_team)!;
						const away = sleeperTeam(g.away_team)!;
						const spread = typeof g.spread_line === "number" ? g.spread_line : null; // + = home favored
						const total = typeof g.total_line === "number" ? g.total_line : null;
						const played = typeof g.home_score === "number" && typeof g.away_score === "number";
						const my = [...(mine.get(away) ?? []), ...(mine.get(home) ?? [])];
						return {
							game: `${away} @ ${home}`,
							kickoff: [g.weekday, g.gameday, g.gametime ? `${g.gametime} ET` : null].filter(Boolean).join(" "),
							...(g.nflverse_kickoff ? { kickoff_moved: `Live time from ESPN; nflverse's schedule still says ${g.nflverse_kickoff} (flex change not mirrored yet).` } : {}),
							...(g.status && g.status !== "scheduled" && !played ? { status: g.status } : {}),
							...(spread != null ? { line: spread === 0 ? "PK" : spread > 0 ? `${home} -${spread}` : `${away} -${-spread}` } : {}),
							...(total != null ? { total } : {}),
							...(spread != null && total != null
								? { implied: { [away]: round((total - spread) / 2, 1), [home]: round((total + spread) / 2, 1) } }
								: {}),
							...(played ? { score: `${away} ${g.away_score} - ${home} ${g.home_score}` } : {}),
							...(my.length ? { my_players: my } : {}),
							...(() => {
								const wx = weather.get(home);
								if (!wx || played) return {};
								const { game: _g, kickoff_et: _k, fetched_ms: _f, ...rest } = wx;
								return { weather: rest };
							})(),
						};
					}),
				});
			} catch (e) {
				return fail(e);
			}
		},
	);

	// ------------------------------------------------------------ defense vs position
	server.registerTool(
		"get_defense_vs_position",
		{
			title: "Points allowed by position",
			description:
				"How many fantasy points (this league's scoring) each NFL defense allows per game to QBs, RBs, WRs and TEs, with ranks (1 = allows the most = best matchup). " +
				"Use for start/sit and streaming. Built from nflverse box scores.",
			inputSchema: z.object({
				position: z.enum(["QB", "RB", "WR", "TE"]).optional().describe("One position, sorted best matchup first. Omit for every team's rank at all four."),
				weeks: z.number().int().min(1).max(18).optional().describe("Only the most recent N weeks (default: whole season)."),
				team: z.string().optional().describe("Only this defense (e.g. 'MIA')."),
			}),
			annotations: READ_ONLY,
		},
		async ({ position, weeks, team }) => {
			try {
				const { lc, nfl } = await load();
				const latest = await nfl.latestWeek();
				if (!latest) return ok({ note: "No nflverse stats for this season yet." });
				const from = weeks ? Math.max(1, latest - weeks + 1) : 1;
				const allowed = await nfl.pointsAllowed(lc.league.scoring_settings, from, latest);
				const t = team?.trim().toUpperCase();
				const defs = [...allowed.keys()].filter((d) => !t || d === t);
				if (position) {
					const rows = defs
						.map((d) => ({ defense: d, ...allowed.get(d)!.get(position) }))
						.filter((r) => r.rank)
						.sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99));
					return ok({ as_of: await asOf(lc, ["stats"]), weeks: `${from}-${latest}`, position, defenses: rows, note: "ppg = league-scored points allowed per game to the position; rank 1 = most allowed." });
				}
				const rows = defs
					.map((d) => {
						const m = allowed.get(d)!;
						const cell = (p: string) => (m.get(p) ? `${m.get(p)!.rank} (${m.get(p)!.ppg})` : null);
						return { defense: d, QB: cell("QB"), RB: cell("RB"), WR: cell("WR"), TE: cell("TE") };
					})
					.sort((a, b) => a.defense.localeCompare(b.defense));
				return ok({ as_of: await asOf(lc, ["stats"]), weeks: `${from}-${latest}`, defenses: rows, note: "Each cell: rank (ppg allowed). Rank 1 = most points allowed to that position = best matchup." });
			} catch (e) {
				return fail(e);
			}
		},
	);

	// ------------------------------------------------------------ status
	server.registerTool(
		"get_nfl_data_status",
		{
			title: "NFL data freshness",
			description:
				"Data freshness in one place: each nflverse dataset's last check/change and any sync errors, the latest week with stats, when Sleeper's players cache (injury tags), projections and ADP were fetched, the FantasyPros rankings date, and which teams have posted this week's injury report.",
			inputSchema: z.object({}),
			annotations: READ_ONLY,
		},
		async () => {
			try {
				const { lc, nfl } = await load();
				const [status, latest] = await Promise.all([nfl.status(), nfl.latestWeek()]);
				// Freshness of the Sleeper-side caches, which aren't part of the nflverse sync.
				await weekPool(env.PLAYERS, lc.league, lc.season, lc.week, lc.seasonType).catch(() => []);
				if (isDynasty(lc.league)) await dynastyAdp(env.PLAYERS, lc.league).catch(() => ({}));
				const ecrRow = (await nfl.ecrDate().catch(() => null)) ?? null;
				const reports = await nfl.currentInjuries("AND 0").catch(() => null);
				const allTeams = new Set([...(await nfl.opponents(lc.week).catch(() => new Map())).keys()]);
				const failing = status.filter((r) => r.last_error).map((r) => r.dataset);
				return ok({
					checked_at: new Date().toISOString(),
					latest_stats_week: latest,
					...(failing.length ? { failing } : { healthy: true }),
					sleeper: {
						players_cache: lc.players.updated,
						projections_week: lc.week,
						projections_fetched_at: poolFetchedAt.get(`${lc.season}:${lc.week}`) ?? null,
						...(isDynasty(lc.league) ? { dynasty_adp_fetched_at: adpFetchedAt } : {}),
						note: "Players cache (injury tags) refreshes daily at 09:17 UTC; projections are cached up to 6 hours, ADP 12 hours.",
					},
					...(ecrRow
						? {
								fantasypros: {
									scraped: ecrRow,
									weekly_ranks_current: !weeklyStale(ecrRow),
									...(() => {
										const days = Math.floor((Date.now() - Date.parse(ecrRow)) / 86_400_000);
										return days > 7
											? { stale_days: days, warning: `The FantasyPros scrape is ${days} days old although the file keeps updating upstream, so DynastyProcess's scrape looks stuck. Weekly ranks are hidden and rest-of-season ranks are out of date.` }
											: {};
									})(),
									note: "Weekly ranks are hidden once a new NFL week starts until FantasyPros publishes the next scrape.",
								},
							}
						: {}),
					...(reports?.week
						? { injury_reports: { week: reports.week, posted: reports.published.size, not_posted: [...allTeams].filter((t) => !reports.published.has(t)).sort() } }
						: {}),
					espn_status_feed: (await feedSummary(nfl.db)) ?? "not synced yet (hourly at :23; the first run records a baseline)",
					datasets: status,
					refresh: "hourly; files are only downloaded when they change upstream. A failing dataset keeps its last good data.",
				});
			} catch (e) {
				return fail(e);
			}
		},
	);
}

/** Per-week red-zone fields for a player row (position-appropriate, zeros dropped). */
function redZone(p: Row, pos: string): Row {
	const out: Row = {};
	const put = (k: string, v: number) => {
		if (v) out[k] = v;
	};
	if (pos === "QB") {
		put("rz_att", num(p, "rz_pass_att"));
		put("rz_car", num(p, "rz_carries"));
		return out;
	}
	put("rz_tgt", num(p, "rz_targets"));
	put("ez_tgt", num(p, "ez_targets"));
	put("deep_tgt", num(p, "deep_targets"));
	put("rz_car", num(p, "rz_carries"));
	put("gl_car", num(p, "i5_carries"));
	return out;
}

/** Window totals plus team shares for the per_game block. */
function redZoneTotals(rows: Row[], pos: string, games: number): Row {
	const sum = (k: string) => rows.reduce((a, r) => a + num(r, k), 0);
	const share = (k: string) => {
		const xs = rows.map((r) => r[k]).filter((v): v is number => typeof v === "number");
		return xs.length ? pct(avg(xs)) : undefined;
	};
	if (pos === "QB") return { rz_att: round(sum("rz_pass_att") / games, 1), rz_car: round(sum("rz_carries") / games, 1) };
	const out: Row = {
		rz_tgt: round(sum("rz_targets") / games, 1),
		ez_tgt: round(sum("ez_targets") / games, 1),
		deep_tgt: round(sum("deep_targets") / games, 1),
	};
	const tShare = share("rz_target_share");
	if (tShare != null && sum("rz_targets")) out.rz_tgt_share = tShare;
	if (pos === "RB" || sum("rz_carries")) {
		out.rz_car = round(sum("rz_carries") / games, 1);
		out.gl_car = round(sum("i5_carries") / games, 1);
		const cShare = share("rz_carry_share");
		if (cShare != null && sum("rz_carries")) out.rz_car_share = cShare;
	}
	return out;
}

/** Next Gen Stats averaged over the weeks a player qualified. */
function nextGen(rows: Row[], pos: string): Row {
	const m = (k: string, digits = 1) => round(avg(rows.map((r) => num(r, k))), digits);
	const base = { weeks: rows.length };
	if (pos === "QB") {
		return { ...base, cpoe: m("cpoe"), time_to_throw: m("avg_time_to_throw", 2), aggressiveness: m("aggressiveness"), adot: m("avg_intended_air_yards"), air_to_sticks: m("avg_air_yards_to_sticks") };
	}
	if (pos === "RB") {
		return { ...base, ryoe_per_att: m("ryoe_per_att", 2), rush_pct_over_expected: pct(m("rush_pct_over_expected", 3)), eight_box_pct: m("eight_box_pct"), time_to_los: m("avg_time_to_los", 2), efficiency: m("efficiency", 2) };
	}
	return { ...base, separation: m("avg_separation", 2), cushion: m("avg_cushion", 2), adot: m("avg_intended_air_yards"), share_of_team_air_yards: m("share_of_intended_air_yards"), yac_over_expected: m("avg_yac_above_expectation", 2), catch_pct: m("catch_percentage") };
}

