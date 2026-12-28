import { describe, expect, it } from "vitest";
import { guard, limitAddress, limitsFor, RateLimiter } from "../src/ratelimit";

function clock() {
	let t = 1_000_000;
	return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe("RateLimiter", () => {
	it("allows 5 bot creations a minute per address, then refuses with a wait time", () => {
		const c = clock();
		const l = new RateLimiter(c.now);
		for (let i = 0; i < 5; i++) expect(guard(l, "POST", "/bot-requests", "1.1.1.1")).toEqual({ ok: true });
		const sixth = guard(l, "POST", "/bot-requests", "1.1.1.1");
		expect(sixth).toMatchObject({ ok: false });
		expect((sixth as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(0);
		expect((sixth as { retryAfterSec: number }).retryAfterSec).toBeLessThanOrEqual(60);
	});

	it("lets the same address back in once the minute has passed", () => {
		const c = clock();
		const l = new RateLimiter(c.now);
		for (let i = 0; i < 5; i++) guard(l, "POST", "/bot-requests", "1.1.1.1");
		expect(guard(l, "POST", "/bot-requests", "1.1.1.1").ok).toBe(false);
		c.advance(61_000);
		expect(guard(l, "POST", "/bot-requests", "1.1.1.1").ok).toBe(true);
	});

	it("also enforces the daily cap of 10 per address", () => {
		const c = clock();
		const l = new RateLimiter(c.now);
		for (let i = 0; i < 10; i++) {
			expect(guard(l, "POST", "/bot-requests", "2.2.2.2").ok).toBe(true);
			c.advance(61_000); // stays under the per-minute rule
		}
		const refused = guard(l, "POST", "/bot-requests", "2.2.2.2");
		expect(refused.ok).toBe(false);
		expect((refused as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(60);
	});

	it("keeps addresses apart", () => {
		const l = new RateLimiter(clock().now);
		for (let i = 0; i < 5; i++) guard(l, "POST", "/bot-requests", "1.1.1.1");
		expect(guard(l, "POST", "/bot-requests", "1.1.1.1").ok).toBe(false);
		expect(guard(l, "POST", "/bot-requests", "3.3.3.3").ok).toBe(true);
	});

	it("caps the whole gateway at 200 creations a day, even from many addresses", () => {
		const l = new RateLimiter(clock().now);
		for (let i = 0; i < 200; i++) expect(guard(l, "POST", "/bot-requests", `10.0.${Math.floor(i / 250)}.${i % 250}`).ok).toBe(true);
		expect(guard(l, "POST", "/bot-requests", "9.9.9.9")).toMatchObject({ ok: false });
	});

	it("does not limit the Telegram webhook, and polls more loosely than creates", () => {
		const l = new RateLimiter(clock().now);
		expect(limitsFor("POST", "/telegram/webhook")).toBeUndefined();
		for (let i = 0; i < 500; i++) expect(guard(l, "POST", "/telegram/webhook", "1.1.1.1").ok).toBe(true);
		for (let i = 0; i < 60; i++) expect(guard(l, "GET", "/bot-requests/abc", "1.1.1.1").ok).toBe(true);
		expect(guard(l, "GET", "/bot-requests/abc", "1.1.1.1").ok).toBe(false);
	});

	it("a refused call does not extend the wait", () => {
		const c = clock();
		const l = new RateLimiter(c.now);
		for (let i = 0; i < 5; i++) guard(l, "POST", "/bot-requests", "1.1.1.1");
		for (let i = 0; i < 50; i++) guard(l, "POST", "/bot-requests", "1.1.1.1");
		c.advance(61_000);
		expect(guard(l, "POST", "/bot-requests", "1.1.1.1").ok).toBe(true);
	});

	it("survives a restart through export and import", () => {
		const c = clock();
		const a = new RateLimiter(c.now);
		for (let i = 0; i < 5; i++) guard(a, "POST", "/bot-requests", "1.1.1.1");
		const b = new RateLimiter(c.now);
		b.import(JSON.parse(JSON.stringify(a.export())));
		expect(guard(b, "POST", "/bot-requests", "1.1.1.1").ok).toBe(false);
	});

	it("refuses new addresses instead of growing without limit", () => {
		const l = new RateLimiter(clock().now, 3);
		expect(l.check("a", [{ limit: 5, windowMs: 60_000 }]).ok).toBe(true);
		expect(l.check("b", [{ limit: 5, windowMs: 60_000 }]).ok).toBe(true);
		expect(l.check("c", [{ limit: 5, windowMs: 60_000 }]).ok).toBe(true);
		expect(l.check("d", [{ limit: 5, windowMs: 60_000 }]).ok).toBe(false);
		expect(l.check("a", [{ limit: 5, windowMs: 60_000 }]).ok).toBe(true);
	});
});

describe("limits under load", () => {
	const short = [{ limit: 5, windowMs: 60_000 }];
	const long = [{ limit: 1, windowMs: 86_400_000 }];

	it("keeps a day-long count when a poll makes room", () => {
		const c = clock();
		const l = new RateLimiter(c.now, 2);
		l.check("create:a", long);
		l.check("poll:b", short);
		c.advance(61_000);
		expect(l.check("poll:c", short).ok).toBe(true); // prunes poll:b only
		expect(l.check("create:a", long).ok).toBe(false);
	});

	it("does not save poll counts", () => {
		const l = new RateLimiter(clock().now);
		guard(l, "GET", "/bot-requests/abc", "1.1.1.1");
		guard(l, "POST", "/bot-requests", "1.1.1.1");
		expect(Object.keys(l.export()).sort()).toEqual(["create:1.1.1.1", "global:create"]);
	});

	it("counts one IPv6 /64 as one address", () => {
		expect(limitAddress("2001:db8:1:2:aaaa::1")).toBe(limitAddress("2001:0db8:0001:0002::9"));
		expect(limitAddress("2001:db8::1")).toBe("2001:db8:0:0::/64");
		expect(limitAddress("2001:db8:1:3::1")).not.toBe(limitAddress("2001:db8:1:2::1"));
		expect(limitAddress("1.2.3.4")).toBe("1.2.3.4");
	});
});

describe("once the daily cap is full", () => {
	it("records nothing for new addresses, and polls still work", () => {
		const l = new RateLimiter(clock().now);
		for (let i = 0; i < 200; i++) guard(l, "POST", "/bot-requests", `10.0.0.${i}`);
		expect(guard(l, "POST", "/bot-requests", "9.9.9.9").ok).toBe(false);
		expect(Object.keys(l.export())).not.toContain("create:9.9.9.9");
		expect(guard(l, "GET", "/bot-requests/abc", "9.9.9.9").ok).toBe(true);
	});
});
