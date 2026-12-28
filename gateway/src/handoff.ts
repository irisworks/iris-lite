import { randomBytes, safeEqual } from "./crypto";
import type { ManagerBot } from "./telegram";

/**
 * Hands a new bot's token to whoever asked for the bot, for an installer that runs on the customer's own machine:
 * 1. the installer asks for a bot (`create`) and shows the person the link, 2. the person taps Create in Telegram,
 * 3. Telegram tells us (`onManagedBot`) and we fetch the token, 4. the installer picks it up once (`pickup`).
 * The manager bot's own token never leaves the gateway. The bot token is held in memory only until it is picked up or expires.
 */
export type RequestStatus = "waiting" | "ready" | "failed";

export interface BotRequest {
	id: string;
	botUsername: string;
	name: string;
	secretHash: string;
	status: RequestStatus;
	botToken?: string;
	expiresAt: number;
}

/** Telegram's rule for a bot username: 5 to 32 characters of a-z, 0-9 and underscores, starting with a letter and ending in "bot". */
const BOT_USERNAME = /^[a-z][a-z0-9_]{1,28}bot$/;

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
const urlSafe = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export class BotHandoff {
	readonly #requests = new Map<string, BotRequest>();

	constructor(
		private readonly deps: { managerUsername: string; manager: Pick<ManagerBot, "getManagedBotToken">; usernameTaken?: (username: string) => Promise<boolean>; now?: () => number; ttlMs?: number; maxLive?: number; log?: (line: string) => void },
	) {}

	#now = () => (this.deps.now ?? Date.now)();
	#log = (line: string) => (this.deps.log ?? (() => {}))(line);

	async #taken(username: string): Promise<boolean> {
		try {
			return (await this.deps.usernameTaken?.(username)) === true;
		} catch {
			return false; // can't check: let Telegram decide at the Create box
		}
	}

	#sweep() {
		for (const [id, request] of this.#requests) if (request.expiresAt < this.#now()) this.#requests.delete(id);
	}

	async create(input: { name?: string; botUsername?: string }): Promise<{ ok: true; id: string; pickupSecret: string; botUsername: string; createLink: string } | { ok: false; error: string; status: number }> {
		this.#sweep();
		if (this.#requests.size >= (this.deps.maxLive ?? 500)) return { ok: false, status: 503, error: "the gateway is busy, try again in a few minutes" };
		const name = (input.name ?? "").trim().slice(0, 48) || "Iris";
		const chosen = (input.botUsername ?? "").trim().replace(/^@/, "").toLowerCase();
		if (chosen && !BOT_USERNAME.test(chosen)) return { ok: false, status: 400, error: "bot username must be 5 to 32 characters of a-z, 0-9 and underscores, and end in bot" };
		const pickRandom = () => `iris_${[...randomBytes(6)].map((b) => (b % 36).toString(36)).join("")}_bot`;
		const reserved = (username: string) => [...this.#requests.values()].some((r) => r.botUsername === username);
		let botUsername = chosen || pickRandom();
		if (!chosen) for (let i = 0; i < 5 && (reserved(botUsername) || (await this.#taken(botUsername))); i++) botUsername = pickRandom();
		if (chosen && (reserved(chosen) || (await this.#taken(chosen)))) return { ok: false, status: 409, error: `@${chosen} is already taken on Telegram - choose another username` };

		const pickupSecret = urlSafe(randomBytes(32));
		const request: BotRequest = { id: crypto.randomUUID(), botUsername, name, secretHash: await sha256(pickupSecret), status: "waiting", expiresAt: this.#now() + (this.deps.ttlMs ?? 15 * 60_000) };
		this.#requests.set(request.id, request);
		return { ok: true, id: request.id, pickupSecret, botUsername, createLink: `https://t.me/newbot/${this.deps.managerUsername}/${botUsername}?name=${encodeURIComponent(name)}` };
	}

	/** Everything held right now, so a Durable Object can save it. */
	export(): BotRequest[] {
		this.#sweep();
		return [...this.#requests.values()].map((r) => ({ ...r }));
	}

	import(entries: BotRequest[]): void {
		for (const entry of entries) this.#requests.set(entry.id, { ...entry });
	}

	/** Telegram says someone created a bot. Only a bot we reserved a username for counts; anything else is ignored. */
	async onManagedBot(bot: { id: number; username?: string }): Promise<void> {
		this.#sweep();
		const request = [...this.#requests.values()].find((r) => r.botUsername === bot.username?.toLowerCase() && r.status === "waiting");
		if (!request) return this.#log(`managed_bot for an unknown or finished request (${bot.username ?? "no username"}): ignored`);
		try {
			request.botToken = await this.deps.manager.getManagedBotToken(bot.id);
			request.status = "ready";
		} catch (error) {
			request.status = "failed";
			this.#log(`fetching the token for request ${request.id} failed: ${(error as Error).message}`);
		}
	}

	/** The one pickup. A ready token is returned once and then forgotten. */
	async pickup(id: string, secret: string): Promise<{ code: number; body: { status?: RequestStatus; botToken?: string; error?: string } }> {
		this.#sweep();
		const request = this.#requests.get(id);
		if (!request || !safeEqual(await sha256(secret), request.secretHash)) return { code: 404, body: { error: "unknown or expired request" } };
		if (request.status === "ready") {
			this.#requests.delete(id);
			return { code: 200, body: { status: "ready", botToken: request.botToken } };
		}
		return { code: 200, body: { status: request.status } };
	}
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** `POST /bot-requests` {name?, botUsername?} and `GET /bot-requests/:id` with `Authorization: Bearer <pickupSecret>`. */
export function handoffRoutes(handoff: BotHandoff) {
	return async (request: Request): Promise<Response | undefined> => {
		const { pathname } = new URL(request.url);
		if (pathname === "/bot-requests" && request.method === "POST") {
			const created = await handoff.create((await request.json().catch(() => ({}))) as { name?: string; botUsername?: string });
			return created.ok ? json(201, { id: created.id, pickupSecret: created.pickupSecret, botUsername: created.botUsername, createLink: created.createLink }) : json(created.status, { error: created.error });
		}
		const match = /^\/bot-requests\/([\w-]+)$/.exec(pathname);
		if (match && request.method === "GET") {
			const secret = /^Bearer\s+(.+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
			const { code, body } = await handoff.pickup(match[1]!, secret);
			return json(code, body);
		}
		return undefined;
	};
}

/** Whether a Telegram username is already used by any account, read from Telegram's public t.me page (no token needed). */
export function telegramUsernameTaken(doFetch: typeof fetch = fetch) {
	return async (username: string): Promise<boolean> => {
		const page = await doFetch(`https://t.me/${encodeURIComponent(username)}`, { redirect: "manual" });
		if (page.status !== 200) throw new Error(`t.me answered ${page.status}`);
		return (await page.text()).includes("tgme_page_title");
	};
}
