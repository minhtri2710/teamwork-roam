// The cards of projects that wait for a person's approval: raised by `propose`, closed here once their project was
// decided, changed or is gone, also when that happened while the worker was away.
import {
	type Context,
	isChordError,
	type NativeWatchable,
	type RequestId,
	reportError,
	type Self,
	SessionRequests,
	SessionRequestWrites,
	until,
	untilAborted,
	withCancel,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import {
	defineDoc,
	raiseAsAgents,
	type ToolExecutionApi,
	WorkerRuntime,
	withRequestInvocation,
} from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ApprovalCard, type ProjectId, ProjectKind } from "../contract.ts";
import { teamworkPlugin } from "../plugin.ts";
import type { Project } from "./project.ts";

/** The cards not known to be closed, each with the project and the revision it asks about. */
const CardsDoc = defineDoc<{ cards: Record<string, { project: ProjectId; revision: number }> }>({
	kind: teamworkPlugin.id("cards"),
	version: 1,
	scope: "session",
	initial: () => ({ cards: {} }),
	checkpointWhen: () => true,
});

/** How much of a long goal the card shows; the project has all of it. */
const GOAL_MAX = 300;

type Held = { readonly thing: ProjectId; readonly depth: number; readonly project: NativeWatchable<Project> };

export class ApprovalCards {
	readonly #harness;
	readonly #runtime;
	#live: Context | undefined;
	#held: readonly Held[] = [];
	#stop = () => {};
	/** One at a time: a card being raised is not in the document yet. */
	#queue: Promise<unknown> = Promise.resolve();
	#swept = false;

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
				const now = await this.#waiting(project, context);
				if (now !== undefined) {
					const { revision } = now;
					const signs = [...now.request.objective];
					const goal = signs.length > GOAL_MAX ? `${signs.slice(0, GOAL_MAX - 1).join("")}…` : signs.join("");
					const { request } = await raiseAsAgents(
						ApprovalCard,
						{ input: { project, revision, goal }, why: "" },
						withRequestInvocation(api, context),
					);
					const { durable } = await this.#open(context);
					await durable.commit(async (tx) => {
						(await tx.doc(CardsDoc)).cards[request] = { project, revision };
					}, context);
				}
				await this.#tidy(context);
			});
		} catch (error) {
			context.abortSignal?.throwIfAborted();
			reportError("teamwork: a project's card", error, context);
		}
	}

	/** Follows the projects the session holds in place of those before. */
	follow(held: readonly Held[]): void {
		this.#held = held;
		this.#stop();
		if (this.#live === undefined) return;
		const { context, cancel } = withCancel(this.#live);
		this.#stop = () => cancel();
		const tidy = () => this.#run(context, () => this.#next(() => this.#tidy(context)));
		tidy();
		for (const { project } of held)
			this.#run(context, async () => {
				const watch = await project.watch(context);
				watch.start(async (call) => {
					if (call.kind === "value") tidy();
				});
				// Changed before the watch began.
				tidy();
			});
	}

	/** Closes the cards that ask about nothing any more. */
	async #tidy(context: Context): Promise<void> {
		const { durable } = await this.#open(context);
		const { host, session } = this.#runtime.value;
		const cards = (await durable.snapshot(CardsDoc, context))?.cards ?? {};
		const known = Object.keys(cards) as RequestId[];
		const over: RequestId[] = [];
		if (!this.#swept) {
			// Raised right before the worker ended, so the document never heard of it.
			const { rows } = await host.root(
				async (ctx) => (await ctx.get(SessionRequests, { session })).page({ closed: false, limit: 100 }, ctx),
				context,
			);
			for (const { request, type } of rows)
				if (type === ApprovalCard.name && cards[request] === undefined) over.push(request);
		}
		for (const request of known) {
			const { project, revision } = cards[request]!;
			if ((await this.#waiting(project, context))?.revision !== revision) over.push(request);
		}
		if (over.length > 0) {
			await host.root(async (ctx) => {
				const writes = await ctx.get(SessionRequestWrites, { session });
				for (const request of over) await writes.withdraw({ request }, ctx);
			}, context);
			await durable.commit(async (tx) => {
				const doc = await tx.doc(CardsDoc);
				for (const request of over) delete doc.cards[request];
			}, context);
		}
		this.#swept = true;
	}

	/** Project `thing` as the server has it, if it lives in this session and waits for a person's approval. */
	async #waiting(thing: ProjectId, context: Context): Promise<Project | undefined> {
		if (this.#held.some((one) => one.thing === thing && one.depth !== 0)) return undefined;
		const { host, session } = this.#runtime.value;
		try {
			const now = await host.root(async (ctx) => {
				const ref = await ctx.get(ProjectKind.contract, { workspace: session, thing });
				return withTicks(ref, "read")?.project.value;
			}, context);
			return now?.status === "draft" && now.note === null ? now : undefined;
		} catch (error) {
			if (isChordError(error) && error.code === "forbidden") return undefined;
			throw error;
		}
	}

	#next<T>(act: () => Promise<T>): Promise<T> {
		const mine = this.#queue.then(act);
		this.#queue = mine.catch(() => {});
		return mine;
	}

	#run(context: Context, act: () => Promise<void>): void {
		act().catch((error) => {
			// They stay in the document for the next change or the worker's next start.
			if (context.abortSignal?.aborted !== true) reportError("teamwork: closing a project's card", error, context);
		});
	}

	async #open(context: Context) {
		return (await until(this.#harness, (open) => open !== undefined, context))!;
	}
}
