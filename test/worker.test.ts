// The worker's part in a real session worker: the prompt section, the ownership gate, who may call what, and a review
// that a restart cuts off.
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	until,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import { OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	ids,
	owner as machineOwner,
	type PagePerson,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-roam/v1/worker";
import { type ProjectId, ProjectKind } from "../contract.ts";
import type { Project } from "../src/project.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const T = "tools.beowulf__teamwork__project__";
const SPAWN = "tools.pi__subagents__tools__spawn";
const BUILT_IN = ["subagents", "environments", "tools"].map(builtInPlugin);

let folder: string;
/** The plugin as it runs: a copy, which a test may update. */
let plugin: string;
let server: TestServer;
let owner: PagePerson;
let h: TestHarness;

before(async () => {
	folder = await mkdtemp(join(tmpdir(), "teamwork-worker-"));
	plugin = await realpath(await mkdtemp(join(tmpdir(), "teamwork-plugin-")));
	await cp(ROOT, plugin, { recursive: true, filter: (path) => !/\/(node_modules|\.git|test)$/.test(path) });
	await symlink(join(ROOT, "node_modules"), join(plugin, "node_modules"));
	server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	owner = await machineOwner(server, context);
	const machine = await server.host.root(async (ctx) => {
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		return (await until(one.thing, (thing) => thing !== "", within("This device", ctx))) as MachineId;
	}, context);
	const location = { machine, folder: ids.folder(folder) };
	h = await testHarness(server, { plugins: [plugin, ...BUILT_IN], settings: "agent thing", location }, context);
});
after(async () => {
	await h?.close(context);
	await server?.close(context);
	for (const made of [folder, plugin]) await rm(made, { recursive: true, force: true });
});

type Step = (request: { messages: readonly Message[] }, options?: { signal?: AbortSignal }) => unknown;
const calls = (tool: string, args: object) =>
	fauxAssistantMessage([fauxToolCall(tool, args as never)], { stopReason: "toolUse" });
/** What a request's agent was asked last. */
const asked = (messages: readonly Message[]) => JSON.stringify(messages.findLast(({ role }) => role === "user"));
const isMain = (messages: readonly Message[]) =>
	messages.some((message) => message.role === "user" && JSON.stringify(message).includes("go main"));
/** The gate a request's reviewer is, by its task; undefined: another agent's request. */
const gateOf = (messages: readonly Message[]) =>
	/You are an independent reviewer, the ([a-z-]+) of/.exec(asked(messages))?.[1];
const verdict = (pass: boolean, summary: string) => {
	const said = pass ? "PASS" : "FAIL";
	return calls("reply", { verdict: said, summary, requirements: [{ id: "R1", verdict: said }] });
};
const answersWith = (step: Step) => h.respond(Array.from({ length: 100 }, () => step) as never);

/** Runs `code` as the main agent's script; `others` answers for its subagents. Gives the script's result text. */
async function script(code: string, others: Step = () => fauxAssistantMessage("ok")): Promise<string> {
	let ran = false;
	answersWith((request, options) => {
		if (!isMain(request.messages)) return others(request, options);
		if (ran || !asked(request.messages).includes("go main")) return fauxAssistantMessage("ok");
		ran = true;
		return calls("codemode", { code });
	});
	await h.ask("go main", context);
	return h.results().at(-1)!.text;
}

async function asOwner<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return (await server.client(owner, context)).root(fn, context);
}

/** An approved project with one planned milestone. */
async function running(name: string): Promise<ProjectId> {
	const requirements = [{ id: "R1", text: "Greets", check: "run it" }];
	const request = JSON.stringify({ kind: "general", objective: name, requirements, ruledOut: [] });
	const said = await script(`return await ${T}propose({ name: "${name}", request: ${request} })`);
	const project = /"project":\s*"([^"]+)"/.exec(said)?.[1] as ProjectId;
	assert.ok(project, said);
	await decide(project, (it, ctx) => it.approve({ revision: 1 }, ctx));
	const milestones = JSON.stringify([{ title: "Greet", goal: "It greets", requirements: ["R1"] }]);
	assert.match(
		await script(`return await ${T}plan({ project: "${project}", milestones: ${milestones} })`),
		/"ok":\s*true/,
	);
	return project;
}

