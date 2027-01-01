// The whole flow on a real server with real session workers and the test model: a request proposed, sent back and
// approved by a person, its state kept across a server restart, then its gates and the Success Auditor passing it.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	sleep,
	ThingsList,
	until,
	uuidv7,
	withCancel,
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
import { inTime } from "./in-time.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
/** As in `lane.test.ts`: a checkout of the Lane plugin, for what reviewers run in it. */
const LANE = process.env.LANE_ROAM;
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
const dir = mkdtempSync(join(tmpdir(), "teamwork-e2e-"));
after(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(async () => {
	t = await inTime(
		"the server",
		testServer({ plugins: [ROOT, ...(LANE === undefined ? [] : [LANE]), TEST_MODEL_PROVIDER] }, context),
	);
	owner = await inTime("the owner", machineOwner(t, context));
});
afterEach(() => t && inTime("the end", t.close(context)));

it("runs a project from the request to done", async () => {
	const session = await sessionSaying([PROPOSE, "Proposed.", REVISE, "Proposed again.", WORK, "All done."]);
	await say(session, "Build a greeter");
	const project = await made(session);
	await reaches(session, project, ({ status }) => status === "draft");
	await idle(session);

	await assert.rejects(
		decide(session, project, (it, ctx) => it.approve({ revision: 99 }, ctx)),
		/changed/,
	);
	await decide(session, project, (it, ctx) => it.sendBack({ revision: 1, note: "Make it polite" }, ctx));
	const again = await reaches(session, project, ({ request }) => request.objective === "A polite greeter");
	assert.equal(again.status, "draft");
	// A restart that cuts its last answer off would leave that answer to the approval, in place of the work.
	await idle(session);

	t = await inTime("the restart", t.restart(context));
	assert.deepEqual(await reaches(session, project, () => true), again, "kept across a server restart");

	await decide(session, project, (it, ctx) => it.approve({ revision: again.revision }, ctx));
	const done = await reaches(session, project, ({ status }) => status === "done");
	assert.deepEqual(
		done.milestones[0]!.rounds.map(({ passed, verdicts }) => [passed, verdicts.map(({ gate }) => gate)]),
		[[true, ["critic", "challenger", "auditor", "success-auditor"]]],
	);
});

/**
 * A session with a running project: eve owns a path, guest is no part of it, and three reviewers check; all are slow.
 * `inLane`: the reviewers run theirs in the lane, one at a time.
 */
async function busy(log: string, inLane = false) {
	const run = inLane ? "beowulf__lane__tools__run" : "bash";
	const slow = (name: string) =>
		`await tools.bash({ command: "echo ${name} >> '${log}'; sleep 6; echo ${name} ended >> '${log}'" });`;
	const helper = async (name: string) => ({ name, task: "Help", model: await modelOf([script(slow(name)), "Done."]) });
	const session = await sessionSaying([
		// A reviewer starts here too, and may not propose.
		script(
			`try { const { project } = await ${T}propose({ name: "Greeter", request: ${request("A greeter")} }); store("p", project); } catch { ${slow("reviewer").replace("bash", run)} }`,
		),
		"Proposed.",
		script(`const project = load("p");
	await ${T}plan({ project, milestones: [{ title: "Greet", goal: "It greets", requirements: ["R1"] }] });
	await ${T}own({ project, workers: [{ name: "eve", paths: ["src"] }] });
	for (const one of ${JSON.stringify([await helper("eve"), await helper("guest")])}) await tools.pi__subagents__tools__spawn(one);
	await ${T}submit({ project, evidence: "ran it" });`),
		...Array.from({ length: 5 }, () => "Heard."),
	]);
	const logged = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").sort() : []);
	await say(session, "Build a greeter");
	const project = await made(session);
	const { revision } = await reaches(session, project, ({ status }) => status === "draft");
	await idle(session);
	await decide(session, project, (it, ctx) => it.approve({ revision }, ctx));
	const reviewers = Array.from({ length: inLane ? 1 : 3 }, () => "reviewer");
	const begun = () => logged().filter((line) => !line.endsWith("ended"));
	for (let i = 0; i < 150 && begun().length < 2 + reviewers.length; i++) await sleep(100, context);
	assert.deepEqual(begun(), ["eve", "guest", ...reviewers]);
	return { session, project, logged };
}

it("ends a stopped project's workers and reviewers, and no other subagent, also when the person leaves", async () => {
	const { session, project, logged } = await busy(join(dir, "stop"));
	const left = withCancel(context);
	const stopping = deciding(session, project, (it, ctx) => it.stop({ note: "" }, ctx), left.context).catch(() => {});
	await reaches(session, project, ({ status }) => status === "stopped");
	left.cancel(new Error("left"));
	await inTime("the stop", stopping);
	for (let i = 0; i < 90 && !logged().includes("guest ended"); i++) await sleep(100, context);
	await sleep(1000, context);
	assert.deepEqual(logged(), ["eve", "guest", "guest ended", "reviewer", "reviewer", "reviewer"]);
});

it("goes on with nothing after a restart in the middle of a stop, and takes a second stop", async () => {
	const { session, project, logged } = await busy(join(dir, "restart"));
	const stopping = deciding(session, project, (it, ctx) => it.stop({ note: "" }, ctx)).catch(() => {});
	await reaches(session, project, ({ status }) => status === "stopped");
	t = await inTime("the restart", t.restart(context));
	await inTime("the stop", stopping);
	await decide(session, project, (it, ctx) => it.stop({ note: "" }, ctx));
	await sleep(8000, context);
	const ended = logged().filter((line) => line.endsWith("ended") && line !== "guest ended");
	assert.deepEqual(ended, []);
	assert.equal((await reaches(session, project, () => true)).status, "stopped");
});

it("ends the reviewers of a submission that was stopped, and leaves the workers", async () => {
	const { session, project, logged } = await busy(join(dir, "abort"));
	const aborting = asOwner(async (ctx) => {
		await withTicks(await mainOf(session, ctx), "stop")!.abort(ctx);
	});
	await inTime("the abort", aborting);
	const { status } = await reaches(session, project, ({ open }) => open === null);
	assert.equal(status, "running");
	for (let i = 0; i < 90 && !logged().includes("guest ended"); i++) await sleep(100, context);
	await sleep(1000, context);
	assert.deepEqual(logged(), ["eve", "eve ended", "guest", "guest ended", "reviewer", "reviewer", "reviewer"]);
});

it(
	"frees the lane of a stopped project's reviewers, those that wait too",
	{ skip: LANE === undefined && "needs LANE_ROAM" },
	async () => {
		const { Lane } = await import(pathToFileURL(join(LANE!, "contract.ts")).href);
		const { session, project, logged } = await busy(join(dir, "lane"), true);
		const seats = (wanted: number) =>
			asOwner(async (ctx) => {
				const lane = (await ctx.get(Lane, {})) as unknown as { seats: never };
				await until(lane.seats, (now: readonly unknown[]) => now.length === wanted, within("the lane", ctx));
			});
		await inTime("the reviewers in the lane", seats(3));
		await decide(session, project, (it, ctx) => it.stop({ note: "" }, ctx));
		await inTime("the free lane", seats(0));
		await sleep(7000, context);
		const reviewers = logged().filter((line) => line.startsWith("reviewer"));
		assert.deepEqual(reviewers, ["reviewer"], "the one that ran was cut off, and none came after it");
	},
);

/** A session whose model answers with `answers` in turn, each of its agents from the first. */
async function sessionSaying(answers: readonly string[]): Promise<SessionId> {
	return inTime(
		"the session",
		t.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const by = { kind: "person", person: owner.person } as const;
			const pi = await things.pi({}, ctx);
			const model = await modelOf(answers);
			const { workspace } = await makeWorkspace(
				things,
				SessionWorkspace,
				{ workspace: pi, name: "Greeter", input: { model }, by },
				ctx,
			);
			return sessionOf(workspace);
		}, context),
	);
}

