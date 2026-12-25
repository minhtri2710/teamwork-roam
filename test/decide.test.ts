// A person's decisions on a real server: which session hears of one.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type Reference,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner as machineOwner,
	type PagePerson,
	type TestServer,
	testServer,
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
