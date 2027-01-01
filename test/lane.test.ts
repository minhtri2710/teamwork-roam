// What a reviewer can run beside the Lane plugin itself. LANE_ROAM names a checkout of it: one that holds whole suites back
// from bash, or one from before that. Unset, the reviewers work where there is no lane.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	until,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project as ProjectFolder } from "@earendil-works/pi-roam/v1/coding";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	ids,
	owner as machineOwner,
	type PagePerson,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-roam/v1/worker";
import { type ProjectId, ProjectKind } from "../contract.ts";

const LANE = process.env.LANE_ROAM;
if (LANE !== undefined) assert.ok(existsSync(join(LANE, "plugin.json")), "LANE_ROAM is a checkout of the Lane plugin");
/** Whether that Lane holds whole suites back. */
const holds = LANE !== undefined && existsSync(join(LANE, "src/guard.ts"));

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const T = "tools.beowulf__teamwork__project__";
const L = "tools.beowulf__lane__tools__";
type Call = Ctx<PiRoamPrincipal>;

let server: TestServer;
let owner: PagePerson;
let h: TestHarness;
let dir: string;
let project: ProjectId;

before(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "teamwork-lane-")));
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "sh ./suite.sh" } }));
	const plugins = [ROOT, ...(LANE === undefined ? [] : [LANE])];
	server = await testServer({ plugins: [...plugins, TEST_MODEL_PROVIDER] }, context);
	owner = await machineOwner(server, context);
	const machine = await server.host.root(async (ctx) => {
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		return (await until(one.thing, (thing) => thing !== "", within("This device", ctx))) as MachineId;
	}, context);
	const builtIn = ["subagents", "environments", "tools"].map(builtInPlugin);
	const location = { machine, folder: ids.folder(dir) };
	h = await testHarness(server, { plugins: [...plugins, ...builtIn], settings: "agent thing", location }, context);
	const requirements = [{ id: "R1", text: "Greets", check: "npm test" }];
	const request = { kind: "review", objective: "Greet", requirements, ruledOut: [] };
	({ project } = await main<{ project: ProjectId }>(
		`return await ${T}propose(${JSON.stringify({ name: "Greeter", request })})`,
	));
	await asOwner(async (ctx) => {
		const held = withTicks(await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project }), "decide");
		await held!.approve({ revision: 1 }, ctx);
	});
	const milestones = [{ title: "Greet", goal: "It greets", requirements: ["R1"] }];
	await main(`return await ${T}plan(${JSON.stringify({ project, milestones })})`);
});
after(async () => {
	await h?.close(context);
	await server?.close(context);
	if (dir) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	for (const name of ["said", "ran"]) rmSync(join(dir, name), { force: true });
});

const asOwner = async <A>(act: (ctx: Call) => Promise<A>) => (await server.client(owner, context)).root(act, context);
const calls = (tool: string, args: object) =>
	fauxAssistantMessage([fauxToolCall(tool, args as never)], { stopReason: "toolUse" });

