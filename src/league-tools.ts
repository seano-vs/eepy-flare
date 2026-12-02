// League-level tools: playoff odds, each team's needs, and player news.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { asOf } from "./asof";
import { LeagueContext } from "./league";
import { isUnavailable } from "./nflverse/context";
import { newsLine, playerNews } from "./news";
import { activeIds, loadSeason, runOdds } from "./playoffs";
import { READ_ONLY, fail, fmt, ok } from "./result";
import { optimalLineup, round } from "./scoring";
import { sleeper, type Transaction } from "./sleeper";
import { diffSnapshots, findSnapshot, parseSince, takeSnapshot } from "./changes";
import { eastern, leagueStatuses, waiverStatuses, type WaiverStatus } from "./waivers";
import { OFF_LIST, OFF_LIST_AFTER, SIDELINED, currentStatuses, feedCheckedAt, readChanges } from "./status-feed";
import type { Player } from "./players";

export function registerLeagueTools(server: McpServer, env: Env): void {
	// ------------------------------------------------------------ playoff odds
	server.registerTool(
		"get_playoff_odds",
		{
			title: "Playoff odds",
			description:
				"Standings computed from actual matchup results, plus playoff and bye odds from 5,000 simulations of the remaining regular season. " +
				"Each team's weekly strength is its best projected lineup that week (Sleeper projections, league scoring; byes and absences count) blended with its scoring so far. " +
				"For your team it also shows the odds if you win or lose this week.",
			inputSchema: z.object({}),
			annotations: READ_ONLY,
		},
		async () => {
			try {
				const lc = await LeagueContext.load(env);
				const season = await loadSeason(lc);
				if (!season.schedule.length) return ok({ note: "The regular season is over; no games left to simulate.", standings: standingRows(lc, season) });
				let mine: number | undefined;
				try {
					mine = lc.myRoster().roster_id;
				} catch {
					mine = undefined;
				}
				const sim = runOdds(lc, season, undefined, mine);
				const rows = standingRows(lc, season).map((r) => ({ ...r, ...sim.odds.get(r.roster_id), ...(r.roster_id === mine ? { is_me: true } : {}) }));
				rows.sort((a, b) => (b.playoffs ?? 0) - (a.playoffs ?? 0));
				return ok({
					as_of: await asOf(lc, ["projections", "transactions"]),
					completed_weeks: season.completed,
					simulated_weeks: `${season.weeks[0]}-${season.regEnd}`,
					playoff_teams: Number(lc.league.settings.playoff_teams) || 6,
					teams: rows.map(({ roster_id: _r, ...x }) => x),
					...(sim.focus ? { you_this_week: sim.focus } : {}),
					note:
						"Odds are a model, not a forecast to quote as fact: they inherit Sleeper's projections (which lag injuries and role changes) and use a simple seeding of wins then points for. " +
						"Records here come from matchup results, which can be ahead of Sleeper's displayed record.",
				});
			} catch (e) {
				return fail(e);
			}
		},
	);

	// ------------------------------------------------------------ team needs
	server.registerTool(
		"get_team_needs",
		{
			title: "Team needs",
			description:
				"For each team (or one): weak starting slots vs the league, starters missing in the next two weeks (bye or projected out), QB coverage for QB/superflex slots, FAAB left, and the positions it has been chasing (waiver claims and free-agent adds, last 3 weeks). " +
				"Use it to predict waiver competition and to find trade partners.",
			inputSchema: z.object({ team: z.string().optional().describe("One team (owner/team name, 'me'); default all.") }),
			annotations: READ_ONLY,
		},
		async ({ team }) => {
			try {
				const lc = await LeagueContext.load(env);
				const season = await loadSeason(lc);
				const slots = lc.league.roster_positions.filter((s) => s !== "BN");
				const pools = season.pools.slice(0, 2);
				const qbSlots = slots.filter((s) => s === "QB" || s === "SUPER_FLEX").length;
				const budget = Number(lc.league.settings.waiver_budget) || 100;
				const recentWeeks = [lc.week - 2, lc.week - 1, lc.week].filter((w) => w >= 1);
				const txs = (await Promise.all(recentWeeks.map((w) => sleeper.transactions(lc.config.leagueId, w).catch(() => [])))).flat();

				// League median at each starting slot this week, to call a slot weak.
				const lineups = new Map(lc.rosters.map((r) => [r.roster_id, pools[0] ? optimalLineup(activeIds(r), slots, pools[0]) : null]));
				const medianAt = slots.map((_, i) => {
					const xs = [...lineups.values()].map((l) => l?.starters[i]?.pts ?? 0).sort((a, b) => a - b);
					return xs[Math.floor(xs.length / 2)] ?? 0;
				});

				// Free agents who'd start somewhere this week (unowned, not out), best first.
				const owned = lc.ownership();
				const freeAgents = pools[0]
					? [...pools[0].entries()]
							.filter(([id, e]) => e.pts > 0 && !owned.has(id) && !isUnavailable(lc.players.get(id)))
							.sort((a, b) => b[1].pts - a[1].pts)
							.slice(0, 40)
							.map(([id]) => id)
					: [];

				// Free agent now, or a claim (dropped recently, or his team has kicked off before the main run).
				const holds = await waiverStatuses(lc, freeAgents).catch(() => new Map<string, WaiverStatus>());

				const target = team ? lc.findRoster(team) : undefined;
				const out = lc.rosters
					.filter((r) => !target || r.roster_id === target.roster_id)
					.map((r) => {
						const lineup = lineups.get(r.roster_id);
						// The two starting slots furthest below the league median.
						const gaps = (lineup?.starters ?? [])
							.map((s, i) => ({ slot: s.slot, starter: s.id ? fmt(lc.ref(s.id)) : "(empty)", proj: s.pts, league_median: round(medianAt[i]!, 1), gap: round(medianAt[i]! - s.pts, 1) }))
							.filter((g) => g.gap > 0)
							.sort((a, b) => b.gap - a.gap)
							.slice(0, 2);
						// Best free-agent adds: biggest gain to this week's best lineup.
						const base = lineup?.total ?? 0;
						const adds = pools[0]
							? freeAgents
									.map((id) => ({ id, gain: round(optimalLineup([...activeIds(r), id], slots, pools[0]!).total - base, 1) }))
									.filter((a) => a.gain >= 1)
									.sort((a, b) => b.gain - a.gain)
									.slice(0, 2)
									.map((a) => ({ id: a.id, player: fmt(lc.ref(a.id)), lineup_gain: a.gain }))
							: [];
						const weak = (lineup?.starters ?? [])
							.map((s, i) => ({ s, i }))
							.filter(({ s, i }) => medianAt[i]! > 0 && s.pts < 0.8 * medianAt[i]!)
							.map(({ s, i }) => `${s.slot}: ${s.id ? fmt(lc.ref(s.id)) : "(empty)"} ${s.pts} vs league median ${round(medianAt[i]!, 1)}`);
						// Starters this week who have no projected game next week, and empty slots either week.
						const holes = pools.flatMap((pool, wi) => {
							const week = season.weeks[wi];
							const best = optimalLineup(activeIds(r), slots, pool);
							return best.starters.filter((s) => !s.id || s.pts === 0).map((s) => `week ${week} ${s.slot}: no projected starter`);
						});
						const qbs = pools.map((pool, wi) => ({
							week: season.weeks[wi],
							qbs_playing: activeIds(r).filter((id) => pool.get(id)?.pos === "QB" && (pool.get(id)?.pts ?? 0) > 0).length,
						}));
						// Waiver claims and free-agent adds both show what a team is chasing (completed only).
						const claims = txs.filter((t) => (t.type === "waiver" || t.type === "free_agent") && t.status === "complete" && t.adds && Object.values(t.adds).includes(r.roster_id));
						const chased = new Map<string, number>();
						let maxBid = 0;
						for (const t of claims) {
							for (const [pid, rid] of Object.entries(t.adds ?? {})) {
								if (rid !== r.roster_id) continue;
								const pos = lc.players.get(pid)?.pos ?? "?";
								chased.set(pos, (chased.get(pos) ?? 0) + 1);
							}
							if (t.type === "waiver") maxBid = Math.max(maxBid, t.settings?.waiver_bid ?? 0);
						}
						const st = season.standings.get(r.roster_id);
						return {
							team: lc.team(r.roster_id).owner,
							...(lc.team(r.roster_id).team_name ? { team_name: lc.team(r.roster_id).team_name } : {}),
							...(st ? { record: `${st.wins}-${st.losses}${st.ties ? `-${st.ties}` : ""}` } : {}),
							faab_left: budget - (r.settings.waiver_budget_used ?? 0),
							...(gaps.length ? { top_gaps: gaps } : {}),
							...(adds.length ? { best_available_adds: adds.map((a) => ({ ...a, how: holds.get(a.id)?.status === "on waivers" ? `claim: on waivers until ${holds.get(a.id)!.clears_after}` : "free agent: add now" })).map(({ id: _id, ...rest }) => rest) } : {}),
							...(weak.length ? { weak_slots: weak } : {}),
							...(holes.length ? { lineup_holes: holes } : {}),
							qb_coverage: { slots: qbSlots, by_week: qbs, ...(qbs.some((q) => q.qbs_playing < qbSlots) ? { short: true } : {}) },
							...(chased.size ? { recent_adds_by_position: Object.fromEntries(chased), max_recent_bid: maxBid } : {}),
						};
					});
				return ok({
					as_of: await asOf(lc, ["projections", "transactions"]),
					weeks: season.weeks.slice(0, 2).join(", "),
					teams: out,
					note:
						"top_gaps: the two starting slots furthest below the league median this week. best_available_adds: unowned players who'd add the most to that team's best lineup this week, each marked 'free agent: add now' or 'claim: on waivers until …' (dropped within the clear window, or his team has kicked off and the next main run hasn't happened). " +
						"weak_slots: this week's best projected starter is below 80% of the league median at that slot. Projections are Sleeper's; check news for the players involved.",
				});
			} catch (e) {
				return fail(e);
			}
		},
	);

	// ------------------------------------------------------------ news
	server.registerTool(
		"get_player_news",
		{
			title: "Player news",
			description:
				"Recent news for 1-10 players from the feed the Sleeper app shows (RotoWire, RotoBaller, FantasyPros): headline, source, time and link. " +
				"Headlines move before projections and injury tags, so check here before trusting a projection.",
			inputSchema: z.object({
				players: z.array(z.string()).min(1).max(10).describe("Names or Sleeper ids. 'roster' alone means every player on your roster."),
				days: z.number().int().min(1).max(30).optional().describe("Only items from the last N days (default 7)."),
				limit: z.number().int().min(1).max(10).optional().describe("Items per player (default 3)."),
			}),
			annotations: READ_ONLY,
		},
		async ({ players, days, limit }) => {
			try {
				const lc = await LeagueContext.load(env);
				const ids = players.length === 1 && /^(roster|my roster|mine)$/i.test(players[0]!) ? (lc.myRoster().players ?? []) : players.map((q) => lc.players.resolve(q).id);
				const maxAgeHours = (days ?? 7) * 24;
				const news = await Promise.all(ids.map((id) => playerNews(id, { limit: limit ?? 3, maxAgeHours })));
				return ok({
					as_of: await asOf(lc, ["news"]),
					players: ids.map((id, i) => ({ player: fmt(lc.ref(id)), ...(news[i]!.length ? { news: news[i] } : { news: [], note: `No news in the last ${days ?? 7} days.` }) })),
					note: "Sleeper's news feed is undocumented; items are third-party blurbs with their own sourcing. Check the timestamp before acting on one.",
				});
			} catch (e) {
				return fail(e);
			}
		},
	);

	// ------------------------------------------------------------ manager profiles
	server.registerTool(
		"get_manager_profiles",
		{
			title: "Manager profiles",
			description:
				"How each manager in the league operates this season: trades (count and partners), adds by position split into waiver claims and free-agent pickups, FAAB spent, top and median winning bid, " +
				"losing bids, and when they last made a move. Use it to predict who will bid on a player and who trades.",
			inputSchema: z.object({ team: z.string().optional().describe("One team (owner/team name, 'me'); default all.") }),
			annotations: READ_ONLY,
		},
		async ({ team }) => {
			try {
				const lc = await LeagueContext.load(env);
				const weeks = Array.from({ length: Math.max(1, lc.week) }, (_, i) => i + 1);
				const txs = (await Promise.all(weeks.map((w) => sleeper.transactions(lc.config.leagueId, w).catch(() => [] as Transaction[])))).flat();
				const budget = Number(lc.league.settings.waiver_budget) || 100;
				const target = team ? lc.findRoster(team) : undefined;
				const name = (rid: number) => lc.team(rid).team_name ?? lc.team(rid).owner;
				const profiles = lc.rosters
					.filter((r) => !target || r.roster_id === target.roster_id)
					.map((r) => {
						const rid = r.roster_id;
						const mine = txs.filter((t) => t.roster_ids.includes(rid));
						const done = mine.filter((t) => t.status === "complete");
						const trades = done.filter((t) => t.type === "trade");
						const partners = new Map<string, number>();
						for (const t of trades) for (const o of t.roster_ids) if (o !== rid) partners.set(name(o), (partners.get(name(o)) ?? 0) + 1);
						const claims = { waiver: new Map<string, number>(), free_agent: new Map<string, number>() };
						const wins: number[] = [];
						for (const t of done) {
							if (t.type !== "waiver" && t.type !== "free_agent") continue;
							for (const [pid, to] of Object.entries(t.adds ?? {})) {
								if (to !== rid) continue;
								const pos = lc.players.get(pid)?.pos ?? "?";
								const m = claims[t.type as "waiver" | "free_agent"];
								m.set(pos, (m.get(pos) ?? 0) + 1);
							}
							if (t.type === "waiver") wins.push(t.settings?.waiver_bid ?? 0);
						}
						const lost = mine.filter((t) => t.type === "waiver" && t.status === "failed").map((t) => t.settings?.waiver_bid ?? 0);
						const sorted = [...wins].sort((a, b) => a - b);
						const last = Math.max(0, ...mine.map((t) => t.status_updated ?? t.created));
						return {
							team: lc.team(rid).owner,
							...(lc.team(rid).team_name ? { team_name: lc.team(rid).team_name } : {}),
							trades: trades.length,
							...(partners.size ? { trade_partners: Object.fromEntries([...partners].sort((a, b) => b[1] - a[1])) } : {}),
							waiver_claims_won_by_position: Object.fromEntries(claims.waiver),
							free_agent_adds_by_position: Object.fromEntries(claims.free_agent),
							faab_spent: r.settings.waiver_budget_used ?? 0,
							faab_left: budget - (r.settings.waiver_budget_used ?? 0),
							...(sorted.length ? { top_winning_bid: sorted[sorted.length - 1], median_winning_bid: sorted[Math.floor(sorted.length / 2)] } : {}),
							...(lost.length ? { losing_bids: lost.length, top_losing_bid: Math.max(...lost) } : {}),
							...(last ? { last_move: eastern(last) } : { last_move: "no moves this season" }),
						};
					});
				return ok({ as_of: await asOf(lc, ["transactions"]), season_weeks: `1-${lc.week}`, managers: profiles, note: "From Sleeper transactions this season (completed moves; losing bids are failed claims)." });
			} catch (e) {
				return fail(e);
			}
		},
	);

	// ------------------------------------------------------------ changes since
	server.registerTool(
		"get_changes",
		{
			title: "What changed",
			description:
				"Digest of what changed since a time: new headlines for your players, injury tag / game status / practice changes and projection moves over 2 points (from hourly snapshots), and league transactions. " +
				"Use it at the start of a lineup, waiver or trade check instead of re-pulling everything.",
			inputSchema: z.object({
				since: z.string().optional().describe("'24h' (default), '3d', '90m', or an ISO time."),
				scope: z.enum(["me", "league"]).optional().describe("Player changes for your roster (default) or every rostered player."),
			}),
			annotations: READ_ONLY,
		},
		async ({ since, scope }) => {
			try {
				const lc = await LeagueContext.load(env);
				const sinceMs = parseSince(since);
				const ids = scope === "league" ? [...lc.ownership().keys()] : (lc.myRoster().players ?? []);
				const owned = lc.ownership();
				const [before, now, txs, news] = await Promise.all([
					findSnapshot(env.PLAYERS, sinceMs, lc.config.leagueId, [...owned.keys()]),
					takeSnapshot(lc),
					Promise.all([lc.week - 1, lc.week].filter((w) => w >= 1).map((w) => sleeper.transactions(lc.config.leagueId, w).catch(() => [] as Transaction[]))).then((x) => x.flat()),
					Promise.all((lc.myRoster().players ?? []).map(async (id) => [id, await playerNews(id, { limit: 3, maxAgeHours: Math.ceil((Date.now() - sinceMs) / 3_600_000) })] as const)),
				]);
				const playerChanges = before ? diffSnapshots(before, now, ids) : [];
				const inScope = new Set(ids);
				const espnMoves = env.NFL_DB ? (await readChanges(env.NFL_DB, new Date(sinceMs).toISOString()).catch(() => [])).filter((c) => c.sleeper_id && inScope.has(String(c.sleeper_id))) : [];
				const espnChecked = env.NFL_DB ? await feedCheckedAt(env.NFL_DB) : null;
				const moves = txs
					.filter((t) => t.status === "complete" && (t.status_updated ?? t.created) >= sinceMs)
					.sort((a, b) => (a.status_updated ?? a.created) - (b.status_updated ?? b.created))
					.map((t) => ({
						at: eastern(t.status_updated ?? t.created),
						type: t.type,
						teams: t.roster_ids.map((rid) => lc.team(rid).owner),
						...(t.adds ? { adds: Object.entries(t.adds).map(([pid, rid]) => `${fmt(lc.ref(pid))} -> ${lc.team(rid).owner}`) } : {}),
						...(t.drops ? { drops: Object.entries(t.drops).map(([pid, rid]) => `${fmt(lc.ref(pid))} (${lc.team(rid).owner})`) } : {}),
						...(t.type === "waiver" && t.settings?.waiver_bid != null ? { bid: t.settings.waiver_bid } : {}),
					}));
				return ok({
					as_of: await asOf(lc, ["news", "transactions", "injury_tags", "injury_report"], { teams: ids.map((id) => lc.players.get(id)?.team) }),
					since: eastern(sinceMs),
					...(before ? { compared_with_snapshot: eastern(Date.parse(before.at)) } : { note_snapshots: "No snapshot that old yet (snapshots are hourly, kept 14 days), so status and projection changes are missing." }),
					player_changes: playerChanges.map((c) => ({ player: fmt(lc.ref(c.id)), ...(scope === "league" && owned.has(c.id) ? { team: lc.team(owned.get(c.id)!).owner } : {}), changes: c.changes })),
					headlines: news
						.filter(([, n]) => n.length)
						.map(([id, n]) => ({ player: fmt(lc.ref(id)), news: n.map((x) => newsLine(x)) })),
					espn_status_changes: espnMoves.length
						? espnMoves.map((c) => ({ player: fmt(lc.ref(String(c.sleeper_id))), change: `${c.from_status} -> ${c.to_status}`, at: eastern(Date.parse(String(c.at))), ...(c.comment ? { news: c.comment } : {}), ...(c.to_status === OFF_LIST ? { off_list_check: offListCheck(String(c.from_status), lc.players.get(String(c.sleeper_id))) } : {}) }))
						: espnChecked
							? `none for ${scope === "league" ? "rostered players" : "your players"} since ${eastern(sinceMs)} (feed checked ${eastern(Date.parse(espnChecked))})`
							: "ESPN status feed not synced yet",
					transactions: moves,
					note: "Injury tags come from the daily players cache, so tag changes show up once a day; game status and practice come from nflverse's report mirror; espn_status_changes come from ESPN's injury feed, checked hourly. For status changes on players nobody rosters, use get_status_changes.",
				});
			} catch (e) {
				return fail(e);
			}
		},
	);

	// ------------------------------------------------------------ league-wide status changes
	server.registerTool(
		"get_status_changes",
		{
			title: "Player status changes (all NFL)",
			description:
				"Every NFL player whose injury status changed since a time (Out, Doubtful, Questionable, Injured Reserve, designated to return, Suspension, back to Active, off the list), league-wide, " +
				"from ESPN's injury feed checked hourly. Each change has when it happened, ESPN's blurb, body part and estimated return date, and who has him in this league (owner, free agent, or on waivers until ...). " +
				"When a depth-chart starter is sidelined, `next_up` lists his team's next players at the position with their league status: the waiver angle. Fantasy positions only.",
			inputSchema: z.object({
				since: z.string().optional().describe("'24h' (default), '3d', '90m', or an ISO time. Changes are kept 60 days."),
				scope: z.enum(["all", "rostered", "free_agents", "mine"]).optional().describe("Whose changes: all (default), players on a roster in this league, players nobody rosters, or your roster."),
				position: z.enum(["QB", "RB", "WR", "TE", "K"]).optional(),
				team: z.string().optional().describe("NFL team, e.g. 'SF'."),
				sidelined_only: z.boolean().optional().describe("Only changes to Out, Doubtful, IR or suspended."),
				limit: z.number().int().min(1).max(200).optional().describe("Default 60."),
			}),
			annotations: READ_ONLY,
		},
		async ({ since, scope, position, team, sidelined_only, limit }) => {
			try {
				const lc = await LeagueContext.load(env);
				if (!env.NFL_DB) return fail("The NFL data store (D1 binding NFL_DB) is not configured.");
				const sinceMs = parseSince(since);
				const owned = lc.ownership();
				const mine = new Set(lc.myRoster().players ?? []);
				const t = team?.trim().toUpperCase();
				const all = await readChanges(env.NFL_DB, new Date(sinceMs).toISOString());
				const rows = all
					.filter((c) => !position || c.pos === position)
					.filter((c) => !t || c.team === t)
					.filter((c) => !sidelined_only || SIDELINED.test(String(c.to_status)))
					.filter((c) => {
						const sid = c.sleeper_id ? String(c.sleeper_id) : null;
						if (!scope || scope === "all") return true;
						if (!sid) return scope === "free_agents";
						return scope === "mine" ? mine.has(sid) : scope === "rostered" ? owned.has(sid) : !owned.has(sid);
					})
					.slice(0, limit ?? 60);
				// Backups of sidelined starters, by Sleeper's depth chart, skipping ones who are hurt themselves.
				const behindBy = new Map<number, string[]>();
				rows.forEach((c, i) => {
					const sid = c.sleeper_id ? String(c.sleeper_id) : null;
					const p = sid ? lc.players.get(sid) : undefined;
					if (!p?.team || !SIDELINED.test(String(c.to_status)) || !/[A-Z]1$/.test(p.depth ?? "")) return;
					const behind = lc.players.depthChart(p.team, p.pos).filter((x) => x.id !== sid).slice(0, 5);
					if (behind.length) behindBy.set(i, behind.map((x) => x.id));
				});
				const espnNow = await currentStatuses(env.NFL_DB, [...new Set([...behindBy.values()].flat())]);
				const hurt = (id: string) => SIDELINED.test(espnNow.get(id) ?? "") || /^(IR|Out|PUP|Sus|NA|DNR|COV)/i.test(lc.players.get(id)?.injury ?? "");
				const nextUp = new Map([...behindBy].map(([i, ids]) => [i, ids.filter((id) => !hurt(id)).slice(0, 2)] as const).filter(([, ids]) => ids.length));
				const ids = [...new Set([...rows.map((c) => (c.sleeper_id ? String(c.sleeper_id) : "")).filter(Boolean), ...[...nextUp.values()].flat()])];
				const [status, checked] = await Promise.all([leagueStatuses(lc, ids), feedCheckedAt(env.NFL_DB)]);
				const changes = rows.map((c, i) => {
					const sid = c.sleeper_id ? String(c.sleeper_id) : null;
					return {
						player: sid ? fmt(lc.ref(sid)) : `${c.name} ${c.pos} ${c.team ?? "FA"}`,
						change: `${c.from_status} -> ${c.to_status}`,
						at: eastern(Date.parse(String(c.at))),
						...(c.body ? { injury: [c.side, c.body].filter(Boolean).join(" ") } : {}),
						...(c.return_date ? { est_return: c.return_date } : {}),
						...(c.comment ? { news: c.comment } : {}),
						...(c.to_status === OFF_LIST ? { off_list_check: offListCheck(String(c.from_status), sid ? lc.players.get(sid) : undefined) } : {}),
						league_status: sid ? (status.get(sid) ?? "unknown") : "not matched to a Sleeper player",
						...(sid && mine.has(sid) ? { yours: true } : {}),
						...(nextUp.has(i)
							? { next_up: nextUp.get(i)!.map((id) => `${fmt(lc.ref(id))} (${lc.players.get(id)?.depth ?? "not on depth chart"}${espnNow.has(id) && espnNow.get(id) !== "Active" ? `, ESPN: ${espnNow.get(id)}` : ""}): ${status.get(id) ?? "?"}`) }
							: {}),
					};
				});
				return ok({
					as_of: { now: eastern(Date.now()), status_feed: checked ? `ESPN injury feed, checked ${eastern(Date.parse(checked))}` : "not synced yet (the hourly job fills it; the first run records a baseline)" },
					since: eastern(sinceMs),
					count: changes.length,
					...(all.length > rows.length && !limit ? { matched_before_filters: all.length } : {}),
					changes,
					note:
						"From ESPN's public injury feed (all NFL teams), compared hourly, so 'at' is ESPN's update time or the hour it was first seen. 'Off injury list' = ESPN dropped him from its list for " + OFF_LIST_AFTER + " hourly checks in a row; " +
						"off_list_check says whether Sleeper agrees he's healthy (ESPN drops entries briefly, and leaving IR needs a roster move). " +
						"est_return is ESPN's estimate. Official game status comes from the team's report (get_injury_report); confirm with news before acting.",
				});
			} catch (e) {
				return fail(e);
			}
		},
	);
}

