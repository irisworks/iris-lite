import { Workspace } from "@cloudflare/computer";
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { redactKnownSecrets, registerSecretValue } from "@irisworks/iris-runtime/redact";
import { TG_MAX_CHARS, withReplyContext } from "@irisworks/iris-runtime/telegram-format";
import { Harness } from "@earendil-works/pi-durable";
import { Browser, browserRun } from "agents/browser";
import { browserTool } from "agents/browser/pi";
import { webFetchTool } from "agents/webfetch/pi";
import { webSearchTool } from "agents/websearch/pi";
import { telegramBotToken } from "../secrets/platform-keys";
import { mcpBridge } from "../mcp/mcp-bridge";
import { PiHarness, type PiSubmitOptions } from "agents/harness/pi";
import { Lifecycle, type LifecycleJobContext } from "agents/lifecycle";
import { CommandApproval, type ApprovalRequest } from "../tools/approval";
import { ApprovalStore } from "../tools/approval-store";
import type { Env } from "../env";
import { fileTools, readAttachment, storeAttachment } from "../tools/files";
import { LangfuseClient, langfuseConfig } from "../observability/langfuse";
import { receiveAttachment, type TgAttachment } from "../transports/telegram/telegram-attachments";

// The agent cannot schedule something that repeats more often than this; the API (POST /event) has no such limit.
const MIN_AGENT_INTERVAL_MS = 5 * 60_000;
import type { IrisExtensionOptions } from "./iris-extension";
import { applyWrite, memoryUserId, type MemoryScope } from "./memory";
import { traceTurn } from "../observability/turn-trace";
import { Tasks, type TaskInfo } from "./tasks";
import { ANTHROPIC_ROUTER_MODEL, parseDecision, parseTitle, routerPrompt, shouldRoute, titlePrompt } from "./task-router";
import { irisRegistry } from "./iris-registry";
import {
	liveModels,
	MODEL_API_KEY_SECRET,
	MODEL_BASE_URL_SETTING,
	MODEL_COST_INPUT_SETTING,
	MODEL_COST_OUTPUT_SETTING,
	MODEL_PROVIDER_SETTING,
	MODEL_REGION_SETTING,
	MODEL_SETTING,
} from "../models/live-models";
import { DEFAULT_MESSAGE_TIMEOUT_MS, OPERATION_PEEK_TIMEOUT_MS, toHistory, type HistoryEntryWire, type OperationStatus } from "./messages";
import { EventLog, type Turn } from "./event-log";
import { Recorder } from "./recorder";
import { formatSse, redactEvent, SSE_PING } from "./stream";
import { chatTarget, commandArgument, commandOf, deliverAnswer, deliveredStore, EMPTY_ANSWER_REPLY, MODEL_ERROR_REPLY, runCommand, TelegramReplies } from "../transports/telegram/telegram-reply";
import { availableSkills } from "../skills";
import { runCodeBackend, runCodeTool } from "../tools/run-code";
import { BROWSER_IDLE_MS, routedBrowserTool, sendBrowserSetupLink, type BrowserSetupDeps, type CurrentBrowser } from "../tools/browser-router";
import { BROWSER_COUNTRY_SETTING, BROWSER_USE_KEY_SECRET, browserUseBinding, browserLiveUrl, DEFAULT_BROWSER_COUNTRY } from "../tools/browser-use";
import { runSandboxCommand, SANDBOX_IDLE_MS, stopSandbox } from "../tools/sandbox";
import { SERVICES } from "../tools/service-fetch";

const WEB_SEARCH_PROVIDERS = new Set(["ceramic", "exa", "linkup"]);

const SANDBOX_IDLE_JOB = "sandbox-idle";
const RUN_WATCHDOG_JOB = "run-watchdog";
const RUN_WATCHDOG_MS = 90_000;
/** A Telegram operation whose failure has not been reported or ruled out yet. */
const NOTICE_DUE_PREFIX = "notice_due:";
const MAX_TASK_TITLE = 80;
const ROUTER_TIMEOUT_MS = 5_000;
/** Set when the user picked the task, so the router leaves their next message there. */
const TASK_PINNED_KEY = "task_pinned";
/** The task number `/back` returns to after the router switched. */
const TASK_BACK_KEY = "task_back";
const BROWSER_IDLE_JOB = "browser-idle";
/** Where the deadlines were kept when this object had its own alarm() handler. */
const LEGACY_DEADLINES = [
	["sandbox_idle_until", SANDBOX_IDLE_JOB],
	["browser_idle_until", BROWSER_IDLE_JOB],
	["run_watchdog_until", RUN_WATCHDOG_JOB],
] as const;
const BROWSER_CURRENT_KEY = "browser_current";
const BROWSER_SESSION_KEY = "browser_use_session";
const BROWSER_ASKED_KEY = "browser_setup_asked";
const BROWSER_MAX_MINUTES = 240; // Browser Use's own maximum: an active task is never cut off

// { provider } when IRIS_WEB_SEARCH_PROVIDER names one web_search accepts, otherwise {}: an
// unset or unrecognized value falls through to the Web Search API's own default (ceramic)
// rather than failing the tool.
function webSearchProviderOption(value: string | undefined): { provider: "ceramic" | "exa" | "linkup" } | Record<string, never> {
	return value !== undefined && WEB_SEARCH_PROVIDERS.has(value) ? { provider: value as "ceramic" | "exa" | "linkup" } : {};
}

/** A task title as shown: masked first, then cut. */
const titleOf = (text: string) => redactKnownSecrets(text).replace(/\s+/g, " ").trim().slice(0, MAX_TASK_TITLE);

/**
 * One IrisChannel per conversation. Wraps PiHarness so it can run an AI
 * agent turn, with pi's own tables on this object's SQLite storage. Each task
 * (see tasks.ts) is one pi session here; memory, files and schedules are shared.
 *
 * The model is env-config by default (liveModels(this.env), resolved
 * synchronously - PiHarness needs defaults.model at construction). A
 * PUT /config/model override is refreshed and applied before every new turn,
 * to the session that turn runs in, so every task uses the latest config.
 */
