// The cards of projects that are blocked or failed, in a real session worker: one for each, closed once a person resumed or
// stopped the project or it is gone, also when that happened while the worker was away.
import assert from "node:assert/strict";
import { after, before, beforeEach, it, mock, type TestContext } from "node:test";
import {
	ChordError,
	type Context,
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	Request,
	type RequestId,
	SessionRequests,
	SessionRequestWrites,
	sleep,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage } from "@earendil-works/pi-roam/v1/worker";
import { ApprovalCard, HaltCard, type ProjectId, ProjectKind } from "../contract.ts";
import { CardsDoc } from "../src/cards.ts";
import { inTime } from "./in-time.ts";
import { type LevelsSession, levelsSession } from "./levels-session.ts";

type Call = Ctx<PiRoamPrincipal>;
const OBJECTIVE = "A secret greeter";
const REASON = "The secret key is missing";
const BLOCKED = "A project is blocked and waits for you.";
const FAILED = "A project failed and waits for you.";

let s: LevelsSession;
before(async () => {
	s = await inTime("the session", levelsSession("without Utils"));
	// Neither a card's entry nor a decision reaches the session: its server would start a worker for that, a second one
	// beside the harness's.
	const deaf: Record<string, object> = {
		[SessionControl.name]: { send: async () => null },
		"pi.sessions.deliveries": { deliver: async () => ({ kind: "gone" }) },
	};
	const { host } = s.server;
	const root = host.root.bind(host);
	mock.method(host, "root", (act: (ctx: Call) => Promise<unknown>, ...more: [never]) =>
		root(
			async (ctx) => {
				const get = ctx.get.bind(ctx) as (contract: { name: string }, params: unknown) => unknown;
				const seen = (contract: { name: string }, params: unknown) => deaf[contract.name] ?? get(contract, params);
				Object.defineProperty(ctx, "get", { value: seen });
				return act(ctx);
			},
			...more,
		),
	);
});
after(() => s && inTime("the end", s.close()));
const restart = () => inTime("the restart", s.h.restart(context));

const asOwner = async <T>(act: (ctx: Call) => Promise<T>) =>
	inTime(
		"a person's step",
		owner(s.server, context)
			.then((person) => s.server.client(person, context))
			.then((client) => client.root(act, context)),
	);
const at = (thing: ProjectId) => ({ workspace: s.h.workspace, thing });
type Work = NonNullable<ReturnType<typeof workOf>>;
const workOf = (ref: Awaited<ReturnType<typeof refOf>>) => withTicks(ref, "work");
const refOf = (project: ProjectId, ctx: Call) => ctx.get(ProjectKind.contract, at(project));
/** A step of the session's agents. */
const work = (project: ProjectId, step: (work: Work, ctx: Call) => Promise<unknown>) =>
	inTime(
		"an agent's step",
		s.server.host.root(async (ctx) => step(workOf(await refOf(project, ctx))!, ctx), context),
	);
const decide = (project: ProjectId, step: "resume" | "stop") =>
	asOwner(async (ctx) => withTicks(await refOf(project, ctx), "decide")![step]({ note: "" }, ctx));
const halt = (project: ProjectId, status: "blocked" | "failed") =>
	work(project, (to, ctx) => to.halt({ status, reason: REASON }, ctx));
const remove = (project: ProjectId) =>
	asOwner(async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: s.h.workspace }), "move")!;
		await place.removeThing({ thing: project }, ctx);
	});

/** A project a person approved, with a plan. */
async function running(): Promise<ProjectId> {
	const requirements = [{ id: "R1", text: "Greets", check: "run it" }];
	const input = { kind: "general" as const, objective: OBJECTIVE, requirements, ruledOut: [] };
	const by = { kind: "plugin", plugin: ids.plugin("beowulf.teamwork") } as const;
	const { thing } = await s.server.host.root(
		async (ctx) =>
			makeThing(
				await ctx.get(Things, {}),
				ProjectKind,
				{ workspace: s.h.workspace, name: "Secret", input, by },
				ctx,
			),
		context,
	);
	await asOwner(async (ctx) => withTicks(await refOf(thing, ctx), "decide")!.approve({ revision: 1 }, ctx));
	const milestones = [{ title: "Greet", goal: "It greets", requirements: ["R1"] }];
	await work(thing, (to, ctx) => to.plan({ milestones }, ctx));
	return thing;
}

