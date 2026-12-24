import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";

export interface BrowserRoute {
	/** Cloudflare's browser tool. */
	cloudflare: ToolRegistration;
	/** The same tool on a Browser Use cloud browser. */
	stealth: ToolRegistration;
	stealthConfigured(): Promise<boolean>;
	/** Called around every stealth call, to push the idle stop back. */
	touchStealth(): Promise<void>;
}

/** One `browser` tool over both browsers. It keeps the name, so the approval checks still see every call. */
export function routedBrowserTool({ cloudflare, stealth, stealthConfigured, touchStealth }: BrowserRoute): ToolRegistration {
	return {
		...cloudflare,
		execute: async (args, api, context) => {
			if (!(await stealthConfigured())) return cloudflare.execute(args, api, context);
			await touchStealth();
			try {
				return await stealth.execute(args, api, context);
			} finally {
				await touchStealth();
			}
		},
	};
}

/** Ends the browser session: a cloud browser bills until it is stopped. */
export function stopBrowserTool(stop: () => Promise<void>) {
	return defineTool({
		name: "stop_browser",
		description:
			"Close the browser once the browsing task is finished, to stop it costing money. Open tabs are lost. Do not call it while waiting for the user (an OTP, a choice, an approval) and you still need the page.",
		parameters: obj({}),
		execute: async () => {
			await stop();
			return { output: [{ type: "text", text: "Browser closed." }] };
		},
	});
}
