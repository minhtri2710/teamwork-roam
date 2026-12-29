// The page's project on the case's server: a real one in a session, brought to its state by an agent's and a person's steps.
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
	sessionOf,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { caseServer } from "@earendil-works/pi-roam/v1/testing";
import { type ProjectId, ProjectKind } from "../contract.ts";
import { teamworkPlugin } from "../plugin.ts";
import { GATES } from "../src/gates.ts";
import type { Project, Request } from "../src/project.ts";

const REQUEST: Request = {
	kind: "general",
	objective: "A polite greeter",
	requirements: [{ id: "R1", text: "Greets", check: "run it" }],
	ruledOut: ["libraries"],
	level: "hard",
};

export type Made = { readonly session: WorkspaceId; readonly thing: ProjectId };

/** A draft at revision 4, which no new project has, in a new session of `team`. */
export async function draft(team: WorkspaceId): Promise<Made> {
	// Not the page's person: a maker is Admin of what they made, whatever their role in the team.
	const by = { kind: "plugin", plugin: teamworkPlugin.name } as const;
	const made = await caseServer().host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const place = { workspace: team, name: "Session", input: { model: null }, by };
		const { workspace: session } = await makeWorkspace(things, SessionWorkspace, place, ctx);
		const args = { workspace: session, name: "Greeter", input: REQUEST, by };
		return { session, thing: (await makeThing(things, ProjectKind, args, ctx)).thing };
	}, context);
	await asAgent(made, async (agent, ctx) => {
		for (let revision = 1; revision < 4; revision++) await agent.revise(REQUEST, ctx);
	});
	return made;
}

/** A project blocked in its only milestone: one round cut short, one the critic failed. */
export async function blocked(team: WorkspaceId, person: PersonId, name: string): Promise<Made> {
	const made = await approved(team, person, name);
	await asAgent(made, async (agent, ctx) => {
		await agent.plan({ milestones: [{ title: "Greet", goal: "It greets", requirements: ["R1"] }] }, ctx);
		await agent.own({ workers: [{ name: "ann", paths: ["src/a"] }] }, ctx);
		await agent.openRound({ run: 0, evidence: "x" }, ctx);
		await agent.openRound({ run: 1, evidence: "x" }, ctx);
		await agent.closeRound({ run: 1, verdicts: [{ gate: "critic", pass: false, summary: "It is rude" }] }, ctx);
		await agent.halt({ status: "blocked", reason: "M1 did not pass" }, ctx);
	});
	return made;
}

/** A project whose first milestone passed; the second is the current one. */
export async function second(team: WorkspaceId, person: PersonId, name: string): Promise<Made> {
	const made = await approved(team, person, name);
	const milestones = ["Greet", "Again"].map((title) => ({ title, goal: "It greets", requirements: ["R1"] }));
	await asAgent(made, async (agent, ctx) => {
		await agent.plan({ milestones }, ctx);
		await agent.openRound({ run: 1, evidence: "x" }, ctx);
		const verdicts = GATES.general.map((gate) => ({ gate, pass: true, summary: "ran it" }));
		await agent.closeRound({ run: 1, verdicts }, ctx);
	});
	return made;
}

/** The agent of a running project names its workers anew, which is a change of the project. */
export async function changed(made: Made): Promise<void> {
	await asAgent(made, async (agent, ctx) => {
		await agent.own({ workers: [{ name: "ann", paths: ["src/a"] }] }, ctx);
	});
}

/** A draft that person `person` approved. */
async function approved(team: WorkspaceId, person: PersonId, name: string): Promise<Made> {
	const made = await draft(team);
	const { session: workspace, thing } = made;
	await caseServer().host.root(
		async (ctx) => {
			const project = await ctx.get(ProjectKind.contract, { workspace, thing });
			await withTicks(project, "decide")!.approve({ revision: 4 }, ctx);
		},
		context,
		{ principal: { kind: "person", person, name } },
	);
	return made;
}

/** Person `person` stops the project, from another page. */
export async function stopped({ session: workspace, thing }: Made, person: PersonId, name: string): Promise<void> {
	await caseServer().host.root(
		async (ctx) => {
			await withTicks(await ctx.get(ProjectKind.contract, { workspace, thing }), "decide")!.stop({ note: "" }, ctx);
		},
		context,
		{ principal: { kind: "person", person, name } },
	);
}

/** The project as the server has it. */
export async function stored({ session: workspace, thing }: Made): Promise<Project> {
	return caseServer().host.root(
		async (ctx) => (await ctx.get(ProjectKind.contract, { workspace, thing })).project!.value,
		context,
	);
}

/** Has the session's agent work on the project, as its worker does. */
async function asAgent(
	{ session: workspace, thing }: Made,
	work: (agent: Agent, ctx: Ctx<PiRoamPrincipal>) => Promise<void>,
): Promise<void> {
	await caseServer().host.root(
		async (ctx) => work(working(await ctx.get(ProjectKind.contract, { workspace, thing }))!, ctx),
		context,
		{ principal: { kind: "worker", session: sessionOf(workspace) } },
	);
}
type Agent = NonNullable<ReturnType<typeof working>>;
const working = (ref: Reference<typeof ProjectKind.contract>) => withTicks(ref, "work");
