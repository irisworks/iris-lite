import { describe, expect, it } from "vitest";
import { guard, limitsFor, RateLimiter } from "../src/ratelimit";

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

	it("also enforces the hourly cap of 20 per address", () => {
		const c = clock();
		const l = new RateLimiter(c.now);
		for (let i = 0; i < 20; i++) {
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