function decide(project: ProjectId, step: (it: Decider, ctx: Ctx<PiRoamPrincipal>) => Promise<null>) {
	return asOwner(async (ctx) => {
		const held = withTicks(await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project }), "decide");
		return step(held!, ctx);
	});
}
type Decider = {
	approve(args: { revision: number }, ctx: Ctx<PiRoamPrincipal>): Promise<null>;
	stop(args: { note: string }, ctx: Ctx<PiRoamPrincipal>): Promise<null>;
	resume(args: { note: string }, ctx: Ctx<PiRoamPrincipal>): Promise<null>;
};

type Worker = {
	openRound(args: { run: number; evidence: string }, ctx: Ctx<PiRoamPrincipal>): Promise<unknown>;
	dropRound(args: { run: number }, ctx: Ctx<PiRoamPrincipal>): Promise<unknown>;
};

const reaches = (project: ProjectId, wanted: (now: Project) => boolean) =>
	asOwner(async (ctx) => {
		const held = withTicks(await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project }), "read")!;
		return until(held.project, (now) => now !== undefined && wanted(now), within("the project", ctx));
	});

/** Stops `project`. The server ends subagents in a worker of its own here, which has none: `e2e.test.ts` ends real ones. */
const stop = (project: ProjectId) =>
	decide(project, (it, ctx) => it.stop({ note: "" }, ctx)).catch((error) =>
		assert.match(String(error), /no conversation/),
	);

it("guides the main agent only while a project is active, and sends a milestone back on one objection", async () => {
	await script("return 1");
	assert.equal(h.sections().has("teamwork"), false);
	const project = await running("Objected");
	const reviewers: boolean[] = [];
	const said = await script(`return await ${T}submit({ project: "${project}", evidence: "ran it" })`, (request) => {
		reviewers.push(JSON.stringify(request.messages).includes("You run the teamwork projects below"));
		const gate = gateOf(request.messages);
		return verdict(gate !== "challenger", `${gate} spoke`);
	});
	const guided = h.sections().get("teamwork") ?? "";
	assert.match(guided, /You run the teamwork projects below/);
	assert.ok(guided.includes("challenger spoke"), guided);
	assert.deepEqual(reviewers, [false, false, false], "three gates, no Success Auditor, none guided");
	assert.match(said, /"passed":\s*false/);
	assert.match(said, /"roundsLeft":\s*2/);

	await stop(project);
	await script("return 1");
	assert.equal(h.sections().get("teamwork") ?? "", "");
});

it("keeps workers to the paths they own, also from a script", async () => {
	const project = await running("Owned");
	const said = await script(
		`await ${T}own({ project: "${project}", workers: [{ name: "ann", paths: ["a"] }] });
		const tried = async (run) => { try { await run(); return "wrote"; } catch (error) { return String(error); } };
		const main = await tried(() => tools.write({ path: "a/x.txt", content: "main" }));
		const free = await tried(() => tools.write({ path: "free.txt", content: "main" }));
		await ${SPAWN}({ name: "ann", task: "write yours", once: true });
		return { main, free };`,
		({ messages }) => {
			const write = (path: string) => `try { await tools.write({ path: "${path}", content: "ann" }) } catch {}`;
			return messages.at(-1)?.role === "user"
				? calls("codemode", { code: `${write("a/x.txt")}; ${write("b.txt")}` })
				: fauxAssistantMessage("ok");
		},
	);
	assert.match(said, /a\/x\.txt belongs to ann/);
	assert.match(said, /"free":\s*"wrote"/);
	assert.equal(await readFile(join(folder, "a/x.txt"), "utf8"), "ann");
	await assert.rejects(readFile(join(folder, "b.txt")), /ENOENT/);
	await stop(project);
});

