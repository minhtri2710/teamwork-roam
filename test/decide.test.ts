// A person's decisions on a real server: which session hears of one, what is left when its agent could not be told, and
// what a note comes to.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type Reference,
	until,
	type WorkspaceId,
	withCancel,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner as machineOwner,
	type PagePerson,
	type TestServer,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { type ProjectId, ProjectKind } from "../contract.ts";
import type { Request } from "../src/project.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const REQUEST: Request = {
	kind: "general",
	objective: "A greeter",
	requirements: [{ id: "R1", text: "Greets", check: "run it" }],
	ruledOut: [],
};

let t: TestServer;
let owner: PagePerson;
let pi: WorkspaceId;
let session: WorkspaceId;

before(async () => {
	t = await testServer({ plugins: [ROOT] }, context);
	owner = await machineOwner(t, context);
	await t.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		pi = await things.pi({}, ctx);
		const by = { kind: "person", person: owner.person } as const;
		const args = { workspace: pi, name: "Session", input: { model: null }, by };
		session = (await makeWorkspace(things, SessionWorkspace, args, ctx)).workspace;
	}, context);
});
after(() => t?.close(context));

const projectIn = (workspace: WorkspaceId): Promise<ProjectId> =>
	t.host.root(async (ctx) => {
		const by = { kind: "person", person: owner.person } as const;
		const args = { workspace, name: "Greeter", input: REQUEST, by };
		return (await makeThing(await ctx.get(Things, {}), ProjectKind, args, ctx)).thing;
	}, context);

/** `thing` as the owner sees it through the session. */
async function asOwner<A>(
	thing: ProjectId,
	act: (held: Decider, ctx: Ctx<PiRoamPrincipal>) => Promise<A>,
	context_ = context,
): Promise<A> {
	return (await t.client(owner, context)).root(
		async (ctx) => act(withTicks(await ctx.get(ProjectKind.contract, { workspace: session, thing }), "decide")!, ctx),
		context_,
	);
}
type Decider = NonNullable<ReturnType<typeof decider>>;
const decider = (ref: Reference<typeof ProjectKind.contract>) => withTicks(ref, "decide");

it("tells no session of a decision on a project that lives above it", async () => {
	const project = await projectIn(pi);
	await assert.rejects(
		asOwner(project, (it, ctx) => it.approve({ revision: 1 }, ctx)),
		/in no session/,
	);
	assert.equal(await asOwner(project, async (it) => it.project.value.status), "draft");
});

it("takes an approval back that its agent could not be told", async () => {
	const project = await projectIn(session);
	const person = withCancel(context);
	const approving = asOwner(project, (it, ctx) => it.approve({ revision: 1 }, ctx), person.context);
	approving.catch(() => {});
	await asOwner(project, async (it, ctx) => {
		// The session's worker starts first, so the agent hears of it a while after it was saved.
		await until(it.project, ({ status }) => status === "running", within("the approval", ctx));
		person.cancel();
		await assert.rejects(approving);
		const { revision, note } = await until(it.project, ({ status }) => status === "draft", within("the draft", ctx));
		assert.equal(note, null);
		assert.equal(await it.approve({ revision }, ctx), null);
		assert.equal((await until(it.project, ({ status }) => status === "running", ctx)).milestones.length, 0);
	});
});

it("keeps and tells the agent the note an approval came with", async () => {
	const project = await projectIn(session);
	await asOwner(project, (it, ctx) => it.approve({ revision: 1, note: "Use French" }, ctx));
	const { status, note } = await asOwner(project, async (it) => it.project.value);
	assert.deepEqual([status, note], ["running", "Use French"]);
});
