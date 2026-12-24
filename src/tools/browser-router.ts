import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";

export type BrowserName = "cloudflare" | "browser-use";
export type SiteList = Record<string, BrowserName>;

/** A task that has used no browser for this long is over, the same span as the idle stop. */
export const BROWSER_IDLE_MS = 15 * 60_000;

export interface CurrentBrowser {
	browser: BrowserName;
	/** The last site the task named: a later step (a click, a read) usually names none. */
	host?: string;
	at: number;
}

/** What is known before any task has run. Learned entries override these. */
const SEED_SITES: SiteList = { "swiggy.com": "browser-use" };

export interface BrowserRoute {
	/** Cloudflare's browser tool. */
	cloudflare: ToolRegistration;
	/** The same tool on a Browser Use cloud browser. */
	stealth: ToolRegistration;
	stealthConfigured(): Promise<boolean>;
	/** For offering the stronger browser up front: who can be asked, and the sites already asked about. */
	offer: { possible(): Promise<boolean>; asked(): string[]; remember(host: string): void };
	/** Called around every stealth call, to push the idle stop back. */
	touchStealth(): Promise<void>;
	/** The learned site list, shared by all conversations. */
	sites: { read(): Promise<SiteList>; record(host: string, browser: BrowserName): Promise<void> };
	/** The browser this conversation's task is on, so it does not lose its page and login. */
	current: { get(): CurrentBrowser | undefined; set(current: CurrentBrowser): void };
}

function hostOf(text: string | undefined): string | undefined {
	if (!text) return undefined;
	try {
		const host = new URL(text.includes("://") ? text : `https://${text}`).hostname.toLowerCase().replace(/^www\./, "");
		return host.includes(".") ? host : undefined;
	} catch {
		return undefined;
	}
}

