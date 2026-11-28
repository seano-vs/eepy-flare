import { localhostAllowedHostnames, localhostAllowedOrigins } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { authMode, oauthProviderFor } from "./auth";
import { syncAll } from "./nflverse/sync";
import { syncLiveGames } from "./nflverse/live";
import { refreshPlayers } from "./players";
import { LeagueContext } from "./league";
import { saveSnapshot } from "./changes";
import { recordReports } from "./asof";
import { syncStatuses } from "./status-feed";
import { syncInjuryHistory } from "./injuries/sync";
import { sleeper } from "./sleeper";
import { SERVER_NAME, SERVER_VERSION, createServer } from "./tools";

// Stateless Streamable HTTP: a fresh MCP server per request, no Durable Object.
function mcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	return createMcpHandler(() => createServer(env), mcpOptions(env, new URL(request.url)))(request, env, ctx);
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
					const lc = await LeagueContext.load(env);
					const r = await syncInjuryHistory(env.NFL_DB, Number(lc.season));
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
				await LeagueContext.load(env)
					.then((lc) =>
						Promise.all([
							saveSnapshot(lc),
							recordReports(lc),
							// League-wide status changes from ESPN's injury feed (get_status_changes).
							env.NFL_DB
								? syncStatuses(env.NFL_DB, lc.players).then(
										(r) => console.log(`status feed: ${r.entries} entries, ${r.changes} changes${r.baseline ? " (baseline)" : ""}`),
										(e) => console.error("status feed failed", e),
									)
								: null,
						]),
					)
					.catch((e) => console.error("snapshot failed", e));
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
