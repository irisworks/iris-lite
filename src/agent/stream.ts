import type { ConversationView } from "@earendil-works/pi-durable";

/** Core's SSE event kinds, mapped from Pi's own conversation view. */
export type StreamEventKind = "thinking" | "status" | "tool" | "final" | "file";

export interface StreamEvent {
	readonly kind: StreamEventKind;
	readonly data: unknown;
}

const FILE_TOOLS = new Set(["read", "write", "edit", "ls", "grep", "delete"]);

/**
 * Diffs two conversation views (the previous watch value and the new one) into
 * core's event kinds. Pi has no event stream of its own - just a view that
 * changes - so this is a best-effort mapping, not a byte-exact replay of
 * core's own ChannelObserverEvent stream:
 *
 * - `status`: a run starts, ends, or ends without an answer (`pi.live.run`/`runFailure` appearing or clearing);
 *   a `failed` status carries `runFailure`'s own error text as `detail`, when it has one (IRIS-329).
 * - `thinking`: the in-flight answer's thinking content grows (`pi.live.generation.message`).
 * - `tool`/`file`: a tool call's slot changes (`pi.live.tools`) - a file tool (read/write/edit/ls/grep/delete) is `file`, anything else `tool`.
 * - `final`: a new assistant entry with real text is appended to the transcript (the run answered).
 *   An intermediate entry with no text (a tool call the model hasn't followed up yet) is a real new
 *   entry too, but not an answer, so it produces no `final` event.
 *
 * `mask` keeps a secret that arrives in pieces out of the stream: growing `thinking` is masked as a whole and its
 * last `hold` characters wait until the step completes. A step that is stopped or fails never releases them. A
 * running tool's partial output is not sent at all; the whole result is, once the tool finishes.
 */
export function diffView(previous: ConversationView | undefined, next: ConversationView, mask: Mask = NO_MASK): StreamEvent[] {
	const events: StreamEvent[] = [];
	const prevLive = (previous?.docs["pi.live"] ?? {}) as LiveStateShape;
	const nextLive = (next.docs["pi.live"] ?? {}) as LiveStateShape;

	const previousIds = new Set((previous?.entries ?? []).map((e) => e.id));
	const committed = next.entries.filter((e) => !previousIds.has(e.id));

	// The watch folds changes together, so one run may replace another between two views, or come and go unseen.
	const [was, is] = [prevLive.run?.inputs?.[0], nextLive.run?.inputs?.[0]];
	const replaced = was !== undefined && is !== undefined && was !== is; // the final commit empties `inputs`
	const unseen = !prevLive.run && !nextLive.run && committed.some((e) => e.model?.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes('"type":"text"')));
	const starts = replaced || unseen || (!prevLive.run && nextLive.run !== undefined);
	const ends = replaced || unseen || (prevLive.run !== undefined && !nextLive.run);
	const running: StreamEvent = { kind: "status", data: { status: "running" } };
	// A run's "running" goes before what it did and its end after; a replacing run starts once the old one is closed.
	if (starts && !replaced) events.push(running);

	const safe = (text: string) => {
		const masked = mask.redact(text);
		return masked.slice(0, Math.max(0, masked.length - mask.hold));
	};
	const thinking = (delta: string) => {
		if (delta) events.push({ kind: "thinking", data: { delta } });
	};
	const prevThinking = thinkingText(prevLive);
	const nextThinking = thinkingText(nextLive);
	const answered = committed.flatMap((e) => (e.model ?? []).filter((m) => m.role === "assistant"));
	for (const [index, message] of answered.entries()) {
		const { stopReason, content } = message as { stopReason?: string; content?: unknown };
		if (stopReason === "aborted" || stopReason === "error") continue;
		const whole = contentThinking(content);
		const sent = index === 0 && whole.startsWith(prevThinking) ? safe(prevThinking).length : 0;
		thinking(mask.redact(whole).slice(sent));
	}
	const growing = answered.length === 0 && nextThinking.startsWith(prevThinking);
	thinking(safe(nextThinking).slice(growing ? safe(prevThinking).length : 0));

	const toolEvent = (name: string, status: string, output?: string) =>
		events.push({ kind: FILE_TOOLS.has(name) ? "file" : "tool", data: { name, status, output } });
	for (const slot of nextLive.tools ?? []) {
		const before = prevLive.tools?.find((s) => s.callId === slot.callId);
		if (before?.status !== slot.status && slot.status !== "done") toolEvent(slot.name, slot.status);
	}
	for (const message of committed.flatMap((e) => e.model ?? [])) {
		if (message.role !== "toolResult") continue;
		const { toolName, content } = message as unknown as { toolName: string; content: { type: string; text?: string }[] };
		toolEvent(toolName, "done", content.map((c) => (c.type === "text" ? c.text : "")).join(""));
	}

	for (const entry of committed) {
		if (entry.model?.some((m) => m.role === "assistant")) {
			const text = entry.model
				.filter((m) => m.role === "assistant")
				.flatMap((m) => m.content)
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("");
			// An intermediate round (a tool call the model hasn't followed up yet) is a real new
			// entry but not an answer: only a non-empty text counts as "final", matching answerText()'s
			// own convention elsewhere. A client that treats "final" as "the turn is over" would
			// otherwise stop early on this entry instead of waiting for the real one (IRIS-322).
			// `ts` is the reply's own `ts` in /history, so a client can match it to what led there.
			if (text) events.push({ kind: "final", data: { text, ts: String(entry.id) } });
		}
	}

	if (ends) {
		events.push({
			kind: "status",
			data: nextLive.runFailure
				? { status: "failed", reason: nextLive.runFailure.reason, ...(nextLive.runFailure.detail ? { detail: nextLive.runFailure.detail } : {}) }
				: { status: "idle" },
		});
	}
	if (replaced) events.push(running);

	return events;
}

/** Masks every string in an event's data (tool output, thinking, final text, failure reason/detail) before it is serialised, so JSON escaping cannot hide a value. */
export function redactEvent(event: StreamEvent, redact: (text: string) => string): StreamEvent {
	const walk = (v: unknown): unknown =>
		typeof v === "string" ? redact(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
	return { ...event, data: walk(event.data) };
}

export interface Mask {
	redact(text: string): string;
	/** How much of the end of a still-growing text to hold back: no shorter than the longest secret. */
	hold: number;
}

const NO_MASK: Mask = { redact: (text) => text, hold: 0 };

function thinkingText(live: LiveStateShape): string {
	return contentThinking(live.generation?.message?.content);
}

function contentThinking(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter((c): c is { type: "thinking"; thinking: string } => c?.type === "thinking")
		.map((c) => c.thinking)
		.join("");
}

/** The slice of `pi.live`'s shape this module reads. Loose on purpose - `docs` is `Record<string, JsonObject>`. */
interface LiveStateShape {
	// A run keeps its inputs; its taskId changes at every tool round.
	run?: { inputs?: unknown[] };
	runFailure?: { reason: string; detail?: string };
	generation?: { message?: { content?: unknown[] } };
	tools?: { callId: string; name: string; status: string; output?: string }[];
}

/** SSE-encodes one event, as `id: <n>\nevent: <kind>\ndata: <json>\n\n` (no id line without one). */
export function formatSse(event: StreamEvent, id?: number): string {
	return `${id === undefined ? "" : `id: ${id}\n`}event: ${event.kind}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

export const SSE_PING = ":ping\n\n";
