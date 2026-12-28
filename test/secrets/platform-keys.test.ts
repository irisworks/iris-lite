import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import { importKey } from "../../src/secrets/secret-crypto";
import { encryptionKey, telegramBotToken } from "../../src/secrets/platform-keys";

describe("encryptionKey", () => {
	it("keeps a key the deploy set", () => {
		expect(encryptionKey({ IRIS_API_TOKEN: "password", IRIS_ENCRYPTION_KEY: "set" })).toBe("set");
	});

	it("derives a stable, usable 32-byte key from the API token when none is set", async () => {
		const key = encryptionKey({ IRIS_API_TOKEN: "password" });
		expect(encryptionKey({ IRIS_API_TOKEN: "password" })).toBe(key);
		expect(encryptionKey({ IRIS_API_TOKEN: "another" })).not.toBe(key);
		await expect(importKey(key)).resolves.toBeDefined();
	});
});

describe("telegramBotToken", () => {
	const env = (variable?: string) => ({ TELEGRAM_BOT_TOKEN: variable, IRIS_WORKSPACE: { getByName: () => ({ getSecret: async () => "stored" }) } }) as unknown as Env;

	it("prefers the variable, and falls back to what /setup saved", async () => {
		await expect(telegramBotToken(env("variable"))).resolves.toBe("variable");
		await expect(telegramBotToken(env(""))).resolves.toBe("stored");
	});
});