it("holds an owner that still works to its paths after a halt, and frees them once it is done", async () => {
	const project = await running("Waiting");
	const go = Promise.withResolvers<void>();
	const write = (path: string, content: string) =>
		`try { await tools.write({ path: "${path}", content: "${content}" }) } catch {}`;
	await script(
		`await ${T}own({ project: "${project}", workers: [{ name: "eve", paths: ["e"] }] });
		await ${SPAWN}({ name: "eve", task: "write yours" });`,
		async ({ messages }) => {
			if (messages.at(-1)?.role !== "user") return fauxAssistantMessage("ok");
			await go.promise;
			return calls("codemode", { code: `${write("e/x.txt", "eve")}; ${write("outside.txt", "eve")}` });
		},
	);
	await script(`await ${T}halt({ project: "${project}", status: "blocked", reason: "Needs a key" })`);
	const main = 'return await tools.write({ path: "e/x.txt", content: "main" })';
	assert.match(await script(main), /belongs to eve/);
	go.resolve();
	const wrote = async () => (await readFile(join(folder, "e/x.txt"), "utf8").catch(() => "")) === "eve";
	while (!(await wrote())) await new Promise((resolve) => setTimeout(resolve, 20));
	await new Promise((resolve) => setTimeout(resolve, 500));
	await assert.rejects(readFile(join(folder, "outside.txt")), /ENOENT/);
	assert.doesNotMatch(await script(main), /belongs to eve/);
	assert.equal(await readFile(join(folder, "e/x.txt"), "utf8"), "main");
	await stop(project);
});

/** How often each named agent asked its model, by `I am <name>` in its task; it answers once `go` lets it. */
function counted(go: Promise<unknown>, asks: Map<string, number>): Step {
	return async ({ messages }, options) => {
		if (isMain(messages)) return fauxAssistantMessage("ok");
		const name = /I am (\w+)/.exec(JSON.stringify(messages))?.[1] ?? "other";
		asks.set(name, (asks.get(name) ?? 0) + 1);
		const cut = new Promise((_, reject) =>
			options?.signal?.addEventListener("abort", () => reject(new Error("cut off"))),
		);
		await Promise.race([go, cut]);
		if (messages.at(-1)?.role !== "user") return fauxAssistantMessage("ok");
		return calls("codemode", { code: `await tools.write({ path: "late/${name}.txt", content: "x" })` });
	};
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 1500));
const late = async () => (await readdir(join(folder, "late")).catch(() => [])).toSorted();

it("lets a stopped project's owner do nothing more, also after a restart or spawned late, and nobody else", async () => {
	const [project, other] = [await running("Ends"), await running("Goes on")];
	const go = Promise.withResolvers<void>();
	const asks = new Map<string, number>();
	const step = counted(go.promise, asks);
	const owners = (names: string[]) => JSON.stringify(names.map((name) => ({ name, paths: [`late/${name}.txt`] })));
	await script(
		`await ${T}own({ project: "${project}", workers: ${owners(["gil", "hal", "ida"])} });
		await ${T}own({ project: "${other}", workers: ${JSON.stringify([{ name: "ida", paths: ["late"] }])} });
		for (const name of ["gil", "ida", "joe"]) await ${SPAWN}({ name, task: "I am " + name });`,
		step,
	);
	while (asks.size < 3) await new Promise((resolve) => setTimeout(resolve, 20));
	await stop(project);
	const said = await script(
		`try { await ${SPAWN}({ name: "hal", task: "I am hal" }); return "spawned"; } catch (error) { return String(error); }`,
		step,
	);
	assert.match(said, /person stopped/);
	asks.clear();
	answersWith(step);
	await h.restart(context);
	await h.harness(context);
	go.resolve();
	await settled();
	assert.deepEqual([asks.has("gil"), asks.has("hal"), asks.has("ida"), asks.has("joe")], [false, false, true, true]);
	assert.deepEqual(await late(), ["ida.txt"]);

	await decide(project, (it, ctx) => it.resume({ note: "" }, ctx));
	await script(`await tools.pi__subagents__tools__send({ to: "gil", message: "I am gil, go on" });`, step);
	await settled();
	assert.deepEqual(await late(), ["gil.txt", "ida.txt"], "it works again once the project does");
	for (const one of [project, other]) await stop(one);
});

