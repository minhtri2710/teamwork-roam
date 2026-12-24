// The whole flow on a real server with real session workers and the test model: a request proposed, sent back and
// approved by a person, its state kept across a server restart, then its gates and the Success Auditor passing it.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	callsAnswer,
	ids,
	owner as machineOwner,
	type PagePerson,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { type ProjectId, ProjectKind } from "../contract.ts";
import type { Project } from "../src/project.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const T = "tools.beowulf__teamwork__project__";
const script = (code: string) => callAnswer("codemode", { code });
/** Every reviewer's reply; the Success Auditor's too, which names each requirement. */
const PASS = { verdict: "PASS", summary: "ran it", requirements: [{ id: "R1", verdict: "PASS" }] };

const request = (objective: string) =>
	JSON.stringify({
		kind: "general",
		objective,
		requirements: [{ id: "R1", text: "Greets", check: "run it" }],
		ruledOut: [],
	});
// The test model starts each conversation at its first answer: the main agent proposes, a reviewer replies; the other
// call of the two is refused to each.
const PROPOSE = callsAnswer([
	{
		tool: "codemode",
		args: {
			code: `const { project } = await ${T}propose({ name: "Greeter", request: ${request("A greeter")} }); store("p", project);`,
		},
	},
	{ tool: "reply", args: PASS },
]);
const REVISE = script(
	`await ${T}propose({ project: load("p"), name: "Greeter", request: ${request("A polite greeter")} });`,
);
const WORK = script(
	`const project = load("p");
	await ${T}plan({ project, milestones: [{ title: "Greet", goal: "It greets", requirements: ["R1"] }] });
	await ${T}submit({ project, evidence: "ran it" });`,
);

let t: TestServer;
let owner: PagePerson;

beforeEach(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	owner = await machineOwner(t, context);
});
afterEach(() => t?.close(context));

it("runs a project from the request to done", async () => {
	const session = await sessionSaying([PROPOSE, "Proposed.", REVISE, "Proposed again.", WORK, "All done."]);
	await say(session, "Build a greeter");
	const project = await made(session);
	await reaches(session, project, ({ status }) => status === "draft");

	await assert.rejects(
		decide(session, project, (it, ctx) => it.approve({ revision: 99 }, ctx)),
		/changed/,
	);
	await decide(session, project, (it, ctx) => it.sendBack({ revision: 1, note: "Make it polite" }, ctx));
	const again = await reaches(session, project, ({ request }) => request.objective === "A polite greeter");
	assert.equal(again.status, "draft");

	t = await t.restart(context);
	assert.deepEqual(await reaches(session, project, () => true), again, "kept across a server restart");

	await decide(session, project, (it, ctx) => it.approve({ revision: again.revision }, ctx));
	const done = await reaches(session, project, ({ status }) => status === "done");
	assert.deepEqual(
		done.milestones[0]!.rounds.map(({ passed, verdicts }) => [passed, verdicts.map(({ gate }) => gate)]),
		[[true, ["critic", "challenger", "auditor", "success-auditor"]]],
	);
});

/** A session whose model answers with `answers` in turn, each of its agents from the first. */
async function sessionSaying(answers: readonly string[]): Promise<SessionId> {
	return t.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const by = { kind: "person", person: owner.person } as const;
		const pi = await things.pi({}, ctx);
		const provider = await testModelProvider(t, { workspace: pi, by: owner, script: answers }, context);
		const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;
		const { workspace } = await makeWorkspace(
			things,
			SessionWorkspace,
			{ workspace: pi, name: "Greeter", input: { model }, by },
			ctx,
		);
		return sessionOf(workspace);
	}, context);
}

async function say(session: SessionId, text: string): Promise<void> {
	await asOwner(async (ctx) => {
		const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
		const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent", ctx))).rows;
		const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
		const main = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
		const feed = await ctx.get(AgentConversation, { session, conversation: main });
		await withTicks(feed, "send")!.submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, ctx);
	});
}

/** The project the agent made in `session`, once it did. */
function made(session: SessionId): Promise<ProjectId> {
	return asOwner(async (ctx) => {
		const things = await ctx.get(ThingsList, { workspace: session, kind: ProjectKind.name, from: "" });
		const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the project", ctx))).rows;
		return idOf(ProjectKind, row!)!;
	});
}

function reaches(session: SessionId, thing: ProjectId, wanted: (project: Project) => boolean): Promise<Project> {
	return asOwner(async (ctx) => {
		const held = withTicks(await ctx.get(ProjectKind.contract, { workspace: session, thing }), "read")!;
		return until(held.project, (project) => project !== undefined && wanted(project), within("the project", ctx));
	});
}

function decide(session: SessionId, thing: ProjectId, step: (it: Decider, ctx: Ctx<PiRoamPrincipal>) => Promise<null>) {
	return asOwner(async (ctx) => {
		const held = withTicks(await ctx.get(ProjectKind.contract, { workspace: session, thing }), "decide");
		assert.ok(held !== undefined, "the owner may decide");
		return step(held, ctx);
	});
}
type Decider = {
	approve(args: { revision: number }, ctx: Ctx<PiRoamPrincipal>): Promise<null>;
	sendBack(args: { revision: number; note: string }, ctx: Ctx<PiRoamPrincipal>): Promise<null>;
};

async function asOwner<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return (await t.client(owner, context)).root(fn, context);
}
