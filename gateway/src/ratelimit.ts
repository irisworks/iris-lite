// Rate limits for the public gateway. A sliding log per key: every hit is remembered for as long as the longest
// window, so "5 per minute and 10 per day" is exact, not approximate. State is plain data so the Durable Object
// can save it and survive a restart.
export interface Rule {
	limit: number;
	windowMs: number;
}
export type Verdict = { ok: true } | { ok: false; retryAfterSec: number };

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// Creating a bot is the expensive, abusable call, so it is the strictest. Polling for the token is cheap but
// still bounded (the installer polls every 3 seconds, about 20 a minute).
export const CREATE_RULES: Rule[] = [
	{ limit: 5, windowMs: MINUTE },
	{ limit: 10, windowMs: DAY }, // so filling the gateway-wide cap takes at least 20 addresses
];
export const POLL_RULES: Rule[] = [{ limit: 60, windowMs: MINUTE }];
// One cap for the whole gateway, so a spread-out attack still cannot drain the Iris Bot's allowance.
export const GLOBAL_CREATE_RULES: Rule[] = [{ limit: 200, windowMs: DAY }];

export class RateLimiter {
	#hits = new Map<string, number[]>();

	constructor(
		private readonly now: () => number = Date.now,
		private readonly maxKeys = 10_000,
	) {}

	/** Records one hit against every rule for this key, or refuses without recording if any rule is full. */
	check(key: string, rules: Rule[]): Verdict {
		const now = this.now();
		const longest = Math.max(...rules.map((r) => r.windowMs));
		const stamps = (this.#hits.get(key) ?? []).filter((t) => now - t < longest);
		let wait = 0;
		for (const rule of rules) {
			const inWindow = stamps.filter((t) => now - t < rule.windowMs);
			if (inWindow.length >= rule.limit) {
				// The oldest hit in the window leaves it at oldest + windowMs.
				wait = Math.max(wait, Math.ceil(((inWindow[0] ?? now) + rule.windowMs - now) / 1000));
			}
		}
		if (wait > 0) {
			this.#hits.set(key, stamps);
			return { ok: false, retryAfterSec: wait };
		}
		if (!this.#hits.has(key) && this.#hits.size >= this.maxKeys) this.#prune(now, longest);
		// Still full after pruning: refuse new strangers rather than grow without limit.
		if (!this.#hits.has(key) && this.#hits.size >= this.maxKeys) return { ok: false, retryAfterSec: 60 };
		stamps.push(now);
		this.#hits.set(key, stamps);
		return { ok: true };
	}

	#prune(now: number, windowMs: number): void {
		for (const [key, stamps] of this.#hits) if (stamps.every((t) => now - t >= windowMs)) this.#hits.delete(key);
	}

	export(): Record<string, number[]> {
		return Object.fromEntries(this.#hits);
	}
	import(saved: Record<string, number[]>): void {
		this.#hits = new Map(Object.entries(saved));
	}
}

/** Which rules apply to a request, or none (the Telegram webhook is protected by its secret instead). */
export function limitsFor(method: string, pathname: string): { scope: "create" | "poll"; rules: Rule[] } | undefined {
	if (pathname === "/bot-requests" && method === "POST") return { scope: "create", rules: CREATE_RULES };
	if (pathname.startsWith("/bot-requests/") && method === "GET") return { scope: "poll", rules: POLL_RULES };
	return undefined;
}

/** Applies the per-address rule, then (for creating a bot) the gateway-wide daily cap. */
export function guard(limiter: RateLimiter, method: string, pathname: string, address: string): Verdict {
	const applies = limitsFor(method, pathname);
	if (!applies) return { ok: true };
	const own = limiter.check(`${applies.scope}:${address}`, applies.rules);
	if (!own.ok) return own;
	if (applies.scope === "create") return limiter.check("global:create", GLOBAL_CREATE_RULES);
	return { ok: true };
}