it("starts no Success Auditor for a project that was stopped, and ends its reviewers", async () => {
	const project = await running("Audited");
	const go = Promise.withResolvers<void>();
	const asked: string[] = [];
	script(`return await ${T}submit({ project: "${project}", evidence: "ran it" })`, async ({ messages }) => {
		const gate = gateOf(messages) ?? "none";
		asked.push(gate);
		if (gate === "auditor") await go.promise;
		return verdict(true, "checked");
	}).catch(() => {});
	while (asked.length < 3) await new Promise((resolve) => setTimeout(resolve, 20));
	await stop(project);
	go.resolve();
	await settled();
	assert.equal(asked.includes("success-auditor"), false);
	const left = await reaches(project, () => true);
	assert.deepEqual([left.status, left.open], ["stopped", null]);
});

it("keeps others out of what an owner still works on after a halt, though it also owns in a running project", async () => {
	const [halted, other] = [await running("Halts"), await running("Runs")];
	const go = Promise.withResolvers<void>();
	const said = await script(
		`await ${T}own({ project: "${halted}", workers: [{ name: "kay", paths: ["k1"] }] });
		await ${T}own({ project: "${other}", workers: [{ name: "kay", paths: ["k2"] }] });
		await ${SPAWN}({ name: "kay", task: "wait" });
		await ${T}halt({ project: "${halted}", status: "blocked", reason: "Needs a key" });
		try { await tools.write({ path: "k1/x.txt", content: "main" }); return "wrote"; } catch (error) { return String(error); }`,
		async () => {
			await go.promise;
			return fauxAssistantMessage("ok");
		},
	);
	go.resolve();
	assert.match(said, /belongs to kay/);
	for (const one of [halted, other]) await stop(one);
});

it("frees an owner's paths once it was stopped, archived or failed, if it never started, and after a restart", async () => {
	const project = await running("Halted");
	const names = ["halted", "shelved", "failing", "restarted"];
	const ends = new Map(names.map((name) => [name, Promise.withResolvers<unknown>()]));
	const work: Step = ({ messages }, options) => {
		const end = ends.get(/WORK (\w+)/.exec(asked(messages))?.[1] ?? "");
		if (end === undefined) return fauxAssistantMessage("ok");
		const cut = new Promise((_, reject) =>
			options?.signal?.addEventListener("abort", () => reject(new Error("cut off"))),
		);
		return Promise.race([end.promise, cut]);
	};
	const workers = [...names, "absent"].map((name) => ({ name, paths: [name] }));
	await script(
		`await ${T}own({ project: "${project}", workers: ${JSON.stringify(workers)} });
		for (const name of ${JSON.stringify(names)}) await ${SPAWN}({ name, task: "WORK " + name });
		await ${T}halt({ project: "${project}", status: "blocked", reason: "Needs a key" });`,
		work,
	);
	const write = async (name: string) =>
		script(
			`try { await tools.write({ path: "${name}/x.txt", content: "main" }); return "wrote"; } catch (error) { return String(error); }`,
			work,
		);
	const freed = async (name: string) => {
		for (let i = 0; i < 50 && !(await write(name)).includes("wrote"); i++)
			await new Promise((resolve) => setTimeout(resolve, 50));
		assert.match(await write(name), /wrote/, name);
	};
	await freed("absent");
	for (const name of names) assert.match(await write(name), new RegExp(`belongs to ${name}, which still works`));

	const STOP = "tools.pi__subagents__tools__stop";
	await script(`await ${STOP}({ name: "halted" }); await ${STOP}({ name: "shelved", archive: true });`, work);
	ends.get("failing")!.resolve(fauxAssistantMessage("", { stopReason: "error", errorMessage: "No such model" }));
	for (const name of ["halted", "shelved", "failing"]) await freed(name);

	await h.restart(context);
	await h.harness(context);
	assert.match(await write("restarted"), /belongs to restarted, which still works/);
	ends.get("restarted")!.resolve(fauxAssistantMessage("ok"));
	await freed("restarted");
	await stop(project);
});

