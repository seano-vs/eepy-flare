// League-wide status changes from ESPN's injury feed. The fixture is the real feed of Nov 28 2026,
// trimmed to the fields eepy reads.
import { describe, expect, it } from "vitest";
import feed from "./fixtures/espn-injuries-2026-11-28.json";
import { OFF_LIST, OFF_LIST_AFTER, SIDELINED, diffStatuses, missingFromFeed, parseInjuryFeed, type StatusEntry } from "../src/status-feed";
import { offListCheck } from "../src/league-tools";
import { PlayerDb } from "../src/players";
import { compactPlayers } from "../src/compact-players";

describe("parseInjuryFeed (real Nov 28 feed)", () => {
	const all = parseInjuryFeed(feed);
	const by = (name: string) => all.find((e) => e.name === name);

	it("keeps fantasy positions only, one entry per player", () => {
		expect(all).toHaveLength(423);
		expect(new Set(all.map((e) => e.espn_id)).size).toBe(all.length);
		expect(all.every((e) => ["QB", "RB", "WR", "TE", "K"].includes(e.pos))).toBe(true);
		expect(all.filter((e) => e.status === "Out")).toHaveLength(37);
	});

	it("reads ESPN's athlete id from the player link, not the injury id", () => {
		expect(by("Jonathon Brooks")?.espn_id).toBe("4678008");
	});

	it("maps ESPN abbreviations to Sleeper's (WSH -> WAS, PK -> K)", () => {
		expect(by("Treylon Burks")?.team).toBe("WAS");
		expect(by("Chad Ryland")?.pos).toBe("K");
	});

	it("marks IR players designated to return", () => {
		expect(by("Jonathon Brooks")?.status).toBe("Injured Reserve (designated to return)");
	});

	it("keeps return estimates, body part and the blurb", () => {
		const beck = by("Carson Beck")!;
		expect(beck).toMatchObject({ pos: "QB", team: "ARI", status: "Out", return_date: "2026-12-06" });
		expect(beck.comment).toBeTruthy();
		expect(beck.espn_date).toMatch(/^2026-11-/);
	});

	it("tolerates junk", () => {
		expect(parseInjuryFeed(null)).toEqual([]);
		expect(parseInjuryFeed({ injuries: [{ injuries: [{ athlete: {} }] }] })).toEqual([]);
	});
});

describe("matching ESPN athletes to Sleeper players", () => {
	const db = new PlayerDb(
		compactPlayers({
			"1": { full_name: "Carson Beck", position: "QB", team: "ARI" },
			"2": { full_name: "Jonathon Brooks", position: "RB", team: "CAR", espn_id: 4678008 },
			"3": { full_name: "Mike Williams", position: "WR", team: "PIT" },
			"4": { full_name: "Mike Williams", position: "WR", team: "NYJ" },
			"5": { full_name: "Treylon Burks", position: "WR", team: "TEN" },
		}),
	);
	it("by ESPN id when the cache has it", () => {
		expect(db.fromEspn("4678008", "J. Brooks (anything)", null, null)).toBe("2");
	});
	it("by exact name, team and position", () => {
		expect(db.fromEspn("x", "Carson Beck", "ARI", "QB")).toBe("1");
		expect(db.fromEspn("x", "Mike Williams", "NYJ", "WR")).toBe("4");
	});
	it("a unique name and position survives a team change; an ambiguous one doesn't match", () => {
		expect(db.fromEspn("x", "Treylon Burks", "WAS", "WR")).toBe("5");
		expect(db.fromEspn("x", "Mike Williams", "LAC", "WR")).toBeUndefined();
	});
	it("matches across the real feed", () => {
		const parsed = parseInjuryFeed(feed, db);
		expect(parsed.find((e) => e.name === "Carson Beck")?.sleeper_id).toBe("1");
		expect(parsed.find((e) => e.name === "Jonathon Brooks")?.sleeper_id).toBe("2");
	});
});

