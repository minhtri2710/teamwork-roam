// The cards of projects that wait for a person: for approval, raised by `propose`, and those blocked or failed, raised here
// from the project as it is. All are closed here once their project is known to be decided, changed or gone, also when that
// happened while the worker was away.
import { randomInt } from "node:crypto";
import {
	type Context,
	isChordError,
	ManagedThingsList,
	type NativeWatchable,
	type RequestId,
	reportError,
	type Self,
	SessionRequests,
	SessionRequestWrites,
	sleep,
	until,
	untilAborted,
	Workspace,
	withCancel,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { defineDoc, type ToolExecutionApi, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { ApprovalCard, HaltCard, type ProjectId, ProjectKind } from "../contract.ts";
import { teamworkPlugin } from "../plugin.ts";
import type { Project } from "./project.ts";

/** A card: the project it asks about, and the call that raises it. */
export type Card = {
	project: ProjectId;
	/** Missing until the project could be read. */
	asks?: { revision: number; goal: string };
	/** The card of a project that is blocked or failed; a version before those takes it for an approval that is over. */
	halt?: "blocked" | "failed";
	conversation: string;
	toolCall: string;
	invocation: string;
	/** Missing until it is known to be raised. Raised again for the same call, it is the same request. */
	request?: RequestId;
};

/** The cards not known to be closed, by their call. Each is noted before it is raised, so that none is forgotten. */
export const CardsDoc = defineDoc<{ cards: Record<string, Card> }>({
	kind: teamworkPlugin.id("cards"),
	version: 1,
	scope: "session",
	initial: () => ({ cards: {} }),
	checkpointWhen: () => true,
});

/** How much of a long goal the card shows; the project has all of it. */
const GOAL_MAX = 300;
/** The first wait before a project that could not be read is looked at again; each next one is twice as long. */
const AGAIN_MS = 1_000;

/** Whether `error` may pass by waiting. After any other, the cards are looked at with the next change or start only. */
const passing = (error: unknown) =>
	isChordError(error) && !isChordError(error, "invalid") && !isChordError(error, "forbidden");

/** Far from those the session's calls count from 1: no call waits for a halt card's end. */
const newInvocation = () => String(randomInt(2 ** 40, 2 ** 48 - 1));

const forApproval = ({ status, note }: Project) => status === "draft" && note === null;

type Held = { readonly thing: ProjectId; readonly depth: number; readonly project: NativeWatchable<Project> };

export class ApprovalCards {
	readonly #harness;
	readonly #settings;
	readonly #runtime;
	#live: Context | undefined;
	#held: readonly Held[] = [];
	#stop = () => {};
	#stopLook = () => {};
	/** Whether the next look also asks how halts' cards ended: once for a start and for each run, so none comes back at once. */
	#ask = true;
	/** The cards whose own question failed: only those are asked about again without a new run. */
	readonly #unasked = new Set<string>();
	/** One at a time: two could raise or close the same card. */
	#queue: Promise<unknown> = Promise.resolve();

	constructor(self: Self) {
		this.#harness = self.registry(SessionHarness);
		this.#settings = self.registry(SessionSettings);
		this.#runtime = self.registry(WorkerRuntime);
		self.onLive(async (live) => {
			this.#live = live;
			this.follow(this.#held);
			await untilAborted(live);
			this.#live = undefined;
		});
	}

	/** Raises the card of `project` in place of its earlier one. Without a card the project waits all the same. */
	async raise(project: ProjectId, api: ToolExecutionApi, context: Context): Promise<void> {
		try {
			await this.#next(async () => {
				const call = {
					conversation: String(api.conversationId),
					toolCall: api.callId,
					invocation: String(api.taskId),
				};
				const { durable } = await this.#open(context);
				await durable.commit(async (tx) => {
					const { cards } = await tx.doc(CardsDoc);
					cards[Object.values(call).join(":")] = { project, ...call };
				}, context);
				if (!(await this.#tidy(context))) this.#look();
			});
		} catch (error) {
			context.abortSignal?.throwIfAborted();
			reportError("teamwork: a project's card", error, context);
			this.#look();
		}
	}

	/** Follows the projects the session holds in place of those before. */
	follow(held: readonly Held[]): void {
		this.#held = held;
		this.#stop();
		if (this.#live === undefined) return;
		const { context, cancel } = withCancel(this.#live);
		this.#stop = () => cancel();
		this.#look();
		for (const { project } of held)
			this.#run(context, async () => {
				const watch = await project.watch(context);
				watch.start(async (call) => {
					if (call.kind === "value") this.#look();
				});
				// Changed before the watch began.
				this.#look();
			});
	}

	/** A run of the session ended: a halt's card that no person closed, as an agent or the session's archive did, comes again. */
	askAgain(): void {
		this.#ask = true;
		this.#look();
	}

	/** Looks at all cards now, and again later while a project can't be read: ever more seldom, so the worker may sleep. */
	#look(): void {
		this.#stopLook();
		const live = this.#live;
		if (live === undefined) return;
		const { context, cancel } = withCancel(live);
		this.#stopLook = () => cancel();
		this.#run(context, async () => {
			for (let wait = AGAIN_MS; ; wait *= 2) {
				// To its end, also when a later look comes: cut off in a write, the server reports an error.
				const all = await this.#next(() => this.#tidy(live)).catch((error) => {
					live.abortSignal?.throwIfAborted();
					reportError("teamwork: the projects' cards", error, context);
					return !passing(error);
				});
				if (all) return;
				await sleep(wait, context);
			}
		});
	}

	/** Raises the cards that are only noted, and closes those that ask about nothing any more; false: look again soon. */
	async #tidy(context: Context): Promise<boolean> {
		context.abortSignal?.throwIfAborted();
		const { durable } = await this.#open(context);
		await this.#noteHalts(context);
		const { host, session } = this.#runtime.value;
		let all = true;
		const allCards = Object.entries((await durable.snapshot(CardsDoc, context))?.cards ?? {});
		const run = this.#ask;
		this.#ask = false;
		for (const [key, noted] of allCards) {
			let card = noted;
			const ask = this.#unasked.delete(key) || run;
			let asking = false;
			const now = await this.#stateOf(card.project, context);
			if (now === "unknown") {
				all = false;
				if (ask) this.#unasked.add(key);
				continue;
			}
			let { asks } = card;
			if (asks === undefined) {
				if (now !== "over" && forApproval(now)) {
					const signs = [...now.request.objective];
					const goal = signs.length > GOAL_MAX ? `${signs.slice(0, GOAL_MAX - 1).join("")}…` : signs.join("");
					asks = { revision: now.revision, goal };
				}
				const first = await durable.commit(async (tx) => {
					const { cards } = await tx.doc(CardsDoc);
					// Another call's card may ask about this revision already.
					const asked = Object.values(cards).some(
						(one) =>
							one.project === card.project && one.asks !== undefined && one.asks.revision === asks?.revision,
					);
					if (asks === undefined || asked) delete cards[key];
					else cards[key] = { ...card, asks };
					return !asked;
				}, context);
				if (asks === undefined || !first) continue;
			}
			const { halt } = card;
			const over =
				now === "over" ||
				(halt === undefined ? !forApproval(now) || now.revision !== asks.revision : now.status !== halt);
			if (!over && card.request !== undefined && !(ask && halt !== undefined)) continue;
			try {
				if (!over && card.request !== undefined) {
					const { request, ...rest } = card;
					asking = true;
					const { status } = await host.root(
						async (ctx) => (await ctx.get(SessionRequests, { session })).read({ request }, ctx),
						context,
					);
					// What a person answered or declined stays so.
					if (status !== "closed" && status !== "expired") continue;
					card = { ...rest, invocation: newInvocation() };
					const mine = await durable.commit(async (tx) => {
						const { cards } = await tx.doc(CardsDoc);
						if (cards[key]?.request !== request) return false;
						cards[key] = card;
						return true;
					}, context);
					if (!mine) continue;
					asking = false;
				}
				const request = await host.root(async (ctx) => {
					const writes = await ctx.get(SessionRequestWrites, { session });
					const { project, conversation, toolCall, invocation } = card;
					const type = halt === undefined ? ApprovalCard.name : HaltCard.name;
					const input: Record<string, string | number> =
						halt === undefined ? { project, ...asks } : { project, status: halt };
					const origin = { conversation, toolCall };
					const raise = { type, input, why: "", origin, invocation };
					const id = card.request ?? (await writes.raise(raise, ctx)).request;
					if (over) await writes.withdraw({ request: id }, ctx);
					return id;
				}, context);
				const mine = await durable.commit(async (tx) => {
					const { cards } = await tx.doc(CardsDoc);
					if (cards[key]?.invocation !== card.invocation) return false;
					if (over) delete cards[key];
					else cards[key] = { ...card, asks, request };
					return true;
				}, context);
				// Another card was noted meanwhile, by the plugin's code from before a reload: that one stays.
				if (!mine)
					await host.root(async (ctx) => {
						await (await ctx.get(SessionRequestWrites, { session })).withdraw({ request }, ctx);
					}, context);
			} catch (error) {
				context.abortSignal?.throwIfAborted();
				reportError(`teamwork: the card of project ${card.project}`, error, context);
				// The others go on.
				if (!passing(error)) continue;
				all = false;
				if (asking) this.#unasked.add(key);
			}
		}
		return all;
	}

	/** Notes a card for each project of this session that is blocked or failed and has none. */
	async #noteHalts(context: Context): Promise<void> {
		const { durable } = await this.#open(context);
		const cards = (await durable.snapshot(CardsDoc, context))?.cards ?? {};
		const missing = this.#held.flatMap(({ thing, depth, project: { value } }) => {
			const { status, revision } = value;
			if (depth !== 0 || (status !== "blocked" && status !== "failed")) return [];
			const key = `${thing}:${status}`;
			return cards[key] === undefined ? [{ key, project: thing, halt: status, revision }] : [];
		});
		if (missing.length === 0) return;
		const settings = await until(this.#settings, (now) => now?.known === true || now?.ended === true, context);
		if (settings?.known !== true) return;
		await durable.commit(async (tx) => {
			const { cards } = await tx.doc(CardsDoc);
			for (const { key, project, halt, revision } of missing)
				cards[key] ??= {
					project,
					halt,
					asks: { revision, goal: "" },
					conversation: settings.main,
					toolCall: "halt",
					invocation: newInvocation(),
				};
		}, context);
	}

	/** Project `thing` as it is, `over` once nobody decides on it here; `unknown` when nobody can say now. */
	async #stateOf(thing: ProjectId, context: Context): Promise<Project | "over" | "unknown"> {
		if (this.#held.some((one) => one.thing === thing && one.depth !== 0)) return "over";
		const { host, session: workspace } = this.#runtime.value;
		try {
			const now = await host.root(async (ctx) => {
				const ref = await ctx.get(ProjectKind.contract, { workspace, thing });
				return withTicks(ref, "read")?.project.value;
			}, context);
			if (now !== undefined) return now;
		} catch (error) {
			if (!isChordError(error)) throw error;
			context.abortSignal?.throwIfAborted();
		}
		// Removed, or only not to be read: who may move things here is shown also those they can't read.
		try {
			return await host.root(async (ctx) => {
				const { list } = await ctx.get(ManagedThingsList, { workspace, kind: ProjectKind.name, from: "here" });
				const { rows } = await until(list, () => true, ctx);
				const sees = withTicks(await ctx.get(Workspace, { workspace }), "move") !== undefined;
				return sees && rows.every((row) => row.thing !== thing) ? "over" : "unknown";
			}, context);
		} catch (error) {
			if (!isChordError(error)) throw error;
			context.abortSignal?.throwIfAborted();
			return "unknown";
		}
	}

	#next<T>(act: () => Promise<T>): Promise<T> {
		const mine = this.#queue.then(act);
		this.#queue = mine.catch(() => {});
		return mine;
	}

	#run(context: Context, act: () => Promise<void>): void {
		act().catch((error) => {
			if (context.abortSignal?.aborted !== true) reportError("teamwork: following a project", error, context);
		});
	}

	async #open(context: Context) {
		return (await until(this.#harness, (open) => open !== undefined, context))!;
	}
}