it("takes an owner's paths from the folder it works in, whoever writes", async () => {
	const project = await running("Elsewhere");
	await mkdir(join(folder, "sub"));
	const said = await script(
		`await ${T}own({ project: "${project}", workers: [{ name: "fay", paths: ["f"] }] });
		await ${SPAWN}({ name: "fay", task: "wait", location: { folder: ${JSON.stringify(join(folder, "sub"))} } });
		const tried = async (path) => { try { await tools.write({ path, content: "main" }); return "wrote"; } catch (error) { return String(error); } };
		return { hers: await tried("sub/f/x.txt"), other: await tried("f/x.txt") };`,
	);
	assert.match(said, /"hers":\s*"[^"]*belongs to fay/);
	assert.match(said, /"other":\s*"wrote"/);
	await stop(project);
});

it("locks no owner out of its paths that an owner in another project has around them", async () => {
	const [one, two] = [await running("Around"), await running("Inside")];
	await script(
		`await ${T}own({ project: "${one}", workers: [{ name: "cleo", paths: ["lib"] }] });
		await ${T}own({ project: "${two}", workers: [{ name: "dan", paths: ["lib/d"] }] });
		for (const name of ["cleo", "dan"]) await ${SPAWN}({ name, task: "I am " + name, once: true });`,
		({ messages }) => {
			const me = JSON.stringify(messages).includes("I am cleo") ? "cleo" : "dan";
			const write = (path: string) => `try { await tools.write({ path: "${path}", content: "${me}" }) } catch {}`;
			return messages.at(-1)?.role === "user"
				? calls("codemode", { code: `${write(`lib/${me}.txt`)}; ${write(`lib/d/${me}.txt`)}` })
				: fauxAssistantMessage("ok");
		},
	);
	assert.deepEqual((await readdir(join(folder, "lib"))).toSorted(), ["cleo.txt", "d"]);
	assert.deepEqual(await readdir(join(folder, "lib/d")), ["dan.txt"]);
	for (const project of [one, two]) await stop(project);
});

it("neither guides nor guards a session for a project that lives above it", async () => {
	const project = await running("Moved up");
	await script(`await ${T}own({ project: "${project}", workers: [{ name: "ann", paths: ["above"] }] });`);
	const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	await asOwner(async (ctx) => {
		const above = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
		await above.moveThing({ thing: project, from: h.workspace }, ctx);
	});
	const said = await script('return await tools.write({ path: "above/x.txt", content: "main" })');
	assert.doesNotMatch(said, /belongs to ann/);
	assert.equal(h.sections().get("teamwork") ?? "", "");
});

it("leaves no milestone in review when its submission is stopped", async () => {
	const project = await running("Aborted");
	let reviewers = 0;
	script(`return await ${T}submit({ project: "${project}", evidence: "ran it" })`, (_request, options) => {
		reviewers++;
		return new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("cut off"))));
	}).catch(() => {});
	while (reviewers < 3) await new Promise((resolve) => setTimeout(resolve, 20));
	assert.notEqual((await reaches(project, () => true)).open, null);
	const main = await (await h.harness(context)).durable.conversation(conversationId(ROOT_CONVERSATION), context);
	await main!.abort(context);
	const left = await reaches(project, ({ open }) => open === null);
	const rounds = left.milestones[0]!.rounds.map(({ evidence, verdicts }) => [evidence, verdicts.length]);
	assert.deepEqual([left.status, rounds], ["running", [["ran it", 0]]], "cut short, for good");
	await stop(project);
});

