// The reviewers' level, on a real session worker with a stand-in for Utils beside it: unset, set, changed during a
// review and after a restart, and without Utils.
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, until, withTicks } from "@earendil-works/pi-roam/v1";
import { owner, within } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-roam/v1/worker";
import { type ProjectId, ProjectKind } from "../contract.ts";
import type { Level, Project } from "../src/project.ts";
import { FAULTS, type LevelsSession, levelsSession } from "./levels-session.ts";

const T = "tools.beowulf__teamwork__project__";
/** What a gate's reviewer answers on the model it was asked on. */
type Reviewer = (gate: string, model: string, signal?: AbortSignal) => unknown;

const calls = (tool: string, args: object) =>
	fauxAssistantMessage([fauxToolCall(tool, args as never)], { stopReason: "toolUse" });
const verdict = (pass: boolean) => {
	const said = pass ? "PASS" : "FAIL";
	return calls("reply", { verdict: said, summary: "Seen", requirements: [{ id: "R1", verdict: said }] });
};

function answers({ h }: LevelsSession, reviewer: Reviewer, code?: string) {
	let left = code;
	const answer = (
		{ messages }: { messages: readonly Message[] },
		options: { signal?: AbortSignal } | undefined,
		_: unknown,
		model: { id: string },
	) => {
		const asked = JSON.stringify(messages.findLast(({ role }) => role === "user"));
		const gate = /You are an independent reviewer, the ([a-z-]+) of/.exec(asked)?.[1];
		if (gate !== undefined) return reviewer(gate, model.id, options?.signal);
		if (left === undefined || !asked.includes("go main")) return fauxAssistantMessage("ok");
		const run = left;
		left = undefined;
		return calls("codemode", { code: run });
	};
	h.respond(Array.from({ length: 100 }, () => answer) as never);
}
/** Runs `code` as the main agent's script and gives its result's text. */
async function script(session: LevelsSession, code: string, reviewer: Reviewer = () => verdict(true)): Promise<string> {
	answers(session, reviewer, code);
	await session.h.ask("go main", context);
	const { text, isError } = session.h.results().at(-1)!;
	assert.equal(isError, false, text);
	return text;
}

const asOwner = async <R>({ server, h }: LevelsSession, thing: ProjectId, act: (ref: Ref, ctx: Call) => Promise<R>) =>
	(await server.client(await owner(server, context), context)).root(
		async (ctx) => act(await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing }), ctx),
		context,
	);
type Call = Parameters<Parameters<Awaited<ReturnType<LevelsSession["server"]["client"]>>["root"]>[0]>[0];
type Ref = Awaited<ReturnType<typeof refOf>>;
const refOf = (ctx: Call, workspace: LevelsSession["h"]["workspace"], thing: ProjectId) =>
	ctx.get(ProjectKind.contract, { workspace, thing });

/** An approved project with one planned milestone, its reviewers on `level`'s model. */
async function running(session: LevelsSession, level: Level): Promise<ProjectId> {
	const requirements = [{ id: "R1", text: "Greets", check: "run it" }];
	const request = JSON.stringify({ kind: "general", objective: "Greet", requirements, ruledOut: [], level });
	const said = await script(session, `return await ${T}propose({ name: "Greeter", request: ${request} })`);
	const project = /"project":\s*"([^"]+)"/.exec(said)![1] as ProjectId;
	await asOwner(session, project, (ref, ctx) => withTicks(ref, "decide")!.approve({ revision: 1 }, ctx));
	const milestones = JSON.stringify([{ title: "Greet", goal: "It greets", requirements: ["R1"] }]);
	await script(session, `return await ${T}plan({ project: "${project}", milestones: ${milestones} })`);
	return project;
}
const submit = (project: ProjectId) => `return await ${T}submit({ project: "${project}", evidence: "ran it" })`;

it("starts a submission's reviewers on their level's model as it is then", async () => {
	const session = await levelsSession("with Utils");
	try {
		const project = await running(session, "hard");
		const seen: string[] = [];
		const objecting: Reviewer = (gate, model) => {
			seen.push(`${gate} ${model}`);
			return verdict(gate !== "critic");
		};
		await script(session, submit(project), objecting);
		assert.deepEqual(
			seen.toSorted(),
			["auditor faux-1", "challenger faux-1", "critic faux-1"],
			"the session's model",
		);

		seen.length = 0;
		await session.levels({ hard: "faux-thinking" });
		const said = await script(session, submit(project), async (gate, model) => {
			seen.push(`${gate} ${model}`);
			await session.levels({ hard: "faux-1" });
			return verdict(true);
		});
		assert.match(said, /"passed":\s*true/);
		assert.deepEqual(
			seen.toSorted(),
			["auditor", "challenger", "critic", "success-auditor"].map((gate) => `${gate} faux-thinking`),
			"changed during the review, whose last reviewer starts after the others",
		);
		assert.deepEqual(session.h.errors, []);
	} finally {
		await session.close();
	}
});

it("goes on with the same model when a restart cut the review off", async () => {
	const session = await levelsSession("with Utils");
	try {
		await session.levels({ hard: "faux-thinking" });
		const project = await running(session, "hard");
		let cut = 0;
		script(session, submit(project), (_gate, _model, signal) => {
			cut++;
			return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("cut off"))));
		}).catch(() => {});
		while (cut < 3) await new Promise((resolve) => setTimeout(resolve, 20));
		await session.levels({ hard: "faux-1" });
		const seen: string[] = [];
		answers(session, (_gate, model) => {
			seen.push(model);
			return verdict(true);
		});
		await session.h.restart(context);
		const done = await asOwner(session, project, (ref, ctx) =>
			until(ref.project!, (now: Project | undefined) => now?.status === "done", within("the project", ctx)),
		);
		assert.equal(done!.milestones[0]!.rounds.length, 1);
		assert.deepEqual([...new Set(seen)], ["faux-thinking"]);
	} finally {
		await session.close();
	}
});

for (const fault of FAULTS)
	it(`starts reviewers on the session's model when Utils's answer is: ${fault}, and says so`, async () => {
		const session = await levelsSession("with Utils");
		try {
			await session.levels({ hard: fault });
			const project = await running(session, "hard");
			const seen = new Set<string>();
			const said = await script(session, submit(project), (_gate, model) => {
				seen.add(model);
				return verdict(true);
			});
			assert.match(said, /"passed":\s*true/);
			assert.match(said, /Level hard gave no model/);
			assert.deepEqual([...seen], ["faux-1"]);
		} finally {
			await session.close();
		}
	});

it("starts reviewers on the session's model without Utils", async () => {
	const session = await levelsSession("without Utils");
	try {
		const project = await running(session, "hard");
		const seen = new Set<string>();
		const said = await script(session, submit(project), (_gate, model) => {
			seen.add(model);
			return verdict(true);
		});
		assert.match(said, /"passed":\s*true/);
		assert.deepEqual([...seen], ["faux-1"]);
		assert.deepEqual(session.h.errors, []);
	} finally {
		await session.close();
	}
});
