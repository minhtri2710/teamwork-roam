// What Pi tells of a project's card: a request goes on to everyone who was asked, also once they may no longer open the
// session, so it holds no word of the project.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	defineFacet,
	idOf,
	int,
	obj,
	type PersonId,
	type PiRoamPrincipal,
	Request,
	type RequestId,
	RequestInbox,
	sessionOf,
	sleep,
	str,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, serveRequestTypes, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	agentAsks,
	callAnswer,
	ids,
	kindServer,
	owner,
	type PagePerson,
	person,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { ApprovalCard, ProjectKind } from "../contract.ts";
import { teamworkPlugin } from "../plugin.ts";
import server from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
type Call = Ctx<PiRoamPrincipal>;
/** In every name and text of the session. */
const SECRET = /secret/i;
const REQUEST = {
	...{ kind: "general", objective: "Secret goal", ruledOut: [] },
	requirements: [{ id: "R1", text: "Secret text", check: "run it" }],
};
const CODE = `return await tools.beowulf__teamwork__project__propose(${JSON.stringify({ name: "Secret name", request: REQUEST })});`;

let t: TestServer;
before(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
});
after(() => t?.close(context));

const as = async <T>(who: PagePerson, act: (ctx: Call) => Promise<T>) =>
	(await t.client(who, context)).root(act, context);
const asOwner = async <T>(act: (ctx: Call) => Promise<T>) => as(await owner(t, context), act);
const piOf = () => t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
const shareOf = async (workspace: WorkspaceId, ctx: Call) =>
	withTicks(await ctx.get(Workspace, { workspace }), "share")!;
type Share = Awaited<ReturnType<typeof shareOf>>;
const share = (workspace: WorkspaceId, act: (may: Share, ctx: Call) => Promise<unknown>) =>
	asOwner(async (ctx) => act(await shareOf(workspace, ctx), ctx));

/** A session whose agent proposed a project; `ready` runs before it starts. */
async function asked(ready: (workspace: WorkspaceId) => Promise<unknown> = async () => {}) {
	const by = await owner(t, context);
	const pi = await piOf();
	const script = [callAnswer("codemode", { code: CODE }), ...Array.from({ length: 5 }, () => "Done.")];
	const provider = await testModelProvider(t, { workspace: pi, by, script }, context);
	const workspace = await t.host.root(async (ctx) => {
		const input = { model: { provider, model: ids.model("faux-1"), thinking: "off" } } as const;
		const place = {
			workspace: pi,
			name: "Secret session",
			input,
			by: { kind: "person", person: by.person },
		} as const;
		return (await makeWorkspace(await ctx.get(Things, {}), SessionWorkspace, place, ctx)).workspace;
	}, context);
	await ready(workspace);
	const thing = await t.host.root(async (ctx) => {
		const author = { kind: "plugin", plugin: ids.plugin("beowulf.teamwork"), name: "Test" } as const;
		const control = await ctx.get(SessionControl, { session: sessionOf(workspace)! });
		await control.send({ text: "Go.", author, requestId: "go", whenBusy: "steer" }, ctx);
		const { list } = await ctx.get(ThingsList, { workspace, kind: ProjectKind.name, from: "" });
		const [row] = (await until(list, ({ rows }) => rows.length > 0, within("the project", ctx))).rows;
		return idOf(ProjectKind, row!)!;
	}, context);
	return { workspace, thing };
}
type Asked = Awaited<ReturnType<typeof asked>>;

/** The card of `workspace` in the Inbox of `who`, open or closed, once it is there. */
const cardOf = (who: PagePerson, workspace: WorkspaceId, closed = false) =>
	as(who, async (ctx) => {
		const inbox = await ctx.get(RequestInbox, {});
		const limit = within("the card", ctx);
		for (;;) {
			const { rows } = await inbox.page({ closed, limit: 100 }, ctx);
			const row = rows.find((one) => one.workspace === workspace);
			if (row !== undefined) return row;
			await sleep(50, limit);
		}
	});
/** All that Pi tells `who` of it: its row in the Inbox, open or closed, among what waits for them, and read by itself. */
async function toldOf(who: PagePerson, workspace: WorkspaceId, closed = false) {
	const row = await cardOf(who, workspace, closed);
	return as(who, async (ctx) => {
		const waiting = await (await ctx.get(RequestInbox, {})).actionablePage({ limit: 100 }, ctx);
		const read = await withTicks(await ctx.get(Request, { request: row.request }), "view")!.read({}, ctx);
		return JSON.stringify([row, waiting.rows.filter((one) => one.workspace === workspace), read]);
	});
}
const opens = ({ workspace, thing }: Asked, who: PagePerson) =>
	as(
		who,
		async (ctx) => withTicks(await ctx.get(ProjectKind.contract, { workspace, thing }), "read") !== undefined,
	).catch(() => false);
