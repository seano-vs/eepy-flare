// League preferences set on the server (wrangler.jsonc vars), so every client and scheduled
// scan applies them without repeating them in prompts.
//
//   DEFAULT_TRADE_FOCUS  win_now | balanced | long_term (default for find_trades/evaluate_trade)

export type Focus = "win_now" | "balanced" | "long_term";

export interface Prefs {
	focus: Focus;
}

export function readPrefs(env: Env): Prefs {
	const f = ((env as { DEFAULT_TRADE_FOCUS?: string }).DEFAULT_TRADE_FOCUS ?? "").trim();
	return { focus: f === "balanced" || f === "long_term" || f === "win_now" ? f : "balanced" };
}
