import { describe, expect, it } from "vitest";
import real from "./fixtures/sleeper-user-leagues-2026.json";
import { callerFor, describeLeague, envConfigured, pickLeague, withLeague } from "../src/setup";
import { readConfig, NotSetUpError } from "../src/league";
import { chooseSnapshotKey } from "../src/changes";

const env = (o: Record<string, unknown>) => o as unknown as Env;

describe("callerFor", () => {
	it("keys a signed-in GitHub user by numeric id", () => {
		expect(callerFor(env({ AUTH_MODE: "github" }), { login: "seano-vs", id: 64788907 })).toEqual({ key: "gh:64788907", label: "GitHub user seano-vs" });
	});
	it("one shared setup without a login", () => {
		expect(callerFor(env({ AUTH_MODE: "none" }), undefined).key).toBe("default");
		expect(callerFor(env({ AUTH_MODE: "none" }), { login: "x", id: 1 }).key).toBe("default");
		expect(callerFor(env({ AUTH_MODE: "github" }), undefined).key).toBe("default");
	});
});

describe("config precedence", () => {
	it("server vars count only with a numeric league id", () => {
		expect(envConfigured(env({ SLEEPER_LEAGUE_ID: "1378157554336559104" }))).toBe(true);
		expect(envConfigured(env({ SLEEPER_LEAGUE_ID: "" }))).toBe(false);
		expect(envConfigured(env({}))).toBe(false);
	});
	it("withLeague fills the ids and keeps bindings and other vars", () => {
		const kv = { marker: 1 };
		const base = env({ PLAYERS: kv, AUTH_MODE: "github" });
		const e = withLeague(base, "123", "456");
		expect(readConfig(e)).toEqual({ leagueId: "123", userId: "456" });
		expect(e.PLAYERS).toBe(kv);
		expect(e.AUTH_MODE).toBe("github");
	});
	it("without a league, tools say to run setup", () => {
		expect(() => readConfig(env({}))).toThrow(NotSetUpError);
		expect(() => readConfig(env({}))).toThrow(/Call the `setup` tool with the user's Sleeper username/);
	});
});

describe("league picker", () => {
	it("describes the real league (Toxic Trash Talkers)", () => {
		const [l] = real.leagues.map(describeLeague);
		expect(l).toEqual({ league_id: "1378157554336559104", name: "Toxic Trash Talkers", season: "2026", teams: 12, format: "dynasty, superflex, PPR" });
	});
	const many = [
		describeLeague({ league_id: "1", name: "Toxic Trash Talkers", season: "2026", total_rosters: 12 }),
		describeLeague({ league_id: "2", name: "Work League", season: "2026", total_rosters: 10, roster_positions: ["QB", "RB"], scoring_settings: { rec: 0.5 } }),
		describeLeague({ league_id: "3", name: "Work League Dynasty", season: "2026", total_rosters: 10, settings: { type: 2 } }),
	];
	it("formats", () => {
		expect(many[1]!.format).toBe("redraft, 1QB, half PPR");
		expect(many[2]!.format).toBe("dynasty, 1QB, standard");
	});
	it("picks by id, exact name, or a unique part of a name", () => {
		expect(pickLeague(many, "3").pick?.league_id).toBe("3");
		expect(pickLeague(many, "work league").pick?.league_id).toBe("2");
		expect(pickLeague(many, "toxic").pick?.league_id).toBe("1");
		expect(pickLeague(many, "DYNASTY").pick?.league_id).toBe("3");
	});
	it("returns the matches when ambiguous or none", () => {
		expect(pickLeague(many, "work").pick).toBeUndefined();
		expect(pickLeague(many, "work").matches.map((l) => l.league_id)).toEqual(["2", "3"]);
		expect(pickLeague(many, "nope")).toEqual({ matches: [] });
	});
});

describe("per-league snapshots", () => {
	const t = (h: string) => Date.parse(`${h}:30:00Z`);
	const mine = ["snap:111:2026-12-01T10", "snap:111:2026-12-01T12", "snap:111:2026-12-02T08"];
	const legacy = ["snap:2026-11-20T10", "snap:2026-11-30T10"];
	it("uses this league's latest at or before the time", () => {
		expect(chooseSnapshotKey(mine, legacy, t("2026-12-01T13"))).toEqual({ key: "snap:111:2026-12-01T12", legacy: false });
	});
	it("falls back to a pre-1.15 key only when this league has none old enough", () => {
		expect(chooseSnapshotKey(mine, legacy, t("2026-11-30T23"))).toEqual({ key: "snap:2026-11-30T10", legacy: true });
	});
	it("else the oldest kept", () => {
		expect(chooseSnapshotKey(mine, [], t("2026-11-01T00"))).toEqual({ key: "snap:111:2026-12-01T10", legacy: false });
		expect(chooseSnapshotKey([], [], t("2026-11-01T00"))).toBeNull();
	});
});
