export const randomBytes = (length: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(length));

/** Compares in time that does not depend on how much of the value matched. */
export function safeEqual(presented: string, expected: string): boolean {
	const a = new TextEncoder().encode(presented);
	const b = new TextEncoder().encode(expected);
	const size = Math.max(a.length, b.length, 32);
	let diff = a.length ^ b.length;
	for (let i = 0; i < size; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
	return diff === 0;
}