export class IrisChannel extends DurableObject<Env> {
	// shortcut: read once per wake, so a replaced bot reaches a running conversation only after it sleeps.
	#storedBotToken: string | undefined;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		if (!env.TELEGRAM_BOT_TOKEN) {
			ctx.blockConcurrencyWhile(async () => {
				// A failed read must not stop the conversation: it only goes without Telegram until the next wake.
				this.#storedBotToken = await telegramBotToken(env).catch(() => undefined);
			});
		}
		// The chat memory layer. Lives in this object, so deleting the conversation deletes it.
		ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS iris_memory (content TEXT NOT NULL, updated_at INTEGER NOT NULL)");
	}

	readonly #models = liveModels(this.env);
	/** The `PUT /config/model` choice, once read; unset means the deploy-time model. */
	#chatModel: { provider: string; id: string } | undefined;

	readonly #tasks = new Tasks(this.ctx.storage.sql);

	readonly #events = new EventLog(this.ctx.storage.sql);
	readonly #recorder = new Recorder(
		this.#events,
		(task) => this.harness.session(task).watch(),
		async () => {
			await this.#loadSecrets(5_000);
			return { redact: redactKnownSecrets, hold: this.#longestSecret };
		},
	);

	/** The model last applied to each session since this object woke. */
	readonly #appliedModel = new Map<string, string>();

	/**
	 * Refreshes model settings and applies them to one session before a turn starts. A stored setting that cannot
	 * be applied (an unreadable key after an encryption-key rotation, say) keeps the current model: it must not
	 * fail every message.
	 */
	async #applyModelOverride(task: string): Promise<void> {
		try {
			await this.#refreshModel(task);
		} catch (error) {
			console.error("model override failed; keeping the current model", error);
		}
	}

	async #refreshModel(task: string): Promise<void> {
		const model = await this.#loadModelOverride();
		if (!model) return;
		const { provider, id } = model;
		const applied = `${provider}/${id}`;
		if (this.#appliedModel.get(task) === applied) return;
		await this.harness.session(task).setModel({ provider, id });
		this.#appliedModel.set(task, applied);
	}

	/** Registers the stored model choice's providers; undefined when nothing is stored. */
	async #loadModelOverride() {
		const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
		const [provider, model, baseUrl, region, apiKey, costPerMillionInput, costPerMillionOutput] = await Promise.all([
			workspace.getSetting(MODEL_PROVIDER_SETTING) as Promise<string | undefined>,
			workspace.getSetting(MODEL_SETTING) as Promise<string | undefined>,
			workspace.getSetting(MODEL_BASE_URL_SETTING) as Promise<string | undefined>,
			workspace.getSetting(MODEL_REGION_SETTING) as Promise<string | undefined>,
			workspace.getSecret(MODEL_API_KEY_SECRET),
			workspace.getSetting(MODEL_COST_INPUT_SETTING) as Promise<number | undefined>,
			workspace.getSetting(MODEL_COST_OUTPUT_SETTING) as Promise<number | undefined>,
		]);
		if (provider === undefined && model === undefined && baseUrl === undefined && region === undefined && apiKey === undefined) return;
		const override = liveModels(this.env, { provider, model, baseUrl, region, apiKey, costPerMillionInput, costPerMillionOutput });
		for (const p of override.models.getProviders()) this.#models.models.setProvider(p);
		// The limited-model note (and anything else keyed on which provider is actually in use) must
		// follow this override, not the deploy-time snapshot `liveModels(this.env)` took at construction.
		this.#models.selectedProvider = override.selectedProvider;
		this.#chatModel = override.model;
		return override.model;
	}

	/** The task an operation belongs to: the one it was first submitted to, so a retry after a switch cannot run twice. */
	#taskFor(operationId: string, task = this.#tasks.active()): string {
		return this.#tasks.link(`op:${operationId}`, task);
	}

	/** Submits to the operation's task, with the current model applied to it. */
	async #submit(input: string, options: PiSubmitOptions & { operationId: string }, task?: string) {
		const id = this.#taskFor(options.operationId, task);
		await this.#applyModelOverride(id);
		await this.#recorder.ensure(id); // before the run starts, so its first events are not missed
		const receipt = await this.harness.session(id).submit(input, options);
		// Only what a person sent.
		if (!options.entry && options.onAbort !== "keep") {
			this.#tasks.note(id, input);
			if (this.#tasks.untitled(id) && shouldRoute(input)) this.ctx.waitUntil(this.#nameTask(id, input));
		}
		return receipt;
	}

	async #nameTask(id: string, input: string): Promise<void> {
		try {
			await this.#loadSecrets();
			// Masked before the prompt clips it.
			const { system, content } = titlePrompt(redactKnownSecrets(input));
			const title = parseTitle(await this.#askRouter(id, system, content));
			if (title) this.#tasks.name(id, title);
		} catch (error) {
			console.error("could not name the task", error);
		}
	}

	/** Starts a new task and makes it the active one. */
	async newTask(title = ""): Promise<TaskInfo> {
		await this.#inbox; // a message still being routed was sent first
		const task = await this.#createTask(title);
		this.#pin();
		return task;
	}

	async #createTask(title: string): Promise<TaskInfo> {
		const { id } = await this.harness.sessions.create();
		// Stored whole: cutting it first could split a secret, which then would not be masked.
		this.#tasks.use(id, title);
		return (await this.listTasks()).find((task) => task.active)!;
	}

	#pin(): void {
		this.ctx.storage.kv.put(TASK_PINNED_KEY, true);
		this.ctx.storage.kv.delete(TASK_BACK_KEY);
	}

	#inbox: Promise<unknown> = Promise.resolve();

	/** One message at a time, so a follow-up cannot overtake the message still being routed. */
	#inTurn<T>(run: () => Promise<T>): Promise<T> {
		const next = this.#inbox.then(run);
		this.#inbox = next.catch(() => {});
		return next;
	}

	/**
	 * Before an idle chat's message is submitted, lets a small model move it to another task. Any failure or a slow
	 * answer leaves it on the current one. Returns what changed, for the caller to announce.
	 */
	async #route(text: string, operationId: string): Promise<{ from: number; to: number; title: string; created: boolean } | undefined> {
		if (this.#tasks.linked(`op:${operationId}`) !== undefined) return; // a retry stays where it first went
		this.ctx.storage.kv.delete(TASK_BACK_KEY); // /back undoes only the latest message's switch
		const pinned = this.ctx.storage.kv.get(TASK_PINNED_KEY);
		this.ctx.storage.kv.delete(TASK_PINNED_KEY);
		if (pinned || !shouldRoute(text)) return;
		try {
			// A message during a run steers it, and one beside a pending approval belongs to that run.
			if (this.#approvals.hasPending() || (await this.harness.pending()).length) return;
			const current = this.#tasks.active();
			const recent = toHistory(await this.harness.session(current).messages()).slice(-6);
			if (!recent.length) return; // an empty task takes whatever comes
			const tasks = this.#tasks.index();
			await this.#loadSecrets();
			// Masked before the prompt clips anything: a secret cut in half would not be recognised.
			const hide = redactKnownSecrets;
			const [system, user] = routerPrompt(
				tasks.map((task) => ({ ...task, title: hide(task.title), summary: hide(task.summary) })),
				recent.map((m) => ({ ...m, text: hide(m.text) })),
				hide(text),
			);
			const decision = parseDecision(await this.#askRouter(current, system.content, user.content), tasks);
			// /new or /switch may have arrived while the model was thinking: that choice wins.
			if (decision.kind === "current" || this.#tasks.active() !== current || this.ctx.storage.kv.get(TASK_PINNED_KEY)) return;
			const from = tasks.find((task) => task.active)!.n;
			let to: { n: number; title: string };
			if (decision.kind === "new") to = await this.#createTask(decision.title);
			else {
				const task = tasks.find((t) => t.n === decision.n)!;
				this.#tasks.switchTo(task.n);
				to = { n: task.n, title: titleOf(task.title || task.summary) };
			}
			this.ctx.storage.kv.put(TASK_BACK_KEY, from);
			return { from, to: to.n, title: to.title, created: decision.kind === "new" };
		} catch (error) {
			console.error("task router failed; staying on the current task", error);
		}
	}

	/** One short model call on the chat's own provider and key. Throws if it fails or takes too long. */
	async #askRouter(task: string, systemPrompt: string, content: string): Promise<string> {
		await this.#applyModelOverride(task);
		const chat = this.#chatModel ?? this.#models.model;
		const { models } = this.#models;
		const model = (chat.provider === "anthropic" && models.getModel(chat.provider, ANTHROPIC_ROUTER_MODEL)) || models.getModel(chat.provider, chat.id);
		if (!model) throw new Error(`no router model for ${chat.provider}`);
		const answer = await Promise.race([
			// Room for a reasoning model to think before its one line.
			models.completeSimple(model, { systemPrompt, messages: [{ role: "user", content, timestamp: Date.now() }] }, { maxTokens: 1_000 }),
			scheduler.wait(ROUTER_TIMEOUT_MS).then(() => {
				throw new Error("the task router timed out");
			}),
		]);
		if (answer.stopReason === "error") throw new Error(answer.errorMessage);
		return answer.content.map((part) => (part.type === "text" ? part.text : "")).join("");
	}

	/** `/back`: returns to the task the router switched from. */
	async #back(): Promise<string> {
		const n = this.ctx.storage.kv.get<number>(TASK_BACK_KEY);
		if (n === undefined) return "There is no automatic switch to undo.";
		// The run the misrouted message started stops: it is about to be sent again.
		const wrong = this.#tasks.active();
		await this.harness.session(wrong).abort();
		this.#approvals.clear(wrong);
		if (!(await this.switchTask(n))) return "There is no automatic switch to undo.";
		return `Back to task ${n}. Send your message again to run it here.`;
	}

	/** This chat's tasks, in number order. */
	async listTasks(): Promise<TaskInfo[]> {
		await this.#loadSecrets();
		return this.#tasks.list().map((task) => ({ ...task, title: titleOf(task.title) }));
	}

	/** Makes task number `n` the active one; false when there is none. */
	async switchTask(n: number): Promise<boolean> {
		await this.#inbox;
		const switched = this.#tasks.switchTo(n);
		if (switched) this.#pin();
		return switched;
	}

	async #tasksText(): Promise<string> {
		const lines = (await this.listTasks()).map((task) => `${task.n}. ${task.title || "Untitled"}${task.active ? " (current)" : ""}`);
		const text = () => `${lines.join("\n")}\n\n/switch <number> goes to a task, /new starts one.`;
		// One Telegram message: the oldest idle tasks drop off the list, and keep their numbers.
		while (text().length > TG_MAX_CHARS) lines.splice(lines[0].endsWith("(current)") ? 1 : 0, 1);
		return text();
	}

	/** Stops every task with work under way, and the active one. */
	async #abortAll(): Promise<void> {
		const busy = (await this.harness.pending()).map((operation) => operation.session);
		await Promise.all([...new Set([this.#tasks.active(), ...busy])].map((id) => this.harness.session(id).abort()));
	}

	/** Starts the task's context afresh, first stopping its run when `stop` is set. */
	async #reset(task: string, { handoff, stop = false }: { handoff?: string; stop?: boolean } = {}): Promise<void> {
		const session = this.harness.session(task);
		// A run parked on an approval is stopped, not stranded. Other tasks keep theirs.
		if (stop || this.#approvals.waiting().has(task)) await session.abort();
		this.#approvals.clear(task);
		// Stopped first, so nothing from before the reset is recorded after the clear.
		await this.#recorder.forget(task);
		await session.reset(handoff);
		this.#events.clear(task);
		this.#recorder.idle(task);
		await this.#recorder.ensure(task); // for a stream left open
		this.#tasks.note(task, ""); // the router must not go by what was reset away
	}

	// The conversation's files, in this object's own SQLite, so deleting the object deletes them.
	readonly #workspace = new Workspace({
		storage: this.ctx.storage,
		backends: this.env.LOADER ? [runCodeBackend(this.env.LOADER)] : [],
	});

	readonly #browser =
		this.env.BROWSER && this.env.LOADER ? { browser: new Browser({ provider: browserRun(this.env.BROWSER) }), loader: this.env.LOADER } : undefined;

	// Browser Use, for sites that refuse Cloudflare's browser. It makes no call until PUT /config/browser sets a key.
	readonly #stealth =
		this.#browser &&
		new Browser({
			name: "stealth",
			provider: browserRun(
				browserUseBinding({
					settings: () => this.#browserUseSettings(),
					profile: { get: () => this.#browserProfile(), forget: async () => this.env.IRIS_WORKSPACE.getByName("workspace").forgetBrowserProfile() },
					track: async (id, running) => {
						if (running) this.ctx.storage.kv.put(BROWSER_SESSION_KEY, id);
						else if (this.ctx.storage.kv.get<string>(BROWSER_SESSION_KEY) === id) this.ctx.storage.kv.delete(BROWSER_SESSION_KEY);
						await this.env.IRIS_WORKSPACE.getByName("workspace").trackBrowserSession(id, running);
					},
					timeoutMinutes: BROWSER_MAX_MINUTES,
				}),
			),
		});

	async #browserUseSettings(): Promise<{ apiKey: string; country: string }> {
		const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
		const apiKey = await workspace.getSecret(BROWSER_USE_KEY_SECRET);
		if (!apiKey) throw new Error("Browser Use is not configured.");
		registerSecretValue(apiKey);
		const country = (await workspace.getSetting(BROWSER_COUNTRY_SETTING)) as string | undefined;
		return { apiKey, country: country ?? DEFAULT_BROWSER_COUNTRY };
	}

	/** The owner's saved logins. Not for a group chat, where others would read what a signed-in page shows. */
	async #browserProfile(): Promise<string | undefined> {
		if ((chatTarget(this.ctx.id.name)?.chatId ?? 0) < 0) return undefined;
		const { apiKey } = await this.#browserUseSettings();
		return this.env.IRIS_WORKSPACE.getByName("workspace").browserProfile(apiKey);
	}

	async #armBrowserIdle(): Promise<void> {
		await this.#arm(BROWSER_IDLE_JOB, Date.now() + BROWSER_IDLE_MS);
	}

	async #stopBrowsers(): Promise<void> {
		await this.lifecycle.jobs.cancel(BROWSER_IDLE_JOB);
		this.ctx.storage.kv.delete(BROWSER_CURRENT_KEY); // the task is over
		await Promise.all([this.#browser?.browser.close(), this.#stealth?.close()]);
	}

	async #liveUrl(): Promise<string | undefined> {
		const sessionId = this.ctx.storage.kv.get<string>(BROWSER_SESSION_KEY);
		const apiKey = await this.env.IRIS_WORKSPACE.getByName("workspace").getSecret(BROWSER_USE_KEY_SECRET);
		if (!sessionId || !apiKey) return undefined;
		const url = await browserLiveUrl(apiKey, sessionId);
		if (url) {
			// The owner gets the full idle period, and the task stays on this browser when they are done.
			const current = this.ctx.storage.kv.get<CurrentBrowser>(BROWSER_CURRENT_KEY);
			this.ctx.storage.kv.put(BROWSER_CURRENT_KEY, { ...current, browser: "browser-use", at: Date.now() });
			await this.#armBrowserIdle();
		}
		return url;
	}

	#browserSetup(): BrowserSetupDeps {
		return {
			canSend: () => this.#canAskApproval(),
			link: async () => this.env.IRIS_WORKSPACE.getByName("workspace").browserSetupLink(),
			send: async (text) => (await this.#replies()?.notice(text, { preview: false })) ?? false,
		};
	}

	#browserTool() {
		if (!this.#browser || !this.#stealth) return undefined;
		return routedBrowserTool({
			offer: {
				possible: () => this.#canAskApproval(),
				asked: () => this.ctx.storage.kv.get<string[]>(BROWSER_ASKED_KEY) ?? [],
				remember: (host) => this.ctx.storage.kv.put(BROWSER_ASKED_KEY, [...(this.ctx.storage.kv.get<string[]>(BROWSER_ASKED_KEY) ?? []), host]),
			},
			cloudflare: browserTool(this.#browser),
			stealth: browserTool({ browser: this.#stealth, loader: this.#browser.loader }),
			stealthConfigured: async () => (await this.env.IRIS_WORKSPACE.getByName("workspace").getSecret(BROWSER_USE_KEY_SECRET)) !== undefined,
			touchStealth: () => this.#armBrowserIdle(),
			sites: {
				read: async () => this.env.IRIS_WORKSPACE.getByName("workspace").browserSites(),
				record: async (host, browser) => this.env.IRIS_WORKSPACE.getByName("workspace").recordBrowserSite(host, browser),
			},
			current: {
				get: () => this.ctx.storage.kv.get<CurrentBrowser>(BROWSER_CURRENT_KEY),
				set: (current) => this.ctx.storage.kv.put(BROWSER_CURRENT_KEY, current),
			},
		});
	}

	/**
	 * A scheduled event arrives as a message. `operationId` is the same on a retried alarm, so Pi stores it once;
	 * "keep" lets a user's stop leave the event queued instead of dropping it (nothing can send it again).
	 */
	async deliverEvent(text: string, operationId: string): Promise<void> {
		// `<schedule id>:<due time>`: a reminder runs in the task that created it.
		const task = this.#tasks.of(`schedule:${operationId.slice(0, operationId.lastIndexOf(":"))}`);
		await this.#submit(text, { operationId, onAbort: "keep" }, task);
	}

	/**
	 * A Telegram message from the claimed owner. `operationId` is Telegram's `update_id`: Pi stores an operation
	 * once, so Telegram sending the same update again changes nothing. Marks the conversation as Telegram, which
	 * picks its prompt profile and its user memory layer (the owner's).
	 */
	async receiveTelegram(text: string, operationId: string): Promise<void> {
		this.ctx.storage.kv.put("transport", "telegram");
		const command = commandOf(text);
		// A command is answered here and never reaches the model. A retried update (same id) does not run it twice.
		if (command) {
			await this.#inbox; // a command does not act ahead of a message still being routed
			// One marker per update, so a late retry is still a no-op after other commands have run.
			const done = `tg_command:${operationId}`;
			// The second read is the single marker from before tasks, for an update redelivered across the upgrade.
			if (this.ctx.storage.kv.get(done) || this.ctx.storage.kv.get("tg_command") === operationId) return;
			if (command === "browser") {
				const outcome = this.#browser ? await sendBrowserSetupLink(this.#browserSetup()) : "This deployment has no browser, so there is nothing to set up.";
				if (!outcome.startsWith("Sent")) await this.#replies()?.notice(outcome);
				this.ctx.storage.kv.put(done, true);
				return;
			}
			const task = this.#tasks.active();
			const replies = this.#replies();
			const argument = commandArgument(text);
			await runCommand(
				command,
				{
					reset: () => this.#reset(task, { stop: true }),
					stop: () => this.abort(),
					compact: async () => (await this.harness.conversation(task)).compact(undefined, BACKGROUND_CONTEXT),
					new: async () => {
						const task = await this.newTask(argument);
						return `Started task ${task.n}. /tasks lists them all.`;
					},
					tasks: () => this.#tasksText(),
					back: () => this.#back(),
					switch: async () =>
						(await this.switchTask(Number(argument))) ? `Switched to task ${Number(argument)}.` : `No such task.\n\n${await this.#tasksText()}`,
				},
				async (reply) => {
					// Marked once it ran (a failed command is retried by Telegram) and before the send, which can outlast the webhook.
					this.ctx.storage.kv.put(done, true);
					await replies?.notice(reply);
				},
			);
			return;
		}
		await this.#inTurn(async () => {
			const moved = await this.#route(text, operationId);
			if (moved) {
				const where = `task ${moved.to}${moved.title ? ` (${moved.title})` : ""}`;
				await this.#replies()?.notice(`${moved.created ? "Started" : "Switched to"} ${where}. /back undoes.`);
			}
			// A message during a run joins it after the current tool round; otherwise it starts one.
			await this.#submit(text, { operationId, whenBusy: "steer" });
		});
		// onAnswer (replyHook) only fires for a run that answers - a run that fails outright (model_error, no_model,
		// ...) never reaches it, so without this the chat just stays silent (IRIS-329). Backgrounded: the webhook
		// response must not wait on the model.
		this.ctx.storage.kv.put(`${NOTICE_DUE_PREFIX}${operationId}`, true);
		this.ctx.waitUntil(this.#notifyIfFailed(operationId));
	}

	/** Tells the chat, generically, when `operationId`'s turn ended without an answer; logs the real reason. */
	async #notifyIfFailed(operationId: string): Promise<void> {
		try {
			const result = await this.harness.session(this.#tasks.of(`op:${operationId}`)).wait(operationId, AbortSignal.timeout(DEFAULT_MESSAGE_TIMEOUT_MS));
			this.ctx.storage.kv.delete(`${NOTICE_DUE_PREFIX}${operationId}`);
			if (result.status !== "unanswered" || result.reason === "aborted") return; // stopped on purpose
			const detail = await this.#failureDetail(operationId, result);
			console.error(`telegram operation ${operationId} failed (${result.reason}${detail ? `: ${redactKnownSecrets(detail)}` : ""})`);
			await this.#loadSecrets();
			const sent = this.#replies()?.notice(MODEL_ERROR_REPLY);
			if (sent) await sent;
		} catch (error) {
			console.error("could not check whether the telegram turn failed", error);
		}
	}

	#botToken(): string | undefined {
		return this.env.TELEGRAM_BOT_TOKEN || this.#storedBotToken;
	}

	// The Telegram sender for this conversation; undefined for any other transport, or before the bot token is set.
	#replies(task = "1"): TelegramReplies | undefined {
		const target = chatTarget(this.ctx.id.name);
		const token = this.#botToken();
		if (!target || !token || this.ctx.storage.kv.get<string>("transport") !== "telegram") return undefined;
		registerSecretValue(token); // so a reply that echoes the token is masked
		return new TelegramReplies({ token }, target, deliveredStore(this.ctx.storage.kv, task));
	}

	#typingAt = 0;

	#secretsAt = 0;

	// What a stream holds back of growing text (see diffView). The floor covers keys registered elsewhere, such as the bot token.
	#longestSecret = 128;

	/**
	 * The redaction registry is per isolate and starts empty when this object wakes, so everything that masks output
	 * (the API routes here, the Telegram reply) loads the stored secret values first. A failed read throws: better an
	 * error than an unmasked answer. `maxAgeMs` lets a stream reuse a recent load instead of one RPC per frame.
	 */
	async #loadSecrets(maxAgeMs = 0): Promise<void> {
		if (Date.now() - this.#secretsAt < maxAgeMs) return;
		for (const value of await this.env.IRIS_WORKSPACE.getByName("workspace").secretValues()) {
			registerSecretValue(value);
			this.#longestSecret = Math.max(this.#longestSecret, value.length);
		}
		this.#secretsAt = Date.now();
	}

	/**
	 * A Telegram message with a file (M2.8). The download happens here, not in the Worker, so it survives the Worker's
	 * request ending. A file that cannot be kept gets a short reply to the chat and nothing is sent to the agent.
	 */
	async receiveTelegramFile(
		input: { attachment: TgAttachment; caption: string; replyTo?: Parameters<typeof withReplyContext>[1] },
		operationId: string,
	): Promise<void> {
		this.ctx.storage.kv.put("transport", "telegram"); // before #replies(), which needs it
		const replies = this.#replies();
		const token = this.#botToken();
		if (!replies || !token) return console.error("telegram attachment dropped: no bot token or not a Telegram conversation");
		// A Telegram retry (the update_id again) must not download and store the file a second time.
		const key = `tgfile:${operationId}`;
		let text = this.ctx.storage.kv.get<string>(key);
		if (text === undefined) {
			const result = await receiveAttachment(input.attachment, input.caption, token, (name, bytes) => this.saveAttachment(name, bytes));
			if ("reply" in result) return void (await replies.notice(result.reply));
			text = result.text;
			this.ctx.storage.kv.put(key, text);
		}
		return this.receiveTelegram(withReplyContext(text, input.replyTo), operationId);
	}

	/** A Telegram owner's yes/no can wake the one command approval held by this conversation. */
	respondToApproval(text: string, replyToMessageId: number | undefined, operationId: string): Promise<boolean> {
		return this.#approvals.respond(text, replyToMessageId, operationId);
	}

	/** Stores an uploaded file in the workspace (same caps as the file tools); used by the attachments route (and Telegram attachments, M2.8). */
	saveAttachment(name: string, bytes: Uint8Array) {
		return storeAttachment(this.#workspace, name, bytes);
	}

	/** Runs a command in the sandbox, with the idle stop re-armed before and after so a long command is never cut off. */
	async #runInSandbox(command: string): Promise<{ text: string; isError: boolean }> {
		await this.#armSandboxIdle();
		try {
			return await runSandboxCommand(this.ctx.container, command);
		} finally {
			await this.#armSandboxIdle();
		}
	}

	async #armSandboxIdle(): Promise<void> {
		await this.#arm(SANDBOX_IDLE_JOB, Date.now() + SANDBOX_IDLE_MS);
	}

	/**
	 * Arms (or refreshes) a short watchdog every time the model actually starts a request (IRIS-349: a run can
	 * hang forever with no text ever arriving, not even the usual empty-answer fallback, because it never
	 * reaches a "done" state at all to trigger it - seen both right after a command-approval denial's own
	 * follow-up reply, and on a plain message once an unrelated pending approval resolved). Tied to an actual
	 * request, not to submission: a message only queued behind a pending approval, which can genuinely wait up
	 * to 24h, never starts this clock, only the attempt that is actually under way does. 90s is generous for
	 * one model turn; the alarm only acts if something is still genuinely pending when it fires, so a turn that
	 * finishes normally first is never affected by it.
	 */
	async #armRunWatchdog(): Promise<void> {
		await this.#arm(RUN_WATCHDOG_JOB, Date.now() + RUN_WATCHDOG_MS);
	}

	// Timers are Lifecycle jobs, never setAlarm() or an alarm() method here: the object's one alarm belongs to
	// Lifecycle, which also uses it to resume a run that an eviction or deploy cut off.
	async #arm(job: string, time: number): Promise<void> {
		await this.lifecycle.jobs.push({ id: job, fn: job, time });
	}

	/** Lifecycle calls this on every wake, before any due job. */
	async onStart(): Promise<void> {
		for (const [key, job] of LEGACY_DEADLINES) {
			const at = this.ctx.storage.kv.get<number>(key);
			if (at === undefined) continue;
			await this.#arm(job, at);
			this.ctx.storage.kv.delete(key);
		}
		// A restart loses the wait that reports a failed Telegram turn, so it starts again.
		for (const [key] of this.ctx.storage.kv.list({ prefix: NOTICE_DUE_PREFIX })) {
			this.ctx.waitUntil(this.#notifyIfFailed(key.slice(NOTICE_DUE_PREFIX.length)));
		}
		// The object was down: a run about to resume gets a full period before it is judged hung.
		await this.lifecycle.jobs.reschedule(RUN_WATCHDOG_JOB, Date.now() + RUN_WATCHDOG_MS);
	}

	/** Runs a due timer (see #arm). */
	async onJob({ job }: LifecycleJobContext): Promise<void> {
		if (job.fn === SANDBOX_IDLE_JOB) await stopSandbox(this.ctx.container);
		if (job.fn === BROWSER_IDLE_JOB) {
			this.ctx.storage.kv.delete(BROWSER_CURRENT_KEY);
			await this.#stealth?.close().catch((error) => console.error("could not stop the idle browser", error));
		}
		if (job.fn === RUN_WATCHDOG_JOB) {
			// A run waiting on the owner is not hung (it may wait 24 h); the model request after the answer re-arms this.
			const waiting = this.#approvals.waiting();
			const hung = [...new Set((await this.harness.pending()).map((operation) => operation.session))].filter((id) => !waiting.has(id));
			if (hung.length) {
				await Promise.all(hung.map((id) => this.harness.session(id).abort()));
				const sent = this.#replies()?.notice(EMPTY_ANSWER_REPLY);
				if (sent) this.ctx.waitUntil(sent);
			}
		}
	}

	/** Wakes the conversation object without submitting a message. */
	warm(): void {}

	/** Aborts the conversation's running agent turns, in every task. */
	async abort(): Promise<boolean> {
		await this.#inbox;
		this.#approvals.clear();
		await this.#abortAll();
		return true;
	}

	// shortcut: nothing writes "userId" yet (the sessions API, M1.8, will); Telegram's owner is fixed.
	#userId(): string | undefined {
		return memoryUserId(this.ctx.storage.kv.get<string>("transport"), this.ctx.storage.kv.get<string>("userId"));
	}

	// The schedule tool's view of the workspace object: this conversation's events only.
	#schedulesFor(channelId: string): NonNullable<IrisExtensionOptions["schedules"]> {
		const workspace = () => this.env.IRIS_WORKSPACE.getByName("workspace");
		return {
			create: async (event, task) => {
				const result = await workspace().createSchedule({ ...event, channelId }, { minIntervalMs: MIN_AGENT_INTERVAL_MS });
				if ("id" in result) this.#tasks.link(`schedule:${result.id}`, task);
				return result;
			},
			list: () => workspace().listSchedules(channelId),
			cancel: (id) => workspace().cancelSchedule(id, channelId),
		};
	}

	// Tracing is off unless the Langfuse keys are set.
	readonly #langfuse = (() => {
		const config = langfuseConfig(this.env);
		return config && new LangfuseClient(config);
	})();

	readonly #iris: IrisExtensionOptions = {
		onAnswer: async (entryId, messages, task) => {
			try {
				await this.#loadSecrets(); // the registry is empty after a wake
				// An answer from a task the owner has left says so.
				const label = task === this.#tasks.active() ? "" : `[task ${this.#tasks.numberOf(task)}]\n`;
				await deliverAnswer(this.#replies(task), entryId, messages, console.warn, label);
			} catch (error) {
				console.error("could not send the reply", error); // never fail the run over a send
			}
		},
		onRequest: () => {
			// A run resumed after a restart was never submitted to this instance: record it from here.
			this.ctx.waitUntil(this.harness.pending().then((pending) => Promise.all(pending.map((operation) => this.#recorder.ensure(operation.session)))));
			// Refreshed on every actual model request, never while merely queued behind a pending human
			// approval (IRIS-349): the run can genuinely wait up to 24h for that, and only an attempt that
			// is actively under way should ever be judged stuck.
			this.ctx.waitUntil(this.#armRunWatchdog());
			const now = Date.now();
			if (now - this.#typingAt < 4000) return; // Telegram shows "typing" for ~5 s
			this.#typingAt = now;
			const sent = this.#replies()?.typing();
			if (sent) this.ctx.waitUntil(sent);
		},
		schedules: this.ctx.id.name ? this.#schedulesFor(this.ctx.id.name) : undefined,
		fileTools: fileTools(this.#workspace),
		bash: this.env.IRIS_SANDBOX_ENABLED === "true" ? (command) => this.#runInSandbox(command) : undefined,
		browserTool: this.#browserTool(),
		stopBrowser: this.#browser
			? async () => {
					// shortcut: one browser per chat, so it stays open while another task has a run; give each task its own if they clash.
					if (new Set((await this.harness.pending()).map((operation) => operation.session)).size > 1) return "Left open: another task is running.";
					await this.#stopBrowsers();
				}
			: undefined,
		browserSetup: this.#browser ? this.#browserSetup() : undefined,
		liveView: this.#browser
			? { canSend: () => this.#canAskApproval(), liveUrl: () => this.#liveUrl(), send: async (text) => (await this.#replies()?.notice(text, { preview: false })) ?? false }
			: undefined,
		runCodeTool: this.env.LOADER ? runCodeTool(this.#workspace) : undefined,
		webFetchTool: webFetchTool({ binding: this.env.AI }),
		webSearchTool: webSearchTool({ binding: this.env.AI, ...webSearchProviderOption(this.env.IRIS_WEB_SEARCH_PROVIDER) }),
		approval: {
			request: (request) => this.#requestApproval(request),
			close: async (taskId) => this.#approvals.close(String(taskId)),
			canAsk: () => this.#canAskApproval(),
		},
		// limitedModel is recomputed fresh in #irisWithMcp(), which is what irisRegistry actually gets -
		// same reason skillsIndex is too (both depend on state that can change after construction).
		secrets: {
			list: () => this.env.IRIS_WORKSPACE.getByName("workspace").listSecrets(),
			get: (name) => this.env.IRIS_WORKSPACE.getByName("workspace").getSecret(name),
		},
		emailFrom: this.env.IRIS_EMAIL_FROM ?? "Iris <iris@example.com>",
		audio: { read: (path) => readAttachment(this.#workspace, path) },
		// Always touches the registry so the session list stays fresh; also traces to Langfuse when configured.
		// Fire-and-forget: a registry hiccup must not stop the turn from answering.
		onTurn: (messages) => {
			const sessionId = this.ctx.id.name;
			const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
			const touched = workspace
				.touchSession(sessionId ?? this.ctx.id.toString())
				.then(() => (sessionId ? workspace.publishSessionActivity(sessionId) : undefined))
				.catch((error) => console.error("touchSession failed", error));
			this.ctx.waitUntil(touched);
			if (!this.#langfuse) return;
			const trace = traceTurn(this.#langfuse, messages, {
				sessionId: sessionId ?? this.ctx.id.toString(),
				transportId: this.ctx.storage.kv.get<string>("transport") ?? "api",
				userId: this.#userId(),
			});
			if (!trace) return;
			const sent = trace.flush(); // never rejects
			this.ctx.waitUntil(sent);
			return sent;
		},
		memory: {
			read: async (scope: MemoryScope) => {
				if (scope === "chat") {
					return this.ctx.storage.sql.exec<{ content: string }>("SELECT content FROM iris_memory").toArray()[0]?.content ?? "";
				}
				const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
				if (scope === "global") return workspace.readMemory("global", "");
				const userId = this.#userId();
				return userId === undefined ? undefined : workspace.readMemory("user", userId);
			},
			write: async (scope: MemoryScope, mode, content) => {
				if (scope === "chat") {
					const current = this.ctx.storage.sql.exec<{ content: string }>("SELECT content FROM iris_memory").toArray()[0]?.content ?? "";
					const result = applyWrite(current, mode, content);
					if ("error" in result) return result.error;
					this.ctx.storage.sql.exec("DELETE FROM iris_memory");
					this.ctx.storage.sql.exec("INSERT INTO iris_memory VALUES (?, ?)", result.content, Date.now());
					return undefined;
				}
				const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
				if (scope === "global") return workspace.writeMemory("global", "", mode, content);
				const userId = this.#userId();
				return userId === undefined ? "This conversation has no user memory." : workspace.writeMemory("user", userId, mode, content);
			},
		},
		// shortcut: nothing writes "transport" yet, so every conversation is "api"; Telegram (M2.5) sets it.
		transportId: () => this.ctx.storage.kv.get<string>("transport") ?? "api",
		constitutionOverride: async () => {
			try {
				const value = await this.env.IRIS_WORKSPACE.getByName("workspace").getSetting("constitution_override");
				return typeof value === "string" ? value : undefined;
			} catch (error) {
				// A broken setting must not stop the conversation: fall back to the built-in constitution.
				console.error("constitution_override unreadable, using the built-in constitution", error);
				return undefined;
			}
		},
	};

	// Connects every configured MCP server fresh for this wake (never baked into the deploy), and folds the result
	// into #iris: its tools, and the ready server names for requires: mcp:<server> skills. A server that cannot be
	// reached is skipped with a warning by mcpBridge itself; this never throws.
	async #irisWithMcp(): Promise<IrisExtensionOptions> {
		const workspace = this.env.IRIS_WORKSPACE.getByName("workspace");
		const servers = await workspace.listMcpServers();
		const { tools: mcpTools, ready } = await mcpBridge(servers, { get: (name) => workspace.getSecret(name) });
		// send_email and transcribe_audio must not be offered as callable tools before their key
		// exists (#342): the agent otherwise claims "I can send email" and only fails at the
		// point of actually calling it, because #iris sets emailFrom/audio unconditionally.
		const secretNames = new Set((await workspace.listSecrets()).map((s) => s.name));
		const emailFrom = secretNames.has(SERVICES.resend.secret) ? this.#iris.emailFrom : undefined;
		const audio = secretNames.has(SERVICES.openai.secret) ? this.#iris.audio : undefined;
		return {
			...this.#iris,
			mcpTools,
			emailFrom,
			audio,
			// Not the #iris literal's own frozen-at-construction value (IRIS-334): a PUT /config/model
			// override updates this.#models.selectedProvider in place (#refreshModel), so this must be
			// read fresh here, at the point the registry is actually built for this turn.
			limitedModel: this.#models.selectedProvider === "workers-ai",
			skillsIndex: availableSkills(this.env, ready).map((skill) => ({ name: skill.name, description: skill.description })),
		};
	}

	readonly harness = new PiHarness({
		harness: async ({ storage, context, instrument }) => {
			// Opening can resume a run nothing submitted to this instance, so what a submit would load is loaded here.
			await this.#loadSecrets(); // before any tool output is masked
			await this.#loadModelOverride().catch((error) => console.error("model override failed; keeping the current model", error));
			return Harness.open(
				storage,
				instrument({ models: this.#models.models, registry: await irisRegistry(await this.#irisWithMcp(), this.env) }),
				context,
			);
		},
		// No maxTurns: no tool-round cap, matching core.
		defaults: { model: this.#models.model },
	});
	readonly lifecycle =
		this.#browser && this.#stealth
			? Lifecycle.install(this).use(this.#browser.browser).use(this.#stealth).use(this.harness)
			: Lifecycle.install(this).use(this.harness);

	readonly #approvals = new ApprovalStore(this.ctx.storage.sql, (taskId, key, approved) =>
		this.harness.signal(taskId, CommandApproval, key, { approved }),
	);

	/** Wipes every table in this object - pi's own, iris_memory, the workspace files. Called by IrisWorkspace.deleteSession(); idempotent, since wiping an already-empty object is a no-op. */
	async deleteConversation(): Promise<void> {
		// A running turn would open a new session behind the close, so it ends first.
		this.#approvals.clear();
		await this.#abortAll().catch((error) => console.error("could not stop the running turn", error));
		// Before the wipe, which forgets the session that would otherwise keep billing.
		await this.#stealth?.close().catch((error) => console.error("could not stop the browser", error));
		await this.#recorder.stop();
		await this.ctx.storage.deleteAll();
	}

	/** This conversation's chat id and the claimed owner's, for the approval-only-in-the-owner's-private-chat check. Undefined when either is unknowable (not Telegram, no destination, no claimed owner). */
	async #approvalChatIds(): Promise<{ chatId: number; ownerChatId: unknown } | undefined> {
		if (this.ctx.storage.kv.get<string>("transport") !== "telegram") return undefined;
		const destination = chatTarget(this.ctx.id.name);
		if (!destination) return undefined;
		const owner = await this.env.IRIS_WORKSPACE.getByName("workspace").getSetting("telegram_owner");
		return { chatId: destination.chatId, ownerChatId: typeof owner === "object" && owner !== null ? Reflect.get(owner, "chatId") : undefined };
	}

	/** Whether this exact conversation is the claimed owner's private chat - the only place a command approval can be asked or answered (IRIS-348). Re-derived every call, never cached, so nothing upstream can go stale and let a confirm-class command through unchecked. */
	async #canAskApproval(): Promise<boolean> {
		const ids = await this.#approvalChatIds();
		return ids !== undefined && ids.chatId > 0 && ids.ownerChatId === ids.chatId;
	}

	async #requestApproval(request: ApprovalRequest): Promise<void> {
		const ids = await this.#approvalChatIds();
		if (!ids) throw new Error("Command approval is available only in Telegram conversations.");
		const replies = this.#replies();
		if (!replies) throw new Error("Telegram is not configured to deliver command approval requests.");
		await this.#loadSecrets();
		await this.#approvals.request(request, {
			chatId: ids.chatId,
			ownerChatId: ids.ownerChatId,
			redact: redactKnownSecrets,
			send: (text, html) => replies.approval(text, html),
		});
	}

	/** Durably submits a prompt; `operationId` (the caller's X-Iris-Request-Id) makes a retry a no-op. */
	async submitMessage(text: string, operationId: string): Promise<{ accepted: boolean; task: number; switchedFrom?: number }> {
		return this.#inTurn(async () => {
			const moved = await this.#route(text, operationId);
			const receipt = await this.#submit(text, { operationId });
			return { accepted: receipt.accepted, task: this.#tasks.linked(`op:${operationId}`)!, switchedFrom: moved?.from };
		});
	}

	/** Waits up to `timeoutMs` for the operation to settle. The caller (router.ts) turns a thrown abort into a 504 - the run itself keeps going, readable later through getOperation. */
	async waitForMessage(operationId: string, timeoutMs: number): Promise<{ status: "done" | "unanswered"; text?: string; reason?: string; detail?: string }> {
		const result = await this.harness.session(this.#tasks.of(`op:${operationId}`)).wait(operationId, AbortSignal.timeout(timeoutMs));
		await this.#loadSecrets();
		return { status: result.status, text: answeredText(result), reason: mask(result.reason), detail: mask(await this.#failureDetail(operationId, result)) };
	}

	/** A non-blocking peek at one operation, for GET /sessions/:id/operations/:opId. */
	async getOperation(operationId: string): Promise<OperationStatus & { task?: number }> {
		return { ...(await this.#peek(operationId)), task: this.#tasks.linked(`op:${operationId}`) };
	}

	async #peek(operationId: string): Promise<OperationStatus> {
		const pending = await this.harness.pending();
		if (pending.some((p) => p.operationId === operationId)) return { status: "pending" };
		try {
			const result = await this.harness.session(this.#tasks.of(`op:${operationId}`)).wait(operationId, AbortSignal.timeout(OPERATION_PEEK_TIMEOUT_MS));
			await this.#loadSecrets();
			return result.status === "done"
				? { status: "done", text: answeredText(result) }
				: { status: "error", reason: mask(result.reason), detail: mask(await this.#failureDetail(operationId, result)) };
		} catch {
			// Neither queued/running nor settled within the peek window - an unknown or stale id. Pending is the honest "don't know yet" answer.
			return { status: "pending" };
		}
	}

	/**
	 * The real reason a run failed (IRIS-329): `PiHarness.wait()` only reports pi-durable's generic `reason`
	 * category (`model_error`, `no_model`, ...), not the model's own error text - pi-durable tracks that
	 * separately as `pi.live.runFailure.detail`, which this reads straight from the live view instead. A
	 * session runs one turn at a time, so by the time an `unanswered` wait resolves, no later run has had
	 * the chance to overwrite it; the `reason` match is a cheap extra guard against that race, not relied on alone.
	 */
	async #failureDetail(operationId: string, result: { status: string; reason?: string }): Promise<string | undefined> {
		if (result.status !== "unanswered") return undefined;
		const watch = await this.harness.session(this.#tasks.of(`op:${operationId}`)).watch();
		try {
			const runFailure = (watch.value.docs["pi.live"] as { runFailure?: { reason?: string; detail?: unknown } } | undefined)?.runFailure;
			const detail = runFailure?.reason === result.reason ? runFailure?.detail : undefined;
			return typeof detail === "string" ? detail : undefined;
		} finally {
			await watch.stop();
		}
	}

	/** Pi abort(): stops the in-flight runs, cleanly. */
	stopConversation(): Promise<boolean> {
		return this.abort();
	}

	/** Pi reset(): starts the active task's context afresh. Old entries stay stored behind the reset marker; messages() (getHistory) only sees what comes after it. */
	async resetConversation(handoff?: string): Promise<void> {
		await this.#inbox;
		return this.#reset(this.#tasks.active(), { handoff });
	}

	/** The active task's transcript since the newest reset, in core's log.jsonl shape - see messages.ts's toHistory() for why this isn't the raw EntryRecord[]. */
	async getHistory(): Promise<HistoryEntryWire[]> {
		const history = toHistory(await this.harness.session(this.#tasks.active()).messages());
		await this.#loadSecrets();
		return history.map((h) => ({ ...h, text: redactKnownSecrets(h.text) }));
	}

	/**
	 * A flagged simplification of core's inject-turn (see the M1.8 plan doc):
	 * core appends a silent log entry with no model call; PiHarness's surface
	 * has no "append, don't run" primitive, so this submits the note as a real
	 * (fast) turn under its own entry kind - visible in history like core's
	 * `[team]: ...` convention, but unlike core, the model does see it.
	 */
	async injectTurn(text: string, operationId: string): Promise<{ accepted: boolean }> {
		const receipt = await this.#submit(text, { operationId, entry: { kind: "iris.inject-turn", data: { text } } });
		return { accepted: receipt.accepted };
	}

	/** The active task's past runs since the newest reset, newest first. */
	async getActivity(limit: number, before?: number): Promise<string> {
		const turns: Turn[] = this.#events.turns(this.#tasks.active(), limit, before);
		await this.#loadSecrets(); // a secret stored since a run was recorded is masked too
		const events = (turn: Turn) => turn.events.map((event) => ({ id: event.seq, ...redactEvent(event, redactKnownSecrets), seq: undefined }));
		// A string: event data is `unknown`, which the RPC types cannot carry.
		return JSON.stringify({ turns: turns.map((turn) => ({ ...turn, events: events(turn) })) });
	}

	/**
	 * SSE stream of the active task (thinking/status/tool/final/file events, :ping keep-alive). `lastId` is the
	 * client's Last-Event-ID: what came after it is sent first. Without one, a run in progress is sent from its
	 * start, and an idle conversation sends only what happens next.
	 */
	streamEvents(lastId?: number): ReadableStream<Uint8Array> {
		const task = this.#tasks.active();
		const encoder = new TextEncoder();
		let ping: ReturnType<typeof setInterval> | undefined;
		let unsubscribe: (() => void) | undefined;
		let cancelled = false;
		return new ReadableStream<Uint8Array>({
			start: async (controller) => {
				const recording = await this.#recorder.ensure(task);
				if (cancelled) return;
				if (!recording) return controller.error(new Error("the stream is unavailable"));
				unsubscribe = this.#recorder.subscribe(task, lastId, {
					event: (event) => controller.enqueue(encoder.encode(formatSse(event, event.seq))),
					failed: (error) => {
						clearInterval(ping);
						controller.error(error);
					},
				});
				ping = setInterval(() => controller.enqueue(encoder.encode(SSE_PING)), 15_000);
			},
			cancel: () => {
				cancelled = true;
				clearInterval(ping);
				unsubscribe?.();
			},
		});
	}
}

const mask = (text: string | undefined) => (text === undefined ? undefined : redactKnownSecrets(text));

/**
 * A "done" operation's text for the API, with the same empty-answer fallback Telegram already gets
 * (IRIS-347): a run can answer with no text at all - a tool call it never followed up, or a cut-off
 * reasoning turn - and `result.text` is then `""`, not `undefined`. Left as-is, an API caller sees a bare
 * empty string with no signal that anything went wrong; this gives it the same clear notice a Telegram
 * user already gets instead.
 */
function answeredText(result: { status: string; text?: string }): string | undefined {
	if (result.status !== "done") return mask(result.text);
	const text = mask(result.text);
	return text === undefined || text === "" ? EMPTY_ANSWER_REPLY : text;
}