/** The session's cards, oldest first. */
const cards = () =>
	s.h.host.root(async (ctx) => {
		const requests = await ctx.get(SessionRequests, { session: s.h.session });
		const pages = await Promise.all([false, true].map((closed) => requests.page({ closed, limit: 100 }, ctx)));
		return pages.flatMap(({ rows }) => rows).sort((a, b) => (a.request < b.request ? -1 : 1));
	}, context);
let earlier: readonly RequestId[] = [];
beforeEach(async () => {
	earlier = (await inTime("the cards", cards())).map(({ request }) => request);
});
const fresh = async () =>
	(await inTime("the cards", cards())).filter(
		({ request, type }) => type === HaltCard.name && !earlier.includes(request),
	);
const view = (request: RequestId) =>
	asOwner(async (ctx) => withTicks(await ctx.get(Request, { request }), "view")!.read({}, ctx));
/** Waits until the case's open cards say `wanted`, and stay so; how many it had in all. */
async function waits(...wanted: string[]): Promise<number> {
	const now = async () => {
		const open = (await fresh()).filter(({ status }) => status === "open");
		return Promise.all(open.map(async ({ request }) => (await view(request)).description));
	};
	for (const end = Date.now() + 15_000; (await now()).join() !== wanted.join(); await sleep(50, context))
		if (Date.now() > end) assert.deepEqual(await now(), wanted);
	await sleep(400, context);
	assert.deepEqual(await now(), wanted);
	return (await fresh()).length;
}

for (const [status, words] of [
	["blocked", BLOCKED],
	["failed", FAILED],
] as const)
	it(`asks once for a project that is ${status}, says nothing of it, and closes once it is resumed`, async () => {
		const project = await running();
		assert.equal(await waits(), 0);
		await halt(project, status);
		assert.equal(await waits(words), 1);
		const { input, ...rest } = await view((await fresh())[0]!.request);
		assert.deepEqual(input, { project, status });
		for (const secret of [OBJECTIVE, REASON, "Secret"]) assert.ok(!JSON.stringify(rest).includes(secret), secret);
		await decide(project, "resume");
		await waits();
		// Halted anew: another wait.
		await halt(project, status);
		assert.equal(await waits(words), 2);
		await remove(project);
		await waits();
	});

it("asks after the last round that failed, not before, and closes once the project is stopped", async () => {
	const project = await running();
	for (const run of [1, 2, 3]) {
		assert.equal(await waits(), 0);
		await work(project, (to, ctx) => to.openRound({ run, evidence: "ran it" }, ctx));
		const verdicts = [{ gate: "critic" as const, pass: false, summary: "No" }];
		await work(project, (to, ctx) => to.closeRound({ run, verdicts }, ctx));
	}
	assert.equal(await waits(BLOCKED), 1);
	// A rerun of the last call changes nothing but the revision.
	await work(project, (to, ctx) => to.openRound({ run: 3, evidence: "ran it" }, ctx));
	assert.equal(await waits(BLOCKED), 1);
	await decide(project, "stop");
	await waits();
	await remove(project);
});

it("keeps one card over a restart, and closes it when the project was resumed during one", async () => {
	const project = await running();
	await halt(project, "blocked");
	await waits(BLOCKED);
	await restart();
	assert.equal(await waits(BLOCKED), 1);
	const restarted = restart();
	await decide(project, "resume");
	await restarted;
	await waits();
	await remove(project);
});

