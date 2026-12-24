// The setup link's token against a real IrisWorkspace: the route tests fake these methods.
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness";

describe("browser setup link, in a real Durable Object", () => {
	let harness: Harness;
	afterEach(() => harness?.dispose());

	it("is reused while live, works once, and dies with the claim", async () => {
		harness = await createHarness();
		const workspace = (await harness.stub("IRIS_WORKSPACE", "test-workspace")) as unknown as {
			setSetting(key: string, value: unknown): Promise<void>;
			browserSetupLink(): Promise<string | undefined>;
			useBrowserSetupToken(token: string): Promise<boolean>;
			checkBrowserSetupToken(token: string): Promise<boolean>;
			resetTelegramClaim(): Promise<void>;
		};
		expect(await workspace.browserSetupLink()).toBeUndefined();
		await workspace.setSetting("telegram_webhook_url", "https://x.example/telegram/webhook");

		const link = (await workspace.browserSetupLink())!;
		expect(await workspace.browserSetupLink()).toBe(link);
		const token = link.split("#")[1];
		expect(await workspace.useBrowserSetupToken(token)).toBe(true);
		expect(await workspace.useBrowserSetupToken(token)).toBe(false);

		const next = (await workspace.browserSetupLink())!.split("#")[1];
		await workspace.resetTelegramClaim();
		expect(await workspace.checkBrowserSetupToken(next)).toBe(false);
		await workspace.setSetting("browser_setup", { token: "old", until: Date.now() - 1 });
		expect(await workspace.checkBrowserSetupToken("old")).toBe(false);
	});
});
