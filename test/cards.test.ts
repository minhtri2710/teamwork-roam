// The cards of projects that wait for approval, in a real session worker: one for the request there is now, closed once
// the project is decided, changed or gone, also when that happened while the worker was away.
import assert from "node:assert/strict";
import { after, before, it, type TestContext } from "node:test";
import {
	type Context,
	type Ctx,
	BACKGROUND_CONTEXT as context,
	forbidden,
	ManagedThingsList,
	type PiRoamPrincipal,
	Request,
	type RequestId,
	SessionRequests,
	sleep,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { owner } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { ApprovalCard, type ProjectId, ProjectKind } from "../contract.ts";
import { type Card, CardsDoc } from "../src/cards.ts";
import { inTime } from "./in-time.ts";
import { type LevelsSession, levelsSession } from "./levels-session.ts";

let s: LevelsSession;
before(async () => {
	s = await inTime("the session", levelsSession("without Utils"));
});
after(() => s && inTime("the end", s.close()));
const restart = () => inTime("the restart", s.h.restart(context));

/** The agent proposes a project, or `project` again; its id. */
async function propose(objective: string, project?: ProjectId): Promise<ProjectId> {
	const requirements = [{ id: "R1", text: "Greets", check: "run it" }];
	const args = { name: "Greeter", request: { kind: "general", objective, requirements, ruledOut: [] }, project };
	const code = `return await tools.beowulf__teamwork__project__propose(${JSON.stringify(args)});`;
	s.h.respond([
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		...Array.from({ length: 5 }, () => fauxAssistantMessage("Done.")),
	]);
	await inTime("the agent's turn", s.h.ask("go", context));
	const { text, isError } = s.h.results().at(-1)!;
	assert.equal(isError, false, text);
	return /"project":\s*"([^"]+)"/.exec(text)![1] as ProjectId;
}

const asOwner = async <T>(act: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) =>
	inTime(
		"a person's step",
		owner(s.server, context)
			.then((person) => s.server.client(person, context))
			.then((client) => client.root(act, context)),
	);

/** A person's step on the revision of `project` there is now. */
const decide = (project: ProjectId, step: "approve" | "sendBack") =>
	asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: s.h.workspace, thing: project });
		const { revision } = withTicks(ref, "read")!.project.value;
		const may = withTicks(ref, "decide")!;
		await (step === "approve" ? may.approve({ revision }, ctx) : may.sendBack({ revision, note: "Shorter" }, ctx));
	});

/** The session's cards, oldest first. */
const cards = () =>
	s.h.host.root(async (ctx) => {
		const requests = await ctx.get(SessionRequests, { session: s.h.session });
		const pages = await Promise.all([false, true].map((closed) => requests.page({ closed, limit: 100 }, ctx)));
		return pages
			.flatMap(({ rows }) => rows)
			.filter(({ type }) => type === ApprovalCard.name)
			.sort((a, b) => (a.request < b.request ? -1 : 1));
	}, context);
/** The cards there before a case. */
let earlier: readonly RequestId[] = [];
const fresh = async () => (await cards()).filter(({ request }) => !earlier.includes(request));
const begin = async () => {
	earlier = (await inTime("the cards", cards())).map(({ request }) => request);
};
/** Waits until the case's cards are `wanted`. */
async function become(...wanted: string[]) {
	for (const end = Date.now() + 20_000; ; await sleep(50, context)) {
		const now = (await inTime("the cards", fresh())).map(({ status }) => status);
		if (now.join() === wanted.join()) return;
		if (Date.now() > end) assert.deepEqual(now, wanted);
	}
}

it("asks with one card for the request there is now, and closes it once that is approved", async () => {
	await begin();
	const project = await propose("First");
	await become("open");
	await propose("Second", project);
	await become("closed", "open");
	const [, { request }] = (await fresh()) as [unknown, { request: RequestId }];
	const { description } = await asOwner(async (ctx) =>
		withTicks(await ctx.get(Request, { request }), "view")!.read({}, ctx),
	);
	assert.equal(description, "Second");
	await decide(project, "approve");
	await become("closed", "closed");
});

it("closes the card of a project sent back, and asks again with the next request", async () => {
	await begin();
	const project = await propose("Long");
	await become("open");
	await decide(project, "sendBack");
	await become("closed");
	await propose("Short", project);
	await become("closed", "open");
	await decide(project, "approve");
	await become("closed", "closed");
});

it("closes the card of a project that is removed, and no other's", async () => {
	await begin();
	const gone = await propose("Goes");
	const stays = await propose("Stays");
	await become("open", "open");
	await asOwner(async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: s.h.workspace }), "move")!;
		await place.removeThing({ thing: gone }, ctx);
	});
	await become("closed", "open");
	await decide(stays, "approve");
	await become("closed", "closed");
});

it("keeps one card over a restart, and closes it when the project is decided during one", async () => {
	await begin();
	const project = await propose("Kept");
	await become("open");
	await restart();
	await sleep(1_000, context);
	await become("open");
	const restarted = restart();
	await decide(project, "approve");
	await restarted;
	await become("closed");
});