it("opens no submission again that ended before a stop and a resume", async () => {
	const project = await running("Ended");
	const working = <A>(act: (it: Worker, ctx: Ctx<PiRoamPrincipal>) => Promise<A>) =>
		h.host.root(async (ctx) => {
			const held = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			return act(withTicks(held, "work")!, ctx);
		}, context);
	const old = { run: 900_001, evidence: "before" };
	await working((it, ctx) => it.openRound(old, ctx));
	await working((it, ctx) => it.dropRound({ run: old.run }, ctx));
	await stop(project);
	await decide(project, (it, ctx) => it.resume({ note: "" }, ctx));
	await assert.rejects(
		working((it, ctx) => it.openRound(old, ctx)),
		/no longer counts/,
	);
	assert.equal((await reaches(project, () => true)).open, null);
	await stop(project);
});

it("lets no submission from before a stop go on after a resume, nor its verdicts count", async () => {
	const project = await running("Resumed");
	const submit = (evidence: string) => `return await ${T}submit({ project: "${project}", evidence: "${evidence}" })`;
	const seen: string[] = [];
	script(submit("before"), ({ messages }, options) => {
		const gate = gateOf(messages) ?? "none";
		seen.push(gate);
		if (gate !== "auditor") return verdict(true, "before the stop");
		return new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("cut off"))));
	}).catch(() => {});
	while (seen.length < 3) await new Promise((resolve) => setTimeout(resolve, 20));
	// The two verdicts are in.
	await new Promise((resolve) => setTimeout(resolve, 1000));
	await stop(project);
	await decide(project, (it, ctx) => it.resume({ note: "" }, ctx));
	const again: string[] = [];
	const pass: Step = ({ messages }) => {
		const gate = gateOf(messages);
		if (gate === undefined) return fauxAssistantMessage("ok");
		again.push(gate);
		return verdict(true, "after the resume");
	};
	answersWith(pass);
	await h.restart(context);
	await h.harness(context);
	await new Promise((resolve) => setTimeout(resolve, 3000));
	const left = await reaches(project, () => true);
	assert.deepEqual([left.status, left.open, left.milestones[0]!.done], ["running", null, false]);

	again.length = 0;
	assert.match(await script(submit("after"), pass), /"passed":\s*true/);
	const done = await reaches(project, ({ status }) => status === "done");
	assert.deepEqual(again.toSorted(), ["auditor", "challenger", "critic", "success-auditor"]);
	const said = done.milestones[0]!.rounds.flatMap(({ verdicts }) => verdicts.map(({ summary }) => summary));
	assert.deepEqual([...new Set(said)], ["after the resume"]);
});

it("gives a gate five reviewers that are ended from outside, then ends the submission, which can be sent again", async () => {
	const project = await running("Attempts");
	const submit = `return await ${T}submit({ project: "${project}", evidence: "ran it" })`;
	const { durable } = await h.harness(context);
	const names = new Set<string>();
	let over = false;
	const ending = (async () => {
		while (!over) {
			for (const status of ["running", "completing"] as const) {
				const { items } = await durable.commit((tx) => tx.scanTasks({ status }, 200), context);
				for (const { id, kind } of items) if (/anchor/.test(kind)) await durable.abortTask(id, context);
			}
			await new Promise((done) => setTimeout(done, 20));
		}
	})();
	const said = await script(submit, async ({ messages }, options) => {
		const gate = gateOf(messages);
		if (gate === undefined) return fauxAssistantMessage("ok");
		names.add(JSON.stringify(messages.length) + gate + names.size);
		// Without a limit it would never end.
		if (names.size > 40) return verdict(true, "fine");
		await new Promise<void>((done) => options?.signal?.addEventListener("abort", () => done(), { once: true }));
		return fauxAssistantMessage("late");
	});
	over = true;
	await ending;
	assert.match(said, /was ended 5 times before it could answer/);
	const { milestones, status } = await reaches(project, ({ open }) => open === null);
	assert.deepEqual(
		[status, milestones[0]!.allowed - milestones[0]!.rounds.length, milestones[0]!.rounds.map((one) => one.verdicts)],
		["running", 3, [[]]],
	);
	const pass: Step = ({ messages }) =>
		gateOf(messages) === undefined ? fauxAssistantMessage("ok") : verdict(true, "fine");
	assert.match(await script(submit, pass), /"passed":\s*true/);
});