/** Runs `code` as the main agent's script, and `reviewer` as the critic's, who then fails the work; what the first returned. */
async function main<A>(code: string, reviewer = "return 1"): Promise<A> {
	let ran = false;
	const answer = ({ messages }: { messages: readonly Message[] }) => {
		const first = JSON.stringify(messages.find(({ role }) => role === "user"));
		const replied = messages.some(({ role }) => role === "toolResult");
		if (first.includes("You are an independent reviewer, the critic") && !replied)
			return calls("codemode", { code: reviewer });
		if (first.includes("You are an independent reviewer"))
			return calls("reply", { verdict: "FAIL", summary: "Not yet" });
		if (ran) return fauxAssistantMessage("ok");
		ran = true;
		return calls("codemode", { code });
	};
	h.respond(Array.from({ length: 60 }, () => answer) as never);
	await h.ask("go main", context);
	const { text, isError } = h.results().at(-1)!;
	assert.equal(isError, false, text);
	return JSON.parse(text.slice(text.search(/[[{]/)));
}
/** Has a critic run `code`; what it got, which it leaves in a file, as its answer is a verdict. */
async function critic(code: string): Promise<string> {
	await asOwner(async (ctx) => {
		const now = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		// Each of these submissions fails, and the third blocks the project.
		if (withTicks(now, "read")!.project.value.status === "blocked")
			await withTicks(now, "decide")!.resume({ note: "" }, ctx);
	});
	const keep = `const said = await (async () => { ${code} })().catch((error) => String(error));
await tools.bash({ command: "cat > said <<'EOF'\\n" + JSON.stringify(said) + "\\nEOF" });`;
	await main(`return await ${T}submit(${JSON.stringify({ project, evidence: "ran it" })})`, keep);
	return readFileSync(join(dir, "said"), "utf8");
}
const suite = (text: string) => writeFileSync(join(dir, "suite.sh"), text);
const freed = async () => {
	if (LANE === undefined) return;
	const { Lane } = await import(pathToFileURL(join(LANE, "contract.ts")).href);
	await asOwner(async (ctx) => {
		const { seats } = (await ctx.get(Lane, {})) as unknown as { seats: never };
		await until(seats, (now: readonly unknown[]) => now.length === 0, within("the free lane", ctx));
	});
};

it("lets a reviewer run the whole suite, in the lane where there is one", async () => {
	suite("touch ran; echo two failed; exit 3\n");
	const tool = LANE !== undefined ? `${L}run` : "tools.bash";
	const said = await critic(
		`const { exitCode, output } = await ${tool}({ command: "npm test" }); return { exitCode, output };`,
	);
	assert.match(said, /"exitCode":3,"output":".*two failed/);
	assert.equal(existsSync(join(dir, "ran")), true);
	await freed();
});

it("holds the whole suite back from a reviewer's bash only where that lane does", async () => {
	suite("touch ran\n");
	const said = await critic('return (await tools.bash({ command: "npm test" })).exitCode;');
	if (holds) assert.match(said, /blocked.*Run the whole command with beowulf__lane__tools__run/);
	else assert.equal(said, "0\n");
	assert.equal(existsSync(join(dir, "ran")), !holds);
});

it("gives a reviewer nothing else: no edit, no write, no project's tools, and no say over the lane's switches", async () => {
	const halting = JSON.stringify({ project, status: "failed", reason: "x" });
	const said = await critic(
		`const tried = async (act) => { try { return ["did", await act()]; } catch (error) { return String(error); } };
return {
	names: ["read", "bash", "edit", "write"].filter((name) => name in tools),
	make: await tried(() => ${L}make({ disabled: ["run"] })),
	halt: await tried(() => ${T}halt(${halting})),
};`,
	);
	const { names, make, halt } = JSON.parse(said);
	assert.deepEqual(names, ["read", "bash"]);
	assert.match(JSON.stringify(halt), /does not exist/);
	assert.match(JSON.stringify(make), LANE !== undefined ? /only to run commands in the lane/ : /does not exist/);
});

it(
	"runs it with bash again in a project where a person turned that default off",
	{ skip: !holds && "needs LANE_ROAM with a Lane that holds suites back" },
	async () => {
		const { HeavyCommands } = await import(pathToFileURL(join(LANE!, "contract.ts")).href);
		suite("touch ran\n");
		const by = { kind: "person", person: owner.person } as const;
		const [pi, folder] = await server.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const workspace = await things.pi({}, ctx);
			const input = { workspace, name: "App", input: { folder: dir }, by };
			return [workspace, (await makeWorkspace(things, ProjectFolder, input, ctx)).workspace] as const;
		}, context);
		await asOwner(async (ctx) => {
			const here = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
			await here.moveWorkspace({ workspace: h.workspace, to: folder }, ctx);
			const heavy = (await ctx.get(HeavyCommands, { project: folder })) as unknown as {
				turn: (args: object, ctx: Call) => Promise<null>;
			};
			await heavy.turn({ id: "package-test", on: false }, ctx);
		});
		assert.equal(await critic('return (await tools.bash({ command: "npm test" })).exitCode;'), "0\n");
	},
);
