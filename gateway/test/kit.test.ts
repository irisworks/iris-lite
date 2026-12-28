import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { DEPLOY_URL, kitHeaders, kitPage } from "../src/kit";

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

async function open(handler: Handler) {
	const dom = new JSDOM(kitPage("NONCE123"), {
		runScripts: "dangerously",
		beforeParse(window) {
			const w = window as unknown as Record<string, unknown>;
			w.fetch = async (url: string, init?: RequestInit) => handler(url, init);
			w.setTimeout = (fn: () => void) => setImmediate(fn);
			if (!window.crypto?.getRandomValues) w.crypto = globalThis.crypto;
		},
	});
	const doc = dom.window.document;
	const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
	return { dom, doc, settle, click: (id: string) => (doc.getElementById(id) as HTMLElement).click(), type: (id: string, v: string) => ((doc.getElementById(id) as HTMLInputElement).value = v) };
}

const created = () => Response.json({ id: "r1", pickupSecret: "sec1", botUsername: "acme_bot", createLink: "https://t.me/newbot/mgr/acme_bot?name=Acme" }, { status: 201 });

describe("Deploy kit page", () => {
	it("is locked down: nonce-only scripts, no outside hosts, no framing", async () => {
		const headers = new Headers(kitHeaders("NONCE123"));
		const csp = headers.get("content-security-policy")!;
		expect(csp).toContain("script-src 'nonce-NONCE123'");
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).toContain("connect-src 'self'");
		expect(headers.get("cache-control")).toBe("no-store");
		const html = kitPage("NONCE123");
		const outside = (html.match(/https?:\/\/[^\s"'<>)]+/g) ?? []).filter((u) => !u.startsWith("https://deploy.workers.cloudflare.com/") && !u.includes("&lt;"));
		expect(outside).toEqual([]);
	});

	it("walks from a name to the five Deploy form values, generating the Iris secrets in the browser", async () => {
		const seen: { url: string; init?: RequestInit }[] = [];
		const page = await open((url, init) => {
			seen.push({ url, init });
			return url === "/bot-requests" ? created() : Response.json({ status: "ready", botToken: "123456:BOTTOKEN" });
		});
		page.type("name", "Acme");
		page.type("user", "acme_bot");
		page.click("go");
		await page.settle();

		expect(JSON.parse(String(seen[0]!.init!.body))).toEqual({ name: "Acme", botUsername: "acme_bot" });
		expect((page.doc.getElementById("tg") as HTMLAnchorElement).href).toBe("https://t.me/newbot/mgr/acme_bot?name=Acme");
		expect((seen[1]!.init!.headers as Record<string, string>).authorization).toBe("Bearer sec1");

		const values = Object.fromEntries([...page.doc.querySelectorAll("#vals .row")].map((row) => [row.querySelector("b")!.textContent!, row.querySelector("code")!.textContent!]));
		expect(Object.keys(values)).toEqual(["IRIS_API_TOKEN", "IRIS_ENCRYPTION_KEY", "TELEGRAM_BOT_TOKEN", "IRIS_MODEL_PROVIDER", "IRIS_MODEL_API_KEY"]);
		expect(values.TELEGRAM_BOT_TOKEN).toBe("123456:BOTTOKEN");
		expect(values.IRIS_API_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(Buffer.from(values.IRIS_ENCRYPTION_KEY!, "base64")).toHaveLength(32);
		expect(values.IRIS_MODEL_PROVIDER).toBe("workers-ai");
		expect((page.doc.getElementById("dep") as HTMLAnchorElement).href).toBe(DEPLOY_URL);
		// the two Iris secrets never travel to the gateway
		expect(JSON.stringify(seen)).not.toContain(values.IRIS_API_TOKEN!);
		expect(JSON.stringify(seen)).not.toContain(values.IRIS_ENCRYPTION_KEY!);
	});

	it("shows the gateway's message in place when a username is taken, and lets the person try again", async () => {
		const page = await open(() => Response.json({ error: "@acme_bot is already taken on Telegram - choose another username" }, { status: 409 }));
		page.type("user", "acme_bot");
		page.click("go");
		await page.settle();
		expect(page.doc.getElementById("e1")!.textContent).toContain("already taken on Telegram");
		expect((page.doc.getElementById("go") as HTMLButtonElement).disabled).toBe(false);
		expect(page.doc.getElementById("s2")!.hidden).toBe(true);
	});

	it("says so when the request expires, and never writes server text as HTML", async () => {
		const page = await open((url) => (url === "/bot-requests" ? created() : Response.json({ error: "x" }, { status: 404 })));
		page.click("go");
		await page.settle();
		expect(page.doc.getElementById("e2")!.textContent).toContain("expired");

		const evil = await open(() => Response.json({ error: "<img src=x onerror=alert(1)>" }, { status: 400 }));
		evil.click("go");
		await evil.settle();
		expect(evil.doc.querySelector("#e1 img")).toBeNull();
		expect(evil.doc.getElementById("e1")!.textContent).toContain("<img");
	});
});
