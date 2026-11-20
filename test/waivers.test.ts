// Game-start waiver hold. test/fixtures/league-adds-2026-w1-10.json holds this league's real
// completed adds through week 10 (Sleeper transactions: type, time, player's team) and each team's
// 2026 kickoffs (nflverse schedule, Eastern wall time).
import { describe, expect, it } from "vitest";
import fixture from "./fixtures/league-adds-2026-w1-10.json";
import { firstCountedWeek, gameHold, holdStarts, nextMainRun, zonedEpoch, type MainRun, type WeekKickoffs } from "../src/waivers";

const MAIN: MainRun = { weekday: "Wednesday", hour: 7, minute: 5 }; // 10:05 AM ET, this league's run
const et = (iso: string) => {
	const [d, t] = iso.split("T");
	const [y, mo, dd] = d!.split("-").map(Number);
	const [h, mi] = t!.split(":").map(Number);
	return zonedEpoch(y!, mo!, dd!, h!, mi!, "America/New_York");
};
const kicks = (team: string) => ((fixture.kickoffs_et as Record<string, string[]>)[team] ?? []).map(et);

describe("time helpers", () => {
	it("converts Eastern wall time to instants across daylight saving", () => {
		expect(new Date(et("2026-11-08T13:00")).toISOString()).toBe("2026-11-08T18:00:00.000Z"); // EST
		expect(new Date(et("2026-10-25T13:00")).toISOString()).toBe("2026-10-25T17:00:00.000Z"); // EDT
	});
	it("finds the next Wednesday run after a kickoff", () => {
		expect(new Date(nextMainRun(et("2026-11-08T13:00"), MAIN)).toISOString()).toBe("2026-11-11T15:05:00.000Z"); // Sunday -> Wed 10:05 ET
		expect(new Date(nextMainRun(et("2026-11-05T20:15"), MAIN)).toISOString()).toBe("2026-11-11T15:05:00.000Z"); // Thursday -> next Wed
		expect(new Date(nextMainRun(et("2026-11-09T20:15"), MAIN)).toISOString()).toBe("2026-11-11T15:05:00.000Z"); // Monday night -> that Wed
		expect(new Date(nextMainRun(et("2026-10-25T13:00"), MAIN)).toISOString()).toBe("2026-10-28T14:05:00.000Z"); // EDT: 10:05 ET = 14:05Z
	});
});

describe("gameHold rules", () => {
	const sunday = [et("2026-11-08T13:00")];
	it("holds from kickoff until the run, not before or after", () => {
		expect(gameHold(sunday, et("2026-11-08T12:59"), MAIN)).toBeNull();
		expect(gameHold(sunday, et("2026-11-08T13:00"), MAIN)).toEqual({ kickoff: sunday[0], until: et("2026-11-11T10:05") });
		expect(gameHold(sunday, et("2026-11-10T22:00"), MAIN)).not.toBeNull(); // Tuesday night: still held
		expect(gameHold(sunday, et("2026-11-11T10:05"), MAIN)).toBeNull(); // released at the run
	});
	it("leaves a team on bye or not yet playing free", () => {
		expect(gameHold([], et("2026-11-08T16:00"), MAIN)).toBeNull();
		expect(gameHold([et("2026-11-09T20:15")], et("2026-11-08T16:00"), MAIN)).toBeNull(); // MNF team on Sunday
	});
});

describe("matches this league's real transactions (weeks 1-10)", () => {
	const adds = fixture.adds as { type: string; at: number; created: number; team: string; player: string }[];
	it("never holds a player someone actually added as a free agent", () => {
		const fa = adds.filter((a) => a.type === "free_agent");
		expect(fa.length).toBe(70);
		const held = fa.filter((a) => gameHold(kicks(a.team), a.at, MAIN));
		expect(held.map((a) => a.player)).toEqual([]);
	});
	it("counts the claims submitted inside a hold as an independent Python check did (44 of 73)", () => {
		const claims = adds.filter((a) => a.type === "waiver") as { created: number; team: string }[];
		expect(claims.length).toBe(73);
		expect(claims.filter((a) => gameHold(kicks(a.team), a.created, MAIN)).length).toBe(44);
	});
});