function standingRows(lc: LeagueContext, season: Awaited<ReturnType<typeof loadSeason>>) {
	return [...season.standings.values()].map((s) => ({
		roster_id: s.roster_id,
		team: lc.team(s.roster_id).owner,
		record: `${s.wins}-${s.losses}${s.ties ? `-${s.ties}` : ""}`,
		pf: s.pf,
	}));
}



/**
 * What an "off the list" change means, given Sleeper's view (pure; exported for tests). ESPN
 * dropping an IR player isn't an activation: that takes a roster move, which Sleeper's tag shows.
 */
export function offListCheck(from: string, p: Pick<Player, "injury" | "status"> | undefined): string {
	const sleeperOut = p?.injury && /^(IR|Out|PUP|Sus|NA|DNR|COV|Doubtful)/i.test(p.injury) ? p.injury : p?.status && /Injured Reserve|Suspended|Physically Unable/i.test(p.status) ? p.status : null;
	if (sleeperOut) return `Not confirmed healthy: Sleeper still lists him ${sleeperOut}. Treat it as ESPN dropping the entry until news or a roster move says otherwise.`;
	if (/^(Injured Reserve|Physically Unable|Suspension)/i.test(from)) return "Unconfirmed: leaving IR/PUP/suspension takes a roster move. Sleeper's tag is clear (it updates daily); check news or the team's transactions.";
	return p ? "Sleeper's tag is clear too: likely healthy." : "No Sleeper match to confirm it.";
}