it("ends a submission without a verdict when a reviewer was blocked, at no cost, unless another objects", async () => {
	const project = await running("Blocked");
	const submit = `return await ${T}submit({ project: "${project}", evidence: "ran it" })`;
	const gates: string[] = [];
	const blocking =
		(critic: boolean, blocked = "auditor"): Step =>
		({ messages }) => {
			const gate = gateOf(messages);
			if (gate === undefined) return fauxAssistantMessage("ok");
			gates.push(gate);
			if (gate === blocked) {
				const requirements = [{ id: "R1", verdict: "BLOCKED" }];
				return calls("reply", { verdict: "BLOCKED", summary: "npm test was refused", requirements });
			}
			return verdict(gate !== "critic" || critic, "the door is open");
		};
	const said = await script(submit, blocking(true));
	assert.match(said, /the auditor was blocked: npm test was refused.*did not pass.*no round/);
	assert.deepEqual(gates.toSorted(), ["auditor", "challenger", "critic"], "no Success Auditor");
	const { milestones, status } = await reaches(project, ({ open }) => open === null);
	const [{ allowed, rounds, done }] = milestones as [(typeof milestones)[number]];
	assert.deepEqual(
		[status, done, allowed - rounds.length, rounds.map((one) => one.verdicts)],
		["running", false, 3, [[]]],
	);
	const last = await script(submit, blocking(true, "success-auditor"));
	assert.match(last, /the success-auditor was blocked: npm test was refused.*did not pass.*no round/);
	const objected = await script(submit, blocking(false));
	assert.match(objected, /"passed":\s*false/);
	assert.match(objected, /"roundsLeft":\s*2/);
	assert.match(objected, /the door is open/);
	assert.match(objected, /Blocked, so this says nothing about the work: npm test was refused/);
	const pass: Step = ({ messages }) =>
		gateOf(messages) === undefined ? fauxAssistantMessage("ok") : verdict(true, "fine");
	assert.match(await script(submit, pass), /"passed":\s*true/);
});

it("finishes a review that a restart cut off, as the same round", async () => {
	const project = await running("Restarted");
	const seen: string[] = [];
	const code = `return await ${T}submit({ project: "${project}", evidence: "ran it" })`;
	const asking = script(code, ({ messages }, options) => {
		seen.push(gateOf(messages) ?? "none");
		return new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("cut off"))));
	});
	asking.catch(() => {});
	while (seen.length < 3) await new Promise((resolve) => setTimeout(resolve, 20));
	answersWith(({ messages }) =>
		gateOf(messages) === undefined ? fauxAssistantMessage("ok") : verdict(true, "checked"),
	);
	await h.restart(context);
	const done = await reaches(project, ({ status }) => status === "done");
	assert.equal(done.milestones[0]!.rounds.length, 1);
	assert.deepEqual(
		done.milestones[0]!.rounds[0]!.verdicts.map(({ gate, summary }) => [gate, summary]),
		["critic", "challenger", "auditor", "success-auditor"].map((gate) => [gate, "checked"]),
	);
});

it("finishes a review that an update cut off, though its reviewers are told something else now", async () => {
	const project = await running("Updated");
	let reviewers = 0;
	const code = `return await ${T}submit({ project: "${project}", evidence: "ran it" })`;
	script(code, (_request, options) => {
		reviewers++;
		return new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("cut off"))));
	}).catch(() => {});
	while (reviewers < 3) await new Promise((resolve) => setTimeout(resolve, 20));
	const gates = join(plugin, "src/gates.ts");
	const text = await readFile(gates, "utf8");
	await writeFile(gates, text.replace("You did not do this work.", "Others did this work."));
	await server.apply(context);
	answersWith(({ messages }) =>
		gateOf(messages) === undefined ? fauxAssistantMessage("ok") : verdict(true, "checked"),
	);
	await h.restart(context);
	const done = await reaches(project, ({ open }) => open === null);
	assert.deepEqual([done.status, done.milestones[0]!.rounds.length], ["done", 1]);
});