async function shutOut(at: Asked, who: PagePerson) {
	const limit = within("the session to be shut", context);
	while (await opens(at, who)) await sleep(50, limit);
}
const participant = (person: PersonId) => ({ party: { kind: "person", person }, role: "participant" }) as const;

it("tells nothing to a person from above once the session is made Private, also after the card closed", async () => {
	const above = await person(t, { name: "Above", in: [await piOf()], role: "participant" }, context);
	const at = await asked();
	await cardOf(above, at.workspace);
	assert.equal(await opens(at, above), true);
	await share(at.workspace, (may, ctx) => may.setPrivate({ private: true }, ctx));
	await shutOut(at, above);
	assert.doesNotMatch(await toldOf(above, at.workspace), SECRET);
	await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, at);
		await withTicks(ref, "decide")!.approve({ revision: withTicks(ref, "read")!.project.value.revision }, ctx);
	});
	assert.doesNotMatch(await toldOf(above, at.workspace, true), SECRET);
});

it("asks only who may open a session that is Private from the start, and tells nothing to one taken out of it", async () => {
	const pi = await piOf();
	const above = await person(t, { name: "Never in", in: [pi], role: "participant" }, context);
	const inside = await person(t, { name: "Taken out", in: [pi], role: "viewer" }, context);
	const at = await asked(async (workspace) => {
		await share(workspace, (may, ctx) => may.setPrivate({ private: true }, ctx));
		await share(workspace, (may, ctx) => may.setRole(participant(inside.person), ctx));
	});
	await cardOf(inside, at.workspace);
	const { rows } = await as(above, async (ctx) =>
		(await ctx.get(RequestInbox, {})).page({ closed: false, limit: 100 }, ctx),
	);
	assert.deepEqual(
		rows.filter(({ workspace }) => workspace === at.workspace),
		[],
	);
	await share(at.workspace, (may, ctx) => may.unsetRole({ party: participant(inside.person).party }, ctx));
	await shutOut(at, inside);
	assert.doesNotMatch(await toldOf(inside, at.workspace), SECRET);
});

it("tells nothing of a card that the version before raised with its words", async () => {
	const Before = teamworkPlugin.request("approval", {
		...{ version: 1, raisedBy: "agents", workerRaise: true, answeredBy: { atLeast: "participant" } },
		input: obj({ project: str(), revision: int(), goal: str() }),
		answer: ApprovalCard.answer,
		describe: ({ goal }) => goal,
	});
	const before = defineFacet((_host, facet) => serveRequestTypes(facet, [Before]));
	const k = await kindServer({ name: teamworkPlugin.name, root: ROOT, server: before }, ProjectKind, context);
	try {
		const { person: me } = await owner(k, context);
		await k.role(k.pi, k.pi, { kind: "agent", session: sessionOf(k.pi)! }, "participant");
		const input = { project: "p", revision: 1, goal: "Secret goal" };
		const ask = () => agentAsks(k.host, sessionOf(k.pi)!, Before, { input, why: "" }, context);
		const [open, answered] = [await ask(), await ask()];
		const asMe = <T>(act: (ctx: Call) => Promise<T>) =>
			k.host.root(act, context, { principal: { kind: "person", person: me, name: "" } });
		const told = (request: RequestId) =>
			asMe(async (ctx) => withTicks(await ctx.get(Request, { request }), "view")!.read({}, ctx));
		await asMe(async (ctx) =>
			withTicks(await ctx.get(Request, { request: answered }), "respond")!.answer({ answer: {} }, ctx),
		);
		assert.match(JSON.stringify(await told(open)), SECRET);
		await k.world.reload(teamworkPlugin.name, context, server);
		for (const request of [open, answered]) {
			const now = await told(request);
			assert.equal(now.available, true);
			assert.deepEqual(now.input, { project: "p", revision: 1 });
			assert.doesNotMatch(JSON.stringify(now), SECRET);
		}
		assert.equal((await told(answered)).outcome?.kind, "resolved");
	} finally {
		await k.close();
	}
});
