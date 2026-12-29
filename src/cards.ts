// The cards of projects that wait for a person's approval: raised by `propose`, closed here once their project is known to
// be decided, changed or gone, also when that happened while the worker was away.
import {
	type Context,
	isChordError,
	ManagedThingsList,
	type NativeWatchable,
	type RequestId,
	reportError,
	type Self,
	SessionRequestWrites,
	sleep,
	until,
	untilAborted,
	Workspace,
	withCancel,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { defineDoc, type ToolExecutionApi, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ApprovalCard, type ProjectId, ProjectKind } from "../contract.ts";
import { teamworkPlugin } from "../plugin.ts";
import type { Project } from "./project.ts";

/** A card: the project it asks about, and the call that raises it. */
export type Card = {
	project: ProjectId;
	/** Missing until the project could be read. */
	asks?: { revision: number; goal: string };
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

type Held = { readonly thing: ProjectId; readonly depth: number; readonly project: NativeWatchable<Project> };

export class ApprovalCards {
	readonly #harness;
	readonly #runtime;
	#live: Context | undefined;
	#held: readonly Held[] = [];
	#stop = () => {};
	#stopLook = () => {};
	/** One at a time: two could raise or close the same card. */
	#queue: Promise<unknown> = Promise.resolve();

	constructor(self: Self) {
		this.#harness = self.registry(SessionHarness);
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

	/** Looks at all cards now, and again later while a project can't be read: ever more seldom, so the worker may sleep. */
	#look(): void {
		this.#stopLook();
		if (this.#live === undefined) return;
		const { context, cancel } = withCancel(this.#live);
		this.#stopLook = () => cancel();
		this.#run(context, async () => {
			for (let wait = AGAIN_MS; ; wait *= 2) {
				const all = await this.#next(() => this.#tidy(context)).catch((error) => {
					context.abortSignal?.throwIfAborted();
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
		const { host, session } = this.#runtime.value;
		let all = true;
		for (const [key, card] of Object.entries((await durable.snapshot(CardsDoc, context))?.cards ?? {})) {
			const now = await this.#stateOf(card.project, context);
			if (now === "unknown") {
				all = false;
				continue;
			}
			let { asks } = card;
			if (asks === undefined) {
				if (now !== "over") {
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
			const over = now === "over" || now.revision !== asks.revision;
			if (!over && card.request !== undefined) continue;
			try {
				const request = await host.root(async (ctx) => {
					const writes = await ctx.get(SessionRequestWrites, { session });
					const { project, conversation, toolCall, invocation } = card;
					const input = { project, ...asks };
					const origin = { conversation, toolCall };
					const raise = { type: ApprovalCard.name, input, why: "", origin, invocation };
					const id = card.request ?? (await writes.raise(raise, ctx)).request;
					if (over) await writes.withdraw({ request: id }, ctx);
					return id;
				}, context);
				await durable.commit(async (tx) => {
					const { cards } = await tx.doc(CardsDoc);
					if (over) delete cards[key];
					else cards[key] = { ...card, asks, request };
				}, context);
			} catch (error) {
				context.abortSignal?.throwIfAborted();
				reportError(`teamwork: the card of project ${card.project}`, error, context);
				// The others go on.
				if (passing(error)) all = false;
			}
		}
		return all;
	}

	/** Project `thing` while it waits here for a person's approval; `unknown` when nobody can say now. */
	async #stateOf(thing: ProjectId, context: Context): Promise<Project | "over" | "unknown"> {
		if (this.#held.some((one) => one.thing === thing && one.depth !== 0)) return "over";
		const { host, session: workspace } = this.#runtime.value;
		try {
			const now = await host.root(async (ctx) => {
				const ref = await ctx.get(ProjectKind.contract, { workspace, thing });
				return withTicks(ref, "read")?.project.value;
			}, context);
			if (now !== undefined) return now.status === "draft" && now.note === null ? now : "over";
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