it("asks once for a project halted while the worker was away, and closes that of one removed then", async () => {
	const project = await running();
	const restarted = restart();
	await halt(project, "failed");
	await restarted;
	assert.equal(await waits(FAILED), 1);
	const again = restart();
	await remove(project);
	await again;
	await waits();
});

it("finds the card again that a worker raised right before it ended", async () => {
	const project = await running();
	await halt(project, "blocked");
	await waits(BLOCKED);
	const { durable } = await inTime("the harness", s.h.harness(context));
	const noted = durable.commit(async (tx) => {
		const mine = Object.values((await tx.doc(CardsDoc)).cards).filter((card) => card.project === project);
		assert.equal(mine.length, 1);
		for (const card of mine) delete card.request;
	}, context);
	await inTime("the note", noted);
	await restart();
	assert.equal(await waits(BLOCKED), 1);
	await remove(project);
	await waits();
});

it("asks no second time after a person declined the card, and never for an approval", async () => {
	const project = await running();
	await halt(project, "blocked");
	await waits(BLOCKED);
	const { request } = (await fresh())[0]!;
	await asOwner(async (ctx) => withTicks(await ctx.get(Request, { request }), "respond")!.decline({}, ctx));
	await waits();
	await run();
	assert.equal(await waits(), 1);
	await restart();
	assert.equal(await waits(), 1);
	await remove(project);
	assert.deepEqual(
		(await cards()).filter(({ type }) => type === ApprovalCard.name),
		[],
	);
	assert.deepEqual(s.h.errors, []);
});

/** A run of the session's agent. */
async function run() {
	s.h.respond([fauxAssistantMessage("Done.")]);
	await inTime("the agent's turn", s.h.ask("go", context));
}

it("asks again after the session's next run when no person closed the card, once for each run", async () => {
	const project = await running();
	await halt(project, "blocked");
	assert.equal(await waits(BLOCKED), 1);
	for (const more of [1, 2]) {
		const { request } = (await fresh()).at(-1)!;
		await s.h.host.root(async (ctx) => {
			await (await ctx.get(SessionRequestWrites, { session: s.h.session })).withdraw({ request }, ctx);
		}, context);
		// What changes in a project brings none: only a run's end does.
		await remove(await running());
		assert.equal(await waits(), more);
		await run();
		assert.equal(await waits(BLOCKED), more + 1);
	}
	await run();
	assert.equal(await waits(BLOCKED), 3);
	await decide(project, "resume");
	await waits();
	await run();
	assert.equal(await waits(), 3);
	await remove(project);
});

it("asks again once an archived session is restored", async () => {
	const project = await running();
	await halt(project, "failed");
	await waits(FAILED);
	const { request } = (await fresh())[0]!;
	const pi = await s.server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	for (const archived of [true, false])
		await asOwner(async (ctx) => {
			const place = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
			await place.archiveWorkspace({ workspace: s.h.workspace, archived }, ctx);
		});
	assert.equal((await view(request)).outcome?.kind, "closed");
	await restart();
	assert.equal(await waits(FAILED), 2);
	await remove(project);
	await waits();
});

it("closes a card to the end when its project changes again meanwhile", async (test) => {
	const project = await running();
	await halt(project, "blocked");
	await waits(BLOCKED);
	const { host } = s.h;
	const root = host.root.bind(host);
	const cut: boolean[] = [];
	let changed = false;
	const mock = test.mock.method(host, "root", (act: (ctx: Call) => Promise<unknown>, from: Context) =>
		root(async (ctx) => {
			const get = ctx.get.bind(ctx) as (contract: { name: string }, params: unknown) => Promise<object>;
			const seen = async (contract: { name: string }, params: unknown) => {
				const ref = await get(contract, params);
				if (contract.name !== SessionRequestWrites.name) return ref;
				const writes = ref as { withdraw(args: object, ctx: Call): Promise<unknown> };
				return {
					withdraw: async (args: object, ctx: Call) => {
						// The next change is there before the card is closed.
						const first = !changed;
						changed = true;
						if (first) await work(project, (to, ctx) => to.own({ workers: [] }, ctx));
						await sleep(500, context);
						cut.push(from.abortSignal?.aborted === true);
						return writes.withdraw(args, ctx);
					},
				};
			};
			Object.defineProperty(ctx, "get", { value: seen });
			return act(ctx);
		}, from),
	);
	await decide(project, "resume");
	await waits();
	mock.mock.restore();
	assert.deepEqual(cut, [false]);
	await remove(project);
});

