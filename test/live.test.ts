import { describe, expect, it } from "vitest";
import espn from "./fixtures/espn-scoreboard-2026-w11.json";
import { mergeLive, parseScoreboard } from "../src/nflverse/live";

// nflverse games.csv rows as of Nov 20 2026 (still the pre-flex times for PIT@PHI and JAX@NYG).
const NFLVERSE_W11 = [
	{ game_id: "2026_11_IND_HOU", season: 2026, week: 11, game_type: "REG", gameday: "2026-11-19", weekday: "Thursday", gametime: "20:15", away_team: "IND", home_team: "HOU", away_score: null, home_score: null },
	{ game_id: "2026_11_PIT_PHI", season: 2026, week: 11, game_type: "REG", gameday: "2026-11-22", weekday: "Sunday", gametime: "16:25", away_team: "PIT", home_team: "PHI", away_score: null, home_score: null },
	{ game_id: "2026_11_JAX_NYG", season: 2026, week: 11, game_type: "REG", gameday: "2026-11-22", weekday: "Sunday", gametime: "13:00", away_team: "JAX", home_team: "NYG", away_score: null, home_score: null },
	{ game_id: "2026_11_CIN_WAS", season: 2026, week: 11, game_type: "REG", gameday: "2026-11-23", weekday: "Monday", gametime: "20:15", away_team: "CIN", home_team: "WAS", away_score: null, home_score: null },
	{ game_id: "2026_11_MIN_SF", season: 2026, week: 11, game_type: "REG", gameday: "2026-11-22", weekday: "Sunday", gametime: "20:20", away_team: "MIN", home_team: "SF", away_score: null, home_score: null },
];

describe("ESPN scoreboard (real week 11 feed, Nov 20 2026)", () => {
	const live = parseScoreboard(espn, "2026", 11);
	const find = (a: string, h: string) => live.find((g) => g.away_team === a && g.home_team === h);

	it("parses every game with ET kickoffs", () => {
		expect(live).toHaveLength(13);
		// The flex: PIT @ PHI moved to 1 PM, JAX @ NYG to 4:25.
		expect(find("PIT", "PHI")).toMatchObject({ gameday: "2026-11-22", gametime: "13:00", weekday: "Sunday", status: "scheduled" });
		expect(find("JAX", "NYG")).toMatchObject({ gametime: "16:25" });
		// Thursday night: 01:15Z Friday = 8:15 PM ET Thursday.
		expect(find("IND", "HOU")).toMatchObject({ gameday: "2026-11-19", gametime: "20:15", weekday: "Thursday", status: "final" });
	});

	it("maps ESPN abbreviations to nflverse's", () => {
		expect(find("CIN", "WAS")).toBeTruthy(); // ESPN: WSH
		expect(live.some((g) => g.away_team === "WSH" || g.home_team === "WSH")).toBe(false);
	});

	it("keeps scores only for final games", () => {
		const ind = find("IND", "HOU")!;
		expect(typeof ind.home_score).toBe("number");
		expect(find("PIT", "PHI")!.home_score).toBeNull();
	});

	it("tolerates junk", () => {
		expect(parseScoreboard(null, "2026", 1)).toEqual([]);
		expect(parseScoreboard({ events: [{ date: "nope" }, {}] }, "2026", 1)).toEqual([]);
	});
});

describe("mergeLive", () => {
	const live = parseScoreboard(espn, "2026", 11).map((g) => ({ ...g, checked_at: "2026-11-20T19:00:00Z" }));
	const merged = mergeLive(NFLVERSE_W11, live);
	const g = (id: string) => merged.find((r) => r.game_id === id)!;

	it("takes ESPN's kickoff and records nflverse's when they differ", () => {
		expect(g("2026_11_PIT_PHI")).toMatchObject({ gametime: "13:00", kickoff_source: "espn", nflverse_kickoff: "Sunday 2026-11-22 16:25 ET" });
		expect(g("2026_11_JAX_NYG")).toMatchObject({ gametime: "16:25", nflverse_kickoff: "Sunday 2026-11-22 13:00 ET" });
	});

	it("leaves matching games unflagged", () => {
		expect(g("2026_11_CIN_WAS").nflverse_kickoff).toBeUndefined();
		expect(g("2026_11_MIN_SF").gametime).toBe("20:20");
	});

	it("fills final scores and marks status", () => {
		expect(g("2026_11_IND_HOU")).toMatchObject({ final: true, status: "final" });
		expect(typeof g("2026_11_IND_HOU").home_score).toBe("number");
		expect(g("2026_11_PIT_PHI")).toMatchObject({ final: false, status: "scheduled" });
	});

	it("re-sorts by the live kickoff", () => {
		const order = merged.map((r) => r.game_id);
		expect(order.indexOf("2026_11_PIT_PHI")).toBeLessThan(order.indexOf("2026_11_JAX_NYG"));
	});

	it("without live rows, nflverse stands and scores decide final", () => {
		const m = mergeLive([{ ...NFLVERSE_W11[1]!, home_score: 24, away_score: 20 }, NFLVERSE_W11[2]!], []);
		expect(m[0]).toMatchObject({ final: false, gametime: "13:00" });
		expect(m.find((r) => r.game_id === "2026_11_PIT_PHI")).toMatchObject({ final: true, gametime: "16:25" });
	});

	it("nflverse's final score wins over ESPN's", () => {
		const m = mergeLive([{ ...NFLVERSE_W11[0]!, home_score: 30, away_score: 27 }], live);
		expect(m[0]).toMatchObject({ home_score: 30, away_score: 27, final: true });
	});
});

describe("weekFrame: Thursday's game doesn't make Sunday's teams 'did not play' (Nov 20 2026)", async () => {
	const { weekFrame } = await import("../src/nflverse/stats");
	const games = parseScoreboard(espn, "2026", 11).map((g) => ({ ...g, final: g.status === "final" }));
	// After TNF only IND and HOU have week-11 box scores.
	const f = weekFrame(11, games, ["IND", "HOU"]);
	it("counts week 11 only for teams that have played it", () => {
		expect(f.latestFor("IND")).toBe(11);
		expect(f.latestFor("NYJ")).toBe(10); // Rodgers plays Sunday
		expect(f.latestFor("CIN")).toBe(10); // Chase Brown plays Monday
		expect(f.latestFor("SF")).toBe(10); // Purdy: weeks 8-10, not 9-11 with two games
	});
	it("a team on bye counts the week (shown as a bye, not pending)", () => {
		expect(f.latestFor("SEA")).toBe(11);
		expect(f.pending("SEA")).toBeNull();
		expect(f.latestFor(undefined)).toBe(11);
	});
	it("says why a week isn't counted", () => {
		expect(f.pending("PIT")).toEqual({ week: 11, status: "not played yet", kickoff: "Sun 2026-11-22 13:00 ET" });
		expect(f.pending("IND")).toBeNull();
		// Final per ESPN but box score not in nflverse yet.
		expect(weekFrame(11, games, []).pending("HOU")).toMatchObject({ status: "final, stats not loaded yet" });
	});
	it("nflverse abbreviations map to Sleeper's (WAS stays WAS, LA -> LAR)", () => {
		const g = [{ away_team: "LA", home_team: "WAS", final: true }];
		const w = weekFrame(5, g, ["LA"]);
		expect(w.latestFor("LAR")).toBe(5);
		expect(w.latestFor("WAS")).toBe(4);
	});
});