async function modelOf(script: readonly string[]) {
	const root = t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const workspace = await inTime("the root", root);
	const provider = await inTime("the model", testModelProvider(t, { workspace, by: owner, script }, context));
	return { provider, model: ids.model("faux-1"), thinking: "off" } as const;
}

async function mainOf(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent", ctx))).rows;
	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
	const conversation = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
	return ctx.get(AgentConversation, { session, conversation });
}

/** Waits until no agent of the session works: an answer still to come would take the next message's place in the script. */
async function idle(session: SessionId): Promise<void> {
	await inTime(
		"the end of the run",
		asOwner(async (ctx) => {
			const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
			const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent", ctx))).rows;
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
			const { conversations } = withTicks(agent, "read")!;
			const done = ({ rows }: { rows: readonly { run: { kind: string } }[] }) =>
				rows.length > 0 && rows.every(({ run }) => run.kind === "idle");
			await until(conversations, done, within("the end of the run", ctx));
		}),
	);
}

async function say(session: SessionId, text: string): Promise<void> {
	await inTime(
		"the message",
		asOwner(async (ctx) => {
			const feed = await mainOf(session, ctx);
			await withTicks(feed, "send")!.submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, ctx);
		}),
	);
}

/** The project the agent made in `session`, once it did. */
function made(session: SessionId): Promise<ProjectId> {
	return inTime(
		"the new project",
		asOwner(async (ctx) => {
			const things = await ctx.get(ThingsList, { workspace: session, kind: ProjectKind.name, from: "" });
			const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the project", ctx))).rows;
			return idOf(ProjectKind, row!)!;
		}),
	);
}

function reaches(session: SessionId, thing: ProjectId, wanted: (project: Project) => boolean): Promise<Project> {
	return inTime(
		"the project as awaited",
		asOwner(async (ctx) => {
			const held = withTicks(await ctx.get(ProjectKind.contract, { workspace: session, thing }), "read")!;
			return until(held.project, (project) => project !== undefined && wanted(project), within("the project", ctx));
		}),
	);
}

const decide = (...step: Parameters<typeof deciding>) => inTime("a person's step", deciding(...step));
/** As `decide`, with no deadline: for a case that drops its failure and sets one around that. */
function deciding(
	session: SessionId,
	thing: ProjectId,
	step: (it: Decider, ctx: Ctx<PiRoamPrincipal>) => Promise<null>,
	from = context,
) {
	return asOwner(async (ctx) => {
		const held = withTicks(await ctx.get(ProjectKind.contract, { workspace: session, thing }), "decide");
		assert.ok(held !== undefined, "the owner may decide");
		return step(held, ctx);
	}, from);
}
type Decider = {
	approve(args: { revision: number }, ctx: Ctx<PiRoamPrincipal>): Promise<null>;
	sendBack(args: { revision: number; note: string }, ctx: Ctx<PiRoamPrincipal>): Promise<null>;
	stop(args: { note: string }, ctx: Ctx<PiRoamPrincipal>): Promise<null>;
};

async function asOwner<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>, from = context): Promise<T> {
	return (await t.client(owner, context)).root(fn, from);
}