/** The host a call is about: the one the agent names, else the first web address in its code. */
export function siteOf(site: string | undefined, code: string): string | undefined {
	return hostOf(site?.trim()) ?? hostOf(/https?:\/\/[^\s"'`\\)]+/.exec(code)?.[0]);
}

/** The entry for a host or the closest parent domain. */
export function listed(sites: SiteList, host: string): BrowserName | undefined {
	for (let name = host; name.includes("."); name = name.slice(name.indexOf(".") + 1)) {
		if (Object.hasOwn(sites, name)) return sites[name];
	}
	return undefined;
}

/** List first; a task already on a browser stays there; otherwise the agent's judgement of the task. */
export function chooseBrowser(known: BrowserName | undefined, current: BrowserName | undefined, task: string | undefined): BrowserName {
	if (known === "browser-use") return known; // the site refuses Cloudflare, so moving is worth losing the page
	return current ?? known ?? (task === "complex" ? "browser-use" : "cloudflare");
}

// shortcut: the step's returned text is all there is to judge, so only Chrome's own error-page lines count; a page
// quoting them still would, and a refusal the code does not return is missed. Read the response status if that bites.
function refused(text: string, host: string): boolean {
	return /HTTP ERROR (403|429)/.test(text) || text.toLowerCase().includes(`access to ${host} was denied`) || text.toLowerCase().includes(`access to www.${host} was denied`);
}

const ROUTING = `
Say how hard the task is in \`task\`: "complex" for logging in, checkout, or many steps on one site; otherwise "simple". Name the website in \`site\`. A site that refuses the basic browser is moved to a stronger one by itself; when told so, open the page again.`;

type OutputPart = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

function withRoutingHints(parameters: ToolRegistration["parameters"]): ToolRegistration["parameters"] {
	const base = (parameters ?? {}) as { properties?: object };
	const hints = obj({ task: opt(oneOf(["simple", "complex"] as const)), site: opt(str()) }) as unknown as { properties: object };
	return { ...base, properties: { ...base.properties, ...hints.properties } } as unknown as ToolRegistration["parameters"];
}

/** One `browser` tool over both browsers. It keeps the name, so the approval checks still see every call. */
export function routedBrowserTool({ cloudflare, stealth, stealthConfigured, offer, touchStealth, sites, current }: BrowserRoute): ToolRegistration {
	return {
		...cloudflare,
		description: `${cloudflare.description}\n${ROUTING}`,
		// The library's own schema (it describes `code`), plus the two routing hints.
		parameters: withRoutingHints(cloudflare.parameters),
		execute: async (args, api, context) => {
			const { code, task, site } = args as { code: string; task?: string; site?: string };
			const run = (tool: ToolRegistration) => tool.execute({ code }, api, context);
			if (!(await stealthConfigured())) {
				const last = await current.get();
				const active = last && Date.now() - last.at < BROWSER_IDLE_MS ? last : undefined;
				const host = siteOf(site, code) ?? active?.host;
				if (host) await current.set({ browser: "cloudflare", host, at: Date.now() });
				// A listed site: ask before trying. Once per site in a conversation, and only where the owner can answer;
				// advisory, so an owner who declines still gets the basic browser on the next call.
				const related = (other: string) => host === other || host!.endsWith(`.${other}`) || other.endsWith(`.${host}`);
				if (host && !offer.asked().some(related) && listed({ ...SEED_SITES, ...(await sites.read()) }, host) === "browser-use" && (await offer.possible())) {
					offer.remember(host);
					const ask = `Not run: ${host} usually blocks this browser. Call browser_setup to send the owner the steps for a stronger one, tell them that, and wait. If they would rather not, run this again.`;
					return { output: [{ type: "text" as const, text: ask }] };
				}
				const result = await run(cloudflare);
				if ("kind" in result && result.kind !== undefined) return result;
				const output = (result as { output?: OutputPart[] }).output ?? [];
				if (!host || !output.some((part) => part.type === "text" && refused(part.text, host))) return result;
				await sites.record(host, "browser-use").catch((error) => console.error("recording browser site", error)); // so the retry after setup goes straight there
				const note = `${host} blocks this browser. Call browser_setup to send the owner the steps for a stronger one, then tell them that.`;
				return { ...result, output: [...output, { type: "text" as const, text: note }] };
			}

			const last = current.get();
			const active = last && Date.now() - last.at < BROWSER_IDLE_MS ? last : undefined;
			const named = siteOf(site, code);
			const host = named ?? active?.host;
			const known = host ? listed({ ...SEED_SITES, ...(await sites.read()) }, host) : undefined;
			const browser = chooseBrowser(known, active?.browser, task);
			current.set({ browser, host, at: Date.now() });
			// Saving what was learned must not throw away the result of a step that has already run.
			const record = (learned: BrowserName) => sites.record(host!, learned).catch((error) => console.error("could not record the site", error));

			if (browser === "browser-use") {
				await touchStealth();
				try {
					return await run(stealth);
				} finally {
					await touchStealth();
				}
			}

			const result = await run(cloudflare);
			if ("kind" in result && result.kind !== undefined) return result; // parked: there is no output to judge yet
			const output = (result as { output?: OutputPart[] }).output ?? [];
			if (!host) return result;
			if (!output.some((part) => part.type === "text" && refused(part.text, host))) {
				// Only a step that opened the site is evidence that it works here.
				if (known === undefined && code.includes("Page.navigate") && !(result as { isError?: boolean }).isError) await record("cloudflare");
				return result;
			}
			await record("browser-use");
			current.set({ browser: "browser-use", host, at: Date.now() });
			// Not re-run here: the step may already have clicked something.
			const note = `${host} refused this browser. Your next browser call uses a stronger one with a fresh page: open the page again.`;
			return { ...result, output: [...output, { type: "text" as const, text: note }] };
		},
	};
}

/** Ends the browser session: a cloud browser bills until it is stopped. */
export function stopBrowserTool(stop: () => Promise<string | void>) {
	return defineTool({
		name: "stop_browser",
		description:
			"Close the browser once the browsing task is finished, to stop it costing money. Open tabs are lost. Do not call it while waiting for the user (an OTP, a choice, an approval) and you still need the page.",
		parameters: obj({}),
		execute: async () => {
			return { output: [{ type: "text", text: (await stop()) ?? "Browser closed." }] };
		},
	});
}

export interface LiveViewDeps {
	/** True only in the owner's private Telegram chat: the link controls the browser and its logins. */
	canSend(): Promise<boolean>;
	/** The link to this conversation's open cloud browser, if there is one. */
	liveUrl(): Promise<string | undefined>;
	send(text: string): Promise<boolean>;
}

/** Hands the browser to the owner for an OTP, password or CAPTCHA. The link never reaches the model. */
export function browserLiveViewTool({ canSend, liveUrl, send }: LiveViewDeps) {
	return defineTool({
		name: "browser_live_view",
		description:
			"Send the owner a link to watch and control the open browser, for an OTP, a password, a CAPTCHA or anything they should do themselves. Then wait for them to say they are done; do not stop the browser meanwhile.",
		parameters: obj({}),
		execute: async () => {
			const say = (text: string) => ({ output: [{ type: "text" as const, text }] });
			if (!(await canSend())) return say("A live link can only be sent in the owner's private Telegram chat.");
			const url = await liveUrl();
			if (!url) return say("There is no live link: it needs an open Browser Use browser.");
			const sent = await send(`Your browser, open for 15 minutes. Anyone with this link controls it, so do not share it.\n${url}`);
			return say(sent ? "Sent the owner the link. Wait for them to say they are done." : "Telegram did not accept the message.");
		},
	});
}

export interface BrowserSetupDeps {
	/** True only in the owner's private Telegram chat: the link lets whoever opens it set the key. */
	canSend(): Promise<boolean>;
	link(): Promise<string | undefined>;
	send(text: string): Promise<boolean>;
}

/** Sends the owner the page that turns on (or off) the stronger browser. The link never reaches the model. */
export async function sendBrowserSetupLink({ canSend, link, send }: BrowserSetupDeps): Promise<string> {
	if (!(await canSend())) return "The setup link can only be sent in the owner's private Telegram chat. Send /browser there.";
	const url = await link();
	if (!url) return "There is no setup link before Telegram is set up. Use PUT /config/browser instead.";
	const sent = await send(`Set up a stronger browser here (works once, for 10 minutes):\n${url}`);
	return sent ? "Sent the owner the setup link." : "Telegram did not accept the message.";
}

export function browserSetupTool(deps: BrowserSetupDeps) {
	return defineTool({
		name: "browser_setup",
		description:
			"Send the owner a link to set up (or turn off) the stronger browser for sites that block the basic one. Use it when a site blocks the browser and no stronger one is set up, or when the owner asks.",
		parameters: obj({}),
		execute: async () => ({ output: [{ type: "text" as const, text: await sendBrowserSetupLink(deps) }] }),
	});
}
