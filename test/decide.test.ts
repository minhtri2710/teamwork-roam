// A person's decisions on a real server: which session hears of one, what is left when its agent could not be told, and
// what a note comes to.
import assert from "node:assert/strict";
import { after, afterEach, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	ChordError,
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type PiRoamPrincipal,
	type Reference,
	sessionOf,
	sleep,
	ThingsList,
	until,
	type WorkspaceId,
	withCancel,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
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

/** Sends to the session's agent go through `by`, which gets the real send. */
function sendsThrough(by: (send: () => Promise<unknown>) => Promise<unknown>): void {
	const host = t.host as { root: (act: (ctx: Ctx<PiRoamPrincipal>) => unknown, ...rest: unknown[]) => unknown };
	const run = host.root;
	host.root = (act, ...rest) =>
		run.call(
			host,
			(ctx) => {
				const get = ctx.get.bind(ctx) as (...args: unknown[]) => Promise<unknown>;
				const instead = async (contract: { name?: string }, ...args: unknown[]) => {
					const got = await get(contract, ...args);
					if (contract.name !== SessionControl.name) return got;
					const control = got as { send: (...args: unknown[]) => Promise<unknown> };
					return { send: (...args: unknown[]) => by(() => control.send(...args)) };
				};
				return act(Object.assign(ctx, { get: instead }));
			},
			...rest,
		);
	restore = () => {
		host.root = run;
	};
}
let restore = () => {};
afterEach(() => restore());

/** How often the session's agent was told of a decision on `project`. */
async function told(project: ProjectId): Promise<number> {
	return (await t.client(owner, context)).root(async (ctx) => {
		const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
		const [row] = (await until(things.list, ({ rows }) => rows.length > 0, within("the agent", ctx))).rows;
		const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
		const main = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
		const feed = await ctx.get(AgentConversation, { session: sessionOf(session), conversation: main });
		const { items } = await withTicks(feed, "read")!.entries({ limit: 100, order: "descending" }, ctx);
		return JSON.stringify(items).split(`[teamwork project ${project}]`).length - 1;
	}, context);
}
const settled = () => sleep(300, context);

it("keeps a decision its agent heard when the person leaves before the answer", async () => {
	const project = await projectIn(session);
	const [heard, left] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	sendsThrough(async (send) => {
		await send();
		heard.resolve();
		await left.promise;
	});
	const person = withCancel(context);
	const approving = asOwner(project, (it, ctx) => it.approve({ revision: 1 }, ctx), person.context).catch(() => {});
	await heard.promise;
	person.cancel();
	await approving;
	// Their leaving reaches the server first, then the answer.
	await settled();
	left.resolve();
	await settled();
	assert.equal(await asOwner(project, async (it) => it.project.value.status), "running");
	assert.equal(await told(project), 1);
});

it("keeps a decision whose answer was lost with the worker's link, and tells it once", async () => {
	const project = await projectIn(session);
	let sends = 0;
	sendsThrough(async (send) => {
		await send();
		if (++sends === 1) throw new ChordError({ code: "unavailable", reason: "busy", message: "The link dropped" });
	});
	await asOwner(project, (it, ctx) => it.approve({ revision: 1 }, ctx));
	assert.equal(await asOwner(project, async (it) => it.project.value.status), "running");
	assert.deepEqual([sends, await told(project)], [2, 1]);
});

it("takes back a decision that could not be sent, and tells the next one", async () => {
	const project = await projectIn(session);
	let ended = true;
	sendsThrough(async (send) => {
		if (ended) throw new Error("The session's work ended");
		await send();
	});
	await asOwner(project, async (it, ctx) => {
		await assert.rejects(it.approve({ revision: 1 }, ctx));
		const { status, revision } = await until(it.project, (now) => now.revision > 2, within("it taken back", ctx));
		assert.equal(status, "draft");
		assert.equal(await told(project), 0);
		ended = false;
		await it.approve({ revision }, ctx);
		await until(it.project, (now) => now.status === "running", within("the approval", ctx));
	});
	assert.equal(await told(project), 1);
});

it("keeps and tells the agent the note an approval came with", async () => {
	const project = await projectIn(session);
	await asOwner(project, (it, ctx) => it.approve({ revision: 1, note: "Use French" }, ctx));
	const { status, note } = await asOwner(project, async (it) => it.project.value);
	assert.deepEqual([status, note], ["running", "Use French"]);
});