it("finds the card again that a worker raised right before it ended, and closes it with its project", async () => {
	await begin();
	const project = await propose("Noted");
	await become("open");
	// As it is noted before the raise is answered.
	const { durable } = await inTime("the harness", s.h.harness(context));
	const noted = durable.commit(async (tx) => {
		const { cards } = await tx.doc(CardsDoc);
		const mine = Object.values(cards).filter((card) => card.project === project);
		assert.equal(mine.length, 1);
		for (const card of mine) delete card.request;
	}, context);
	await inTime("the note", noted);
	await restart();
	await sleep(1_000, context);
	await become("open");
	await decide(project, "approve");
	await become("closed");
	assert.deepEqual(s.h.errors, []);
});

/** Takes the session's agents out of `project`, or lets them in again. */
async function readable(project: ProjectId, may: boolean) {
	const party = { kind: "agent", session: s.h.session } as const;
	await asOwner(async (ctx) => {
		const share = withTicks(await ctx.get(Workspace, { workspace: s.h.workspace }), "share")!;
		if (may) await share.unsetRole({ party, thing: project }, ctx);
		else await share.setRole({ party, role: "none", thing: project }, ctx);
	});
	const reads = () =>
		s.h.host
			.root(async (ctx) => {
				const ref = await ctx.get(ProjectKind.contract, { workspace: s.h.workspace, thing: project });
				return withTicks(ref, "read") !== undefined;
			}, context)
			.catch(() => false);
	const changed = async () => {
		while ((await reads()) !== may) await sleep(50, context);
	};
	await inTime(may ? "it read again" : "it unreadable", changed());
}

it("keeps the card of a project that can't be read for a while, and closes it once that is known to be decided", async () => {
	await begin();
	const project = await propose("Unreadable");
	await become("open");
	await readable(project, false);
	await restart();
	await sleep(2_500, context);
	await become("open");
	await decide(project, "approve");
	await sleep(2_500, context);
	await become("open");
	await readable(project, true);
	await become("closed");
});

/** Until `end`, the worker can't tell what a project is, as when the server can't be reached. */
function blind(test: TestContext) {
	const { host } = s.h;
	const root = host.root.bind(host);
	// By name: the plugin's script has its own copy of the contract.
	const hidden: string[] = [ProjectKind.contract.name, ManagedThingsList.name];
	let refused = 0;
	const mock = test.mock.method(host, "root", (act: (ctx: Ctx<PiRoamPrincipal>) => Promise<unknown>, from: Context) =>
		root(async (ctx) => {
			const get = ctx.get.bind(ctx) as (contract: { name: string }, params: unknown) => unknown;
			const seen = (contract: { name: string }, params: unknown) => {
				if (hidden.includes(contract.name)) {
					refused++;
					throw forbidden("not now");
				}
				return get(contract, params);
			};
			Object.defineProperty(ctx, "get", { value: seen });
			return act(ctx);
		}, from),
	);
	return { refused: () => refused, end: () => mock.mock.restore() };
}

it("asks later with one card for a project that can't be read right after it is proposed", async (test) => {
	await begin();
	const blinded = blind(test);
	const project = await propose("Not seen yet");
	// A second call for it, not seen either.
	const { durable } = await inTime("the harness", s.h.harness(context));
	const noted = durable.commit(async (tx) => {
		const { cards } = await tx.doc(CardsDoc);
		const mine = Object.values(cards).filter((card) => card.project === project);
		assert.equal(mine.length, 1);
		cards.second = { ...mine[0]!, invocation: "999999" };
	}, context);
	await inTime("the note", noted);
	await sleep(1_500, context);
	await become();
	assert.ok(blinded.refused() > 0);
	blinded.end();
	await become("open");
	await decide(project, "approve");
	await become("closed");
});

it("closes the card of a project that is removed while it can't be read", async () => {
	await begin();
	const project = await propose("Unreadable and gone");
	await become("open");
	await readable(project, false);
	await sleep(1_500, context);
	await become("open");
	await asOwner(async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: s.h.workspace }), "move")!;
		await place.removeThing({ thing: project }, ctx);
	});
	await become("closed");
});

it("cuts a long goal on the card", async () => {
	await begin();
	await propose("x".repeat(2_000));
	await become("open");
	const { request } = (await fresh())[0]!;
	const { description } = await asOwner(async (ctx) =>
		withTicks(await ctx.get(Request, { request }), "view")!.read({}, ctx),
	);
	assert.equal(description, `${"x".repeat(299)}…`);
});

it("tries a card that Pi refuses once for a change, not again and again, and goes on with the others", async (test) => {
	await begin();
	const project = await propose("Refused");
	await become("open");
	const { durable } = await inTime("the harness", s.h.harness(context));
	const note = (change: (cards: Record<string, Card>) => void) =>
		inTime(
			"the note",
			durable.commit(async (tx) => change((await tx.doc(CardsDoc)).cards), context),
		);
	// Before the project's own card: over, and no request of this session.
	await note((cards) => {
		const [[key, card]] = Object.entries(cards).filter(([, one]) => one.project === project) as [[string, Card]];
		delete cards[key];
		cards.refused = { ...card, asks: { revision: -1, goal: "" }, request: "none" as RequestId };
		cards[key] = card;
	});
	const said = test.mock.method(console, "error", () => {});
	await decide(project, "approve");
	await become("closed");
	await sleep(1_000, context);
	const refusals = () =>
		said.mock.calls.filter(({ arguments: [line] }) => String(line).includes("the card of project"));
	const before = refusals().length;
	assert.ok(before > 0);
	await sleep(3_500, context);
	assert.equal(refusals().length, before);
	await note((cards) => {
		delete cards.refused;
	});
});
