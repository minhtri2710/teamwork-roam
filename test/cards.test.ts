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
import { agentAsks, owner, within } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { ApprovalCard, type ProjectId, ProjectKind } from "../contract.ts";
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

it("closes a card that a worker raised right before it ended, without having noted it", async () => {
	await begin();
	const project = await propose("Noted");
	await become("open");
	const input = { project, revision: 1, goal: "Not noted" };
	await agentAsks(s.server.host, s.h.session, ApprovalCard, { input, why: "" }, context);
	await become("open", "open");
	await s.h.restart(context);
	await become("open", "closed");
	assert.deepEqual(s.h.errors, []);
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
