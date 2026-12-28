const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const toBase64Url = (bytes: Uint8Array): string => toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const randomBytes = (length: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(length));

/** A bearer token: 32 random bytes, URL-safe and unpadded, so a copy that drops a trailing `=` cannot corrupt it. */
export const newApiToken = (): string => toBase64Url(randomBytes(32));

/** Iris's IRIS_ENCRYPTION_KEY: base64 of exactly 32 random bytes. */
export const newEncryptionKey = (): string => toBase64(randomBytes(32));

export const newSecretHeader = (): string => toBase64Url(randomBytes(24));

/** Compares in time that does not depend on how much of the value matched. */
export function safeEqual(presented: string, expected: string): boolean {
	const a = new TextEncoder().encode(presented);
	const b = new TextEncoder().encode(expected);
	const size = Math.max(a.length, b.length, 32);
	let diff = a.length ^ b.length;
	for (let i = 0; i < size; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
	return diff === 0;
}

async function masterKey(masterKeyBase64: string): Promise<CryptoKey> {
	const raw = fromBase64(masterKeyBase64);
	if (raw.length !== 32) throw new Error("GATEWAY_MASTER_KEY must be base64 of exactly 32 bytes");
	return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** AES-GCM seal of a JSON value, so the store never holds a customer's tokens in the clear. Format: `iv.ciphertext`, both base64. */
export async function seal(value: unknown, masterKeyBase64: string): Promise<string> {
	const iv = randomBytes(12);
	const plain = new TextEncoder().encode(JSON.stringify(value));
	const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await masterKey(masterKeyBase64), plain));
	return `${toBase64(iv)}.${toBase64(cipher)}`;
}

export async function open<T>(sealed: string, masterKeyBase64: string): Promise<T> {
	const [iv, cipher] = sealed.split(".");
	if (!iv || !cipher) throw new Error("not a sealed value");
	const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(iv) }, await masterKey(masterKeyBase64), fromBase64(cipher));
	return JSON.parse(new TextDecoder().decode(plain)) as T;
}