describe("diffStatuses", () => {
	const e = (id: string, status: string, extra: Partial<StatusEntry> = {}): StatusEntry => ({ espn_id: id, sleeper_id: null, name: `P${id}`, pos: "WR", team: "SF", status, body: null, side: null, return_date: null, comment: null, espn_date: null, ...extra });
	const NOW = "2026-11-28T04:23:00.000Z";
	const LAST = "2026-11-28T03:23:00.000Z";
	const prev = new Map([e("1", "Questionable"), e("2", "Out"), e("3", "Active"), e("4", "Injured Reserve")].map((x) => [x.espn_id, x]));

	it("a first run records a baseline and reports nothing", () => {
		expect(diffStatuses(new Map(), [e("1", "Out")], NOW, null)).toEqual([]);
	});
	it("reports moves, with ESPN's time when it falls after the last check", () => {
		const d = diffStatuses(prev, [e("1", "Out", { espn_date: "2026-11-28T03:50Z" }), e("2", "Out"), e("3", "Active"), e("4", "Injured Reserve")], NOW, LAST);
		expect(d).toEqual([expect.objectContaining({ espn_id: "1", from: "Questionable", to: "Out", at: "2026-11-28T03:50:00.000Z" })]);
	});
	it("uses the check time when ESPN's time is stale or missing", () => {
		const d = diffStatuses(prev, [e("1", "Out", { espn_date: "2026-11-20T00:00Z" }), e("2", "Out"), e("4", "Injured Reserve")], NOW, LAST);
		expect(d.find((x) => x.espn_id === "1")?.at).toBe(NOW);
	});
	it("new players: listed injured is news, listed Active isn't", () => {
		const d = diffStatuses(prev, [e("1", "Questionable"), e("2", "Out"), e("4", "Injured Reserve"), e("5", "Doubtful"), e("6", "Active")], NOW, LAST);
		expect(d.map((x) => `${x.espn_id}:${x.from}->${x.to}`)).toEqual([`5:${OFF_LIST}->Doubtful`]);
	});
	it(`a player missing from one check isn't reported; missing ${OFF_LIST_AFTER} in a row is (an Active one never)`, () => {
		// Terrance Ferguson, Nov 28 2026: season-ending IR, absent from one check.
		expect(diffStatuses(prev, [e("1", "Questionable"), e("4", "Injured Reserve")], NOW, LAST)).toEqual([]);
		expect(missingFromFeed(prev, [e("1", "Questionable"), e("4", "Injured Reserve")]).map((x) => x.espn_id)).toEqual(["2"]);
		const missedOnce = new Map([...prev].map(([k, v]) => [k, k === "2" ? { ...v, missing: 1 } : v]));
		const d = diffStatuses(missedOnce, [e("1", "Questionable"), e("4", "Injured Reserve")], NOW, LAST);
		expect(d.map((x) => `${x.espn_id}:${x.from}->${x.to}`)).toEqual([`2:Out->${OFF_LIST}`]);
	});
	it("a truncated feed doesn't clear everyone", () => {
		const big = new Map(Array.from({ length: 40 }, (_, i) => ({ ...e(String(i), "Out"), missing: 5 })).map((x) => [x.espn_id, x]));
		expect(diffStatuses(big, [e("0", "Out")], NOW, LAST)).toEqual([]);
		expect(missingFromFeed(big, [e("0", "Out")])).toEqual([]);
	});
	it("a player coming back on the list after leaving it", () => {
		const p = new Map([e("1", OFF_LIST), e("2", "Out")].map((x) => [x.espn_id, x]));
		expect(diffStatuses(p, [e("1", "Questionable"), e("2", "Out")], NOW, LAST)).toEqual([expect.objectContaining({ from: OFF_LIST, to: "Questionable" })]);
	});
});

describe("SIDELINED", () => {
	it("covers statuses that take a starter out", () => {
		for (const s of ["Out", "Doubtful", "Injured Reserve", "Injured Reserve (designated to return)", "Suspension"]) expect(SIDELINED.test(s)).toBe(true);
		for (const s of ["Questionable", "Active", OFF_LIST]) expect(SIDELINED.test(s)).toBe(false);
	});
});

describe("offListCheck: 'off the list' isn't 'healthy' for an IR player", () => {
	it("Sleeper still has him on IR (Ferguson)", () => {
		expect(offListCheck("Injured Reserve", { injury: "IR" })).toMatch(/^Not confirmed healthy: Sleeper still lists him IR/);
		expect(offListCheck("Out", { injury: "Out" })).toMatch(/^Not confirmed healthy/);
	});
	it("IR with a clear Sleeper tag is still unconfirmed (activation needs a roster move)", () => {
		expect(offListCheck("Injured Reserve (designated to return)", {})).toMatch(/^Unconfirmed/);
	});
	it("a Questionable player with a clear tag is likely healthy", () => {
		expect(offListCheck("Questionable", {})).toMatch(/likely healthy/);
		expect(offListCheck("Questionable", undefined)).toMatch(/No Sleeper match/);
	});
});
