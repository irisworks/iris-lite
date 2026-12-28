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
	// Polls have their own table, so they can neither crowd out creates nor be saved.
	#polls = new Map<string, number[]>();

	constructor(
		private readonly now: () => number = Date.now,
		private readonly maxKeys = 5_000, // keeps the saved state well under a Durable Object's 2 MB per value
	) {}

	/** Records one hit against every rule for this key, or refuses without recording if any rule is full. */
	check(key: string, rules: Rule[]): Verdict {
		const now = this.now();
		const hits = key.startsWith("poll:") ? this.#polls : this.#hits;
		const longest = Math.max(...rules.map((r) => r.windowMs));
		const stamps = (hits.get(key) ?? []).filter((t) => now - t < longest);
		const wait = waitFor(stamps, rules, now);
		if (wait > 0) {
			hits.set(key, stamps);
			return { ok: false, retryAfterSec: wait };
		}
		if (!hits.has(key) && hits.size >= this.maxKeys) this.#prune(hits, now, longest);
		// Still full after pruning: refuse new strangers rather than grow without limit.
		if (!hits.has(key) && hits.size >= this.maxKeys) return { ok: false, retryAfterSec: 60 };
		stamps.push(now);
		hits.set(key, stamps);
		return { ok: true };
	}

	/** What `check` would say, without recording anything. */
	peek(key: string, rules: Rule[]): Verdict {
		const wait = waitFor(this.#hits.get(key) ?? [], rules, this.now());
		return wait > 0 ? { ok: false, retryAfterSec: wait } : { ok: true };
	}

	#prune(hits: Map<string, number[]>, now: number, windowMs: number): void {
		for (const [key, stamps] of hits) if (stamps.every((t) => now - t >= windowMs)) hits.delete(key);
	}

	/** Creates only: poll counts last a minute, and saving them is what would outgrow the storage value. */
	export(): Record<string, number[]> {
		return Object.fromEntries(this.#hits);
	}
	import(saved: Record<string, number[]>): void {
		// An older save may still hold poll counts.
		this.#hits = new Map(Object.entries(saved).filter(([key]) => !key.startsWith("poll:")));
	}
}

/** Seconds until every rule has room again, or 0. */
function waitFor(stamps: number[], rules: Rule[], now: number): number {
	let wait = 0;
	for (const rule of rules) {
		const inWindow = stamps.filter((t) => now - t < rule.windowMs);
		// The oldest hit in the window leaves it at oldest + windowMs.
		if (inWindow.length >= rule.limit) wait = Math.max(wait, Math.ceil(((inWindow[0] ?? now) + rule.windowMs - now) / 1000));
	}
	return wait;
}

/** One IPv6 customer usually holds a whole /64, so that is what is limited. IPv4 addresses are used as they are. */
export function limitAddress(address: string): string {
	if (!address.includes(":") || address.includes(".")) return address;
	const [head = "", tail] = address.toLowerCase().split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
	return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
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
	if (applies.scope === "create") {
		const room = limiter.peek("global:create", GLOBAL_CREATE_RULES);
		if (!room.ok) return room;
	}
	const own = limiter.check(`${applies.scope}:${limitAddress(address)}`, applies.rules);
	if (!own.ok) return own;
	if (applies.scope === "create") return limiter.check("global:create", GLOBAL_CREATE_RULES);
	return { ok: true };
}