/** Until `end`, `raise` stands before each card the worker raises for `of`. */
function raising(test: TestContext, of: ProjectId, raise: (ask: Ask, writes: Writes, ctx: Call) => Promise<unknown>) {
	const { host } = s.h;
	const root = host.root.bind(host);
	const mock = test.mock.method(host, "root", (act: (ctx: Call) => Promise<unknown>, from: Context) =>
		root(async (ctx) => {
			const get = ctx.get.bind(ctx) as (contract: { name: string }, params: unknown) => Promise<object>;
			const seen = async (contract: { name: string }, params: unknown) => {
				const ref = await get(contract, params);
				if (contract.name !== SessionRequestWrites.name) return ref;
				const writes = ref as Writes;
				return {
					raise: (ask: Ask, ctx: Call) =>
						ask.input.project === of ? raise(ask, writes, ctx) : writes.raise(ask, ctx),
					withdraw: (args: object, ctx: Call) => writes.withdraw(args, ctx),
				};
			};
			Object.defineProperty(ctx, "get", { value: seen });
			return act(ctx);
		}, from),
	);
	return { end: () => mock.mock.restore() };
}
type Ask = { input: { project: ProjectId }; invocation: string };
type Writes = {
	raise(ask: Ask, ctx: Call): Promise<{ request: RequestId }>;
	withdraw(args: object, ctx: Call): Promise<unknown>;
};

it("brings no card back without a run while another one can't be raised", async (test) => {
	const [project, failing] = [await running(), await running()];
	await halt(project, "blocked");
	const length = await waits(BLOCKED);
	let tries = 0;
	const stubbed = raising(test, failing, async () => {
		tries++;
		throw new ChordError({ code: "unavailable", reason: "busy", message: "Not now" });
	});
	const said = test.mock.method(console, "error", () => {});
	await halt(failing, "failed");
	await run();
	for (const end = Date.now() + 9_000; Date.now() < end; await sleep(100, context)) {
		const { status, request } = (await fresh()).at(-1)!;
		if (status === "open")
			await s.h.host.root(async (ctx) => {
				await (await ctx.get(SessionRequestWrites, { session: s.h.session })).withdraw({ request }, ctx);
			}, context);
	}
	assert.ok(tries > 3, String(tries));
	const more = (await fresh()).length - length;
	assert.ok(more <= 1, `${more} came back`);
	stubbed.end();
	await waits(FAILED);
	said.mock.restore();
	await remove(project);
	await remove(failing);
	await waits();
});

it("takes back a card it raised when another one was noted for the halt meanwhile", async (test) => {
	const project = await running();
	const { durable } = await inTime("the harness", s.h.harness(context));
	let other: RequestId | undefined;
	const stubbed = raising(test, project, async (ask, writes, ctx) => {
		const invocation = "123456";
		other = (await writes.raise({ ...ask, invocation }, ctx)).request;
		await durable.commit(async (tx) => {
			for (const one of Object.values((await tx.doc(CardsDoc)).cards))
				if (one.project === project) Object.assign(one, { invocation, request: other });
		}, context);
		return writes.raise(ask, ctx);
	});
	await halt(project, "blocked");
	await waits(BLOCKED);
	stubbed.end();
	const open = (await fresh()).filter(({ status }) => status === "open");
	assert.deepEqual(
		open.map(({ request }) => request),
		[other],
	);
	await remove(project);
	await waits();
	assert.deepEqual(s.h.errors, []);
});
