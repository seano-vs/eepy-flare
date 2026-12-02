import { localhostAllowedHostnames, localhostAllowedOrigins } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { authMode, oauthProviderFor } from "./auth";
import { syncAll } from "./nflverse/sync";
import { syncLiveGames } from "./nflverse/live";
import { loadPlayers, refreshPlayers } from "./players";
import { allSetups, callerFor, envConfigured, envFor, withLeague } from "./setup";
import { LeagueContext } from "./league";
import { saveSnapshot } from "./changes";
import { recordReports } from "./asof";
import { syncStatuses } from "./status-feed";
import { syncInjuryHistory } from "./injuries/sync";
import { sleeper } from "./sleeper";
import { SERVER_NAME, SERVER_VERSION, createServer } from "./tools";

// Stateless Streamable HTTP: a fresh MCP server per request, no Durable Object. The caller's
// league comes from the server vars, else their saved setup (src/setup.ts).
async function mcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const caller = callerFor(env, (ctx as ExecutionContext<unknown>).props);
	const resolved = await envFor(env, caller);
	return createMcpHandler(() => createServer(resolved.env, { caller, baseEnv: env, source: resolved.source }), mcpOptions(env, new URL(request.url)))(request, env, ctx);
}

/** Every league to snapshot hourly: the server vars' league and each saved setup's (deduplicated). */
async function leagueEnvs(env: Env): Promise<Env[]> {
	const out = new Map<string, Env>();
	if (envConfigured(env)) out.set(String(env.SLEEPER_LEAGUE_ID).trim(), env);
	for (const s of await allSetups(env.PLAYERS).catch(() => [])) if (!out.has(s.league_id)) out.set(s.league_id, withLeague(env, s.league_id, s.user_id));
	return [...out.values()];
}

function site(request: Request, env: Env): Response {
	const url = new URL(request.url);
	if (url.pathname === "/" || url.pathname === "/health") {
		return Response.json({ name: SERVER_NAME, version: SERVER_VERSION, mcp: `${url.origin}/mcp`, auth: authMode(env) });
	}
	return new Response("Not found", { status: 404 });
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		if (authMode(env) === "github") {
			// Phase 2: OAuth 2.1 (GitHub login, allowlisted) in front of /mcp.
			return oauthProviderFor(new URL(request.url).origin, mcp, site).fetch(request, env, ctx);
		}
		if (new URL(request.url).pathname === "/mcp") return mcp(request, env, ctx);
		return site(request, env);
	},

	async scheduled(controller, env, ctx): Promise<void> {
		if (controller.cron === INJURY_CRON) {
			// Injury history on its own run (own CPU/memory budget): one season per run, 2013 onward,
			// then the current season every 6 hours. Unfinished attempts are recorded and reported.
			if (!env.NFL_DB) return;
			ctx.waitUntil(
				(async () => {
					const st = await sleeper.state();
					const r = await syncInjuryHistory(env.NFL_DB, Number(st.league_season ?? st.season));
					if (r) console.log(`injury history ${r.season}: ${r.episodes} episodes, ${r.listings} listings`);
				})(),
			);
			return;
		}
		if (controller.cron === PLAYERS_CRON) {
			// Daily: Sleeper asks for at most one /players/nfl fetch per day.
			ctx.waitUntil(
				refreshPlayers(env.PLAYERS).then(
					(r) => console.log(`players cache refreshed: ${r.count} players at ${r.updated}`),
					(e) => {
						console.error("players cache refresh failed", e);
						throw e;
					},
				),
			);
			return;
		}
		// Hourly: mirror nflverse datasets into D1 (only changed files are downloaded).
		// Then snapshot rostered players' tags, reports and projections for get_changes.
		// A sync failure still fails the run (visible in the dashboard), after the snapshot is taken.
		ctx.waitUntil(
			(async () => {
				const sync = await syncNflverse(env).then(
					() => null,
					(e: unknown) => e,
				);
				// Per-league snapshots for get_changes, one per configured league.
				for (const le of await leagueEnvs(env)) {
					await LeagueContext.load(le)
						.then((lc) => Promise.all([saveSnapshot(lc), recordReports(lc)]))
						.catch((e) => console.error(`snapshot failed for league ${le.SLEEPER_LEAGUE_ID}`, e));
				}
				// League-wide status changes from ESPN's injury feed (get_status_changes): NFL-wide, once.
				if (env.NFL_DB) {
					await loadPlayers(env.PLAYERS)
						.then((players) => syncStatuses(env.NFL_DB, players))
						.then(
							(r) => console.log(`status feed: ${r.entries} entries, ${r.changes} changes${r.baseline ? " (baseline)" : ""}`),
							(e) => console.error("status feed failed", e),
						);
				}
				if (sync) throw sync;
			})(),
		);
	},
} satisfies ExportedHandler<Env>;

/** Must match the first cron in wrangler.jsonc. */
const PLAYERS_CRON = "17 9 * * *";
/** Must match the injury-history cron in wrangler.jsonc. */
const INJURY_CRON = "41 * * * *";

async function syncNflverse(env: Env): Promise<void> {
	if (!env.NFL_DB) {
		console.warn("nflverse sync skipped: NFL_DB binding not configured");
		return;
	}
	const state = await sleeper.state();
	const results = await syncAll(env.NFL_DB, state.league_season ?? state.season);
	for (const r of results) {
		if (r.status === "error") console.error(`nflverse ${r.dataset}: ${r.error}`);
		else if (r.status === "updated") console.log(`nflverse ${r.dataset}: ${r.rows} rows, ${r.chunks_changed} chunks rewritten (${r.rows_written} rows)`);
	}
	// Live kickoff times (NFL flex changes) and finals from ESPN, last week through 3 weeks out.
	const week = Number(state.week ?? 0);
	if (week >= 1) {
		const live = await syncLiveGames(env.NFL_DB, String(state.league_season ?? state.season), [week - 1, week, week + 1, week + 2, week + 3]).catch((e: unknown) => {
			console.error("live games sync failed", e);
			return null;
		});
		if (live?.failed.length) console.warn(`live games: weeks ${live.failed.join(", ")} failed`);
		for (const m of live?.moved ?? []) console.log(`kickoff moved vs nflverse: ${m}`);
	}
	if (results.some((r) => r.status === "error")) throw new Error("nflverse sync had errors");
}

// Browser-based MCP clients we accept an Origin header from, in addition to
// localhost (MCP Inspector) and this Worker's own hostname.
const TRUSTED_CLIENT_ORIGINS = ["claude.ai", "claude.com"];

/**
 * Host/Origin checks (DNS-rebinding protection). workers.dev and localhost work
 * out of the box; a custom domain must be listed in ALLOWED_HOSTNAMES.
 */
function mcpOptions(env: Env, url: URL) {
	const hosts = (env.ALLOWED_HOSTNAMES ?? "")
		.split(",")
		.map((h) => h.trim())
		.filter(Boolean);
	const origins = new Set([...localhostAllowedOrigins(), ...TRUSTED_CLIENT_ORIGINS, ...hosts]);
	if (url.hostname.endsWith(".workers.dev")) origins.add(url.hostname);
	return {
		// Cloudflare only routes this Worker's own hostnames here, so also accepting localhost
		// keeps `wrangler dev` working without weakening the deployed check.
		...(hosts.length ? { allowedHostnames: [...hosts, ...localhostAllowedHostnames()] } : {}),
		allowedOriginHostnames: [...origins],
	};
}
