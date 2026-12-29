// The cards of projects that wait for approval, in a real session worker: one for the request there is now, closed once
// the project is decided, changed or gone, also when that happened while the worker was away.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	Request,
	type RequestId,
	SessionRequests,
	sleep,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { owner, within } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { ApprovalCard, type ProjectId, ProjectKind } from "../contract.ts";
import { CardsDoc } from "../src/cards.ts";
import { type LevelsSession, levelsSession } from "./levels-session.ts";

let s: LevelsSession;
before(async () => {
	s = await levelsSession("without Utils");
});
after(() => s?.close());

/** The agent proposes a project, or `project` again; its id. */
async function propose(objective: string, project?: ProjectId): Promise<ProjectId> {
	const requirements = [{ id: "R1", text: "Greets", check: "run it" }];
	const args = { name: "Greeter", request: { kind: "general", objective, requirements, ruledOut: [] }, project };
	const code = `return await tools.beowulf__teamwork__project__propose(${JSON.stringify(args)});`;
	s.h.respond([
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		...Array.from({ length: 5 }, () => fauxAssistantMessage("Done.")),
	]);
	await s.h.ask("go", context);
	const { text, isError } = s.h.results().at(-1)!;
	assert.equal(isError, false, text);
	return /"project":\s*"([^"]+)"/.exec(text)![1] as ProjectId;
}

const asOwner = async <T>(act: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) =>
	(await s.server.client(await owner(s.server, context), context)).root(act, context);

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
	earlier = (await cards()).map(({ request }) => request);
};
/** Waits until the case's cards are `wanted`. */
async function become(...wanted: string[]) {
	const limit = within(`the cards ${wanted.join()}`, context);
	for (;;) {
		const now = (await fresh()).map(({ status }) => status);
		if (now.join() === wanted.join()) return;
		await sleep(50, limit).catch(() => assert.deepEqual(now, wanted));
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
	await s.h.restart(context);
	await sleep(1_000, context);
	await become("open");
	const restarted = s.h.restart(context);
	await decide(project, "approve");
	await restarted;
	await become("closed");
});

it("finds the card again that a worker raised right before it ended, and closes it with its project", async () => {
	await begin();
	const project = await propose("Noted");
	await become("open");
	// As it is noted before the raise is answered.
	const { durable } = await s.h.harness(context);
	await durable.commit(async (tx) => {
		const { cards } = await tx.doc(CardsDoc);
		const mine = Object.values(cards).filter((card) => card.project === project);
		assert.equal(mine.length, 1);
		for (const card of mine) delete card.request;
	}, context);
	await s.h.restart(context);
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
	const limit = within(may ? "it read again" : "it unreadable", context);
	const reads = () =>
		s.h.host
			.root(async (ctx) => {
				const ref = await ctx.get(ProjectKind.contract, { workspace: s.h.workspace, thing: project });
				return withTicks(ref, "read") !== undefined;
			}, context)
			.catch(() => false);
	while ((await reads()) !== may) await sleep(50, limit);
}

it("keeps the card of a project that can't be read for a while, and closes it once that is known to be decided", async () => {
	await begin();
	const project = await propose("Unreadable");
	await become("open");
	await readable(project, false);
	await s.h.restart(context);
	await sleep(2_500, context);
	await become("open");
	await decide(project, "approve");
	await sleep(2_500, context);
	await become("open");
	await readable(project, true);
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