describe("bye weeks hold from the week's last kickoff (holdStarts)", () => {
	// Group the fixture's kickoffs into NFL weeks (weeks start Tuesday; week 1 = Sep 8-14 2026).
	const W1 = Date.UTC(2026, 8, 8, 12);
	const weekOf = (t: number) => Math.floor((t - W1) / (7 * 86_400_000)) + 1;
	const schedule: WeekKickoffs[] = [];
	for (const [team, list] of Object.entries(fixture.kickoffs_et as Record<string, string[]>)) {
		for (const iso of list) {
			const k = et(iso);
			const w = weekOf(k);
			let wk = schedule.find((x) => x.week === w);
			if (!wk) schedule.push((wk = { week: w, first: k, last: k, byTeam: new Map() }));
			wk.byTeam.set(team, k);
			wk.first = Math.min(wk.first, k);
			wk.last = Math.max(wk.last, k);
		}
	}
	schedule.sort((a, b) => a.week - b.week);
	const wk = (n: number) => schedule.filter((s) => s.week === n);

	it("uses the team's own kickoff when it plays", () => {
		expect(holdStarts("SEA", wk(10))).toEqual([et("2026-11-15T16:05")]);
	});
	it("uses the week's last kickoff for a bye or a player with no team", () => {
		const w10 = wk(10)[0]!;
		expect(w10.byTeam.has("TB")).toBe(false); // TB's week-10 bye
		expect(holdStarts("TB", wk(10))).toEqual([w10.last]);
		expect(holdStarts(undefined, wk(10))).toEqual([w10.last]);
	});
	it("Tue Nov 17 2026: TB players (week-10 bye, Jalon Daniels) are held until Wednesday's run", () => {
		const w10 = wk(10)[0]!;
		expect(gameHold(holdStarts("TB", wk(10)), et("2026-11-17T12:00"), MAIN)).toEqual({ kickoff: w10.last, until: et("2026-11-18T10:05") });
		expect(gameHold(holdStarts("TB", wk(10)), et("2026-11-18T10:05"), MAIN)).toBeNull();
	});
	it("bye players stay free through Sunday of their bye (Burks Thu Oct 22, Singletary Sun Nov 1)", () => {
		const at = (iso: string, team: string) => gameHold(holdStarts(team, schedule.filter((s) => s.week === weekOf(et(iso)))), et(iso), MAIN);
		expect(at("2026-10-22T21:10", "WAS")).toBeNull();
		expect(at("2026-11-01T17:07", "NYG")).toBeNull();
		// With the week's first kickoff as the anchor both would have read as held: the rule that was rejected.
		const w8 = schedule.find((s) => s.week === 8)!;
		expect(gameHold([w8.first], et("2026-11-01T17:07"), MAIN)).not.toBeNull();
	});
	it("still never holds a player someone actually added as a free agent (weeks 1-10)", () => {
		const adds = (fixture.adds as { type: string; at: number; team: string; player: string }[]).filter((a) => a.type === "free_agent");
		const held = adds.filter((a) => {
			const w = weekOf(a.at);
			return gameHold(holdStarts(a.team || undefined, schedule.filter((s) => s.week === w || s.week === w - 1)), a.at, MAIN);
		});
		expect(held.map((a) => `${a.player} ${a.team} ${new Date(a.at).toISOString()}`)).toEqual([]);
	});
});

describe("firstCountedWeek: the first week a pickup can score", () => {
	const wk11: WeekKickoffs = { week: 11, first: et("2026-11-19T20:15"), last: et("2026-11-23T20:15"), byTeam: new Map([["IND", et("2026-11-19T20:15")], ["PIT", et("2026-11-22T13:00")], ["CIN", et("2026-11-23T20:15")]]) };
	const wk12: WeekKickoffs = { week: 12, first: et("2026-11-26T13:00"), last: et("2026-11-30T20:15"), byTeam: new Map([["IND", et("2026-11-29T13:00")], ["PIT", et("2026-11-26T20:20")]]) };
	const nextRun = nextMainRun(et("2026-11-20T13:53"), MAIN); // Friday -> Wed Nov 25 10:05 ET
	it("a claim placed Friday of week 11 counts from week 12", () => {
		expect(new Date(nextRun).toISOString()).toBe("2026-11-25T15:05:00.000Z");
		expect(firstCountedWeek("IND", [wk11, wk12], nextRun)).toBe(12); // Richardson
		expect(firstCountedWeek(undefined, [wk11, wk12], nextRun)).toBe(12);
	});
	it("a free agent added now counts this week if his game is still ahead", () => {
		expect(firstCountedWeek("PIT", [wk11, wk12], et("2026-11-20T13:53"))).toBe(11);
		expect(firstCountedWeek("CIN", [wk11, wk12], et("2026-11-22T14:00"))).toBe(11); // Sunday, plays Monday
	});
	it("a team on bye that week uses the week's first kickoff", () => {
		expect(firstCountedWeek("SEA", [wk11, wk12], et("2026-11-20T13:53"))).toBe(12);
	});
	it("null when nothing is left in the schedule given", () => {
		expect(firstCountedWeek("IND", [wk11], nextRun)).toBeNull();
	});
});
