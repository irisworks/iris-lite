import { safeEqual } from "./crypto";
import { kitHeaders, kitPage, newNonce } from "./kit";
import { BotHandoff, telegramUsernameTaken, type BotRequest, handoffRoutes } from "./handoff";
import { guard, RateLimiter } from "./ratelimit";
import { ManagerBot } from "./telegram";

// The gateway as a Cloudflare Worker. One Durable Object ("main") holds the bot requests, so they survive restarts
// and every call sees the same state. Telegram calls /telegram/webhook; installers call /bot-requests.
interface StubLike {
	fetch(request: Request): Promise<Response>;
}
interface Env {
	GATEWAY: { idFromName(name: string): unknown; get(id: unknown): StubLike };
	MANAGER_BOT_TOKEN: string;
	MANAGER_BOT_USERNAME: string;
	TELEGRAM_WEBHOOK_SECRET: string;
}
interface StateLike {
	storage: { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> };
}

export class GatewayState {
	readonly #handoff: BotHandoff;
	readonly #limiter = new RateLimiter();
	readonly #ready: Promise<void>;

	constructor(
		private readonly state: StateLike,
		env: Env,
	) {
		this.#handoff = new BotHandoff({
			managerUsername: env.MANAGER_BOT_USERNAME,
			manager: new ManagerBot(env.MANAGER_BOT_TOKEN, (input, init) => fetch(input, init)),
			usernameTaken: telegramUsernameTaken(),
			log: (line) => console.warn(line),
		});
		this.#ready = Promise.all([
			state.storage.get<BotRequest[]>("requests"),
			state.storage.get<Record<string, number[]>>("limits"),
			state.storage.get<number[]>("issued"),
		]).then(([saved, limits, issued]) => {
			if (issued) this.#handoff.importIssued(issued);
			if (saved) this.#handoff.import(saved);
			if (limits) this.#limiter.import(limits);
		});
	}

	async fetch(request: Request): Promise<Response> {
		await this.#ready;
		const { pathname } = new URL(request.url);
		const verdict = guard(this.#limiter, request.method, pathname, request.headers.get("cf-connecting-ip") ?? "unknown");
		if (!verdict.ok) {
			await this.state.storage.put("limits", this.#limiter.export());
			return Response.json({ error: "too many requests, try again later" }, { status: 429, headers: { "retry-after": String(verdict.retryAfterSec) } });
		}
		let response: Response | undefined;
		if (pathname === "/telegram/webhook") {
			const update = (await request.json().catch(() => ({}))) as { managed_bot?: { bot?: { id: number; username?: string }; user?: { id?: number } } };
			if (update.managed_bot?.bot) this.#handoff.onManagedBot(update.managed_bot.bot, update.managed_bot.user?.id);
			response = Response.json({ ok: true });
		} else {
			response = await handoffRoutes(this.#handoff)(request);
		}
		// Started with no await between them, so they are saved together: "issued" must never be saved without its request.
		await Promise.all([
			this.state.storage.put("requests", this.#handoff.export()),
			this.state.storage.put("issued", this.#handoff.exportIssued()),
			this.state.storage.put("limits", this.#limiter.export()),
		]);
		return response ?? Response.json({ error: "not_found" }, { status: 404 });
	}
}

// /setup on a customer's own Worker asks for a bot from the browser, so these routes answer other origins. No cookies are involved.
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type", "access-control-expose-headers": "retry-after" };

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (pathname === "/health") return Response.json({ ok: true, gateway: "iris" });
		if ((pathname === "/" || pathname === "/kit") && request.method === "GET") {
			const nonce = newNonce();
			return new Response(kitPage(nonce), { headers: kitHeaders(nonce) });
		}
		if (pathname === "/telegram/webhook" && request.method === "POST") {
			if (!safeEqual(request.headers.get("x-telegram-bot-api-secret-token") ?? "", env.TELEGRAM_WEBHOOK_SECRET)) return Response.json({ error: "unauthorized" }, { status: 401 });
		} else if (!(pathname === "/bot-requests" || pathname.startsWith("/bot-requests/"))) {
			return Response.json({ error: "not_found" }, { status: 404 });
		}
		const forBots = pathname !== "/telegram/webhook";
		if (forBots && request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
		const response = await env.GATEWAY.get(env.GATEWAY.idFromName("main")).fetch(request);
		if (!forBots) return response;
		const open = new Response(response.body, response);
		for (const [name, value] of Object.entries(CORS)) open.headers.set(name, value);
		return open;
	},
};
