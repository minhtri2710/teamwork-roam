// The project kind on the server: its state in one stored value, and a person's decisions told to the session's agent.
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	callerKeyOf,
	defineFacet,
	forbidden,
	type Host,
	idOf,
	invalid,
	isChordError,
	type KindName,
	type PiRoamPrincipal,
	sessionOf,
	ThingsList,
	until,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import {
	callerKey,
	Gives,
	ServerRuntime,
	SessionAccess,
	thingServer,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { type ProjectId, ProjectKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { teamworkPlugin } from "./plugin.ts";
import { endedBy } from "./src/gates.ts";
import * as steps from "./src/project.ts";

const State = teamworkPlugin.thingValue(ProjectKind, "state", {
	version: 2,
	schema: steps.Project,
	empty: steps.EMPTY,
	migrate: (old) => old as steps.Project,
});

/** The project for a holder from before version 3, which knows no `level`. */
const withoutLevel = ({ request: { level: _, ...request }, ...project }: steps.Project) => ({ ...project, request });
const AS_IS = { args: <T>(old: T) => old };
const BEFORE_LEVELS = {
	revise: AS_IS,
	openRound: { result: withoutLevel },
	closeRound: { result: withoutLevel },
};

export default defineFacet((host) => {
	thingServer(host, ProjectKind, {
		accepts: {
			1: { state: { project: withoutLevel }, methods: { ...BEFORE_LEVELS, approve: AS_IS } },
			2: { state: { project: withoutLevel }, methods: BEFORE_LEVELS },
		},
		values: [State],
		implement: ({ thing, workspace, caller, self }) => {
			const state = State.at(self, thing);
			const runtime = self.registry(ServerRuntime);
			const given = self.get(Gives, { workspace, callerKey: callerKeyOf(caller) }).answers;
			const place = self.get(WorkspaceKindOf, { workspace }).kind;
			/** Applies `step` in one transaction; answers the project as it left it. */
			const change = async (step: (project: steps.Project) => void, ctx: Ctx<PiRoamPrincipal>) => {
				let after = steps.EMPTY;
				await state.update((project) => {
					step(project);
					project.revision += 1;
					after = JSON.parse(JSON.stringify(project));
					return project;
				}, ctx);
				return after;
			};
			const agentStep = async (step: (project: steps.Project) => void, ctx: Ctx<PiRoamPrincipal>) => {
				await change(step, ctx);
				return null;
			};
			/** A person's decision: saved, then told to the session's main agent in their name. */
			const decide = async (
				step: (project: steps.Project) => void,
				text: string,
				ctx: Ctx<PiRoamPrincipal>,
				heard?: () => Promise<void>,
			) => {
				// Living in the session itself, not coming down to it from above, where every session sees it.
				const lives = (await until(given, () => true, ctx))[thing]?.depth === 0;
				if (!lives || (await until(place, () => true, ctx)) !== SessionWorkspace.name)
					throw invalid("args", "teamwork: the project is in no session", {
						message: messages.message("noSession"),
					});
				await maySend(workspace, ctx);
				let before = steps.EMPTY;
				const { revision } = await change((project) => {
					before = JSON.parse(JSON.stringify(project));
					step(project);
				}, ctx);
				const { host } = runtime.value;
				const told = () =>
					tell(host, workspace, `${thing}:${revision}`, `[teamwork project ${thing}] ${text}`, ctx.principal);
				try {
					await told().catch((error) => {
						// A link that dropped can't tell whether it was heard. Sent again, a message that was is dropped as a repeat.
						if (isChordError(error) && error.code === "unavailable") return told();
						throw error;
					});
				} catch (error) {
					// The agent heard nothing: taken back, so the person can decide again. The revision goes on: it names what
					// the agent is told.
					await host.root(
						(root) =>
							state.update(
								(project) => (project.revision === revision ? { ...before, revision: revision + 1 } : project),
								root,
							),
						BACKGROUND_CONTEXT,
					);
					throw error;
				}
				await heard?.();
				return null;
			};
			/** Ends the subagents whose project or submission was stopped, also when the caller has left. */
			const end = () => runtime.value.host.root((root) => stopSubagents(workspace, thing, root), BACKGROUND_CONTEXT);
			return {
				project: () => state.value,
				revise: (request, ctx) => agentStep((project) => steps.revise(project, request), ctx),
				plan: ({ milestones }, ctx) => agentStep((project) => steps.plan(project, milestones), ctx),
				own: ({ workers }, ctx) => agentStep((project) => steps.own(project, workers), ctx),
				halt: ({ status, reason }, ctx) => agentStep((project) => steps.halt(project, status, reason), ctx),
				openRound: ({ run, evidence }, ctx) => change((project) => steps.openRound(project, run, evidence), ctx),
				closeRound: ({ run, verdicts }, ctx) => change((project) => steps.closeRound(project, run, verdicts), ctx),
				dropRound: async ({ run }, ctx) => {
					await change((project) => steps.dropRound(project, run), ctx);
					await end();
					return null;
				},
				approve: ({ revision, note = "" }, ctx) =>
					decide(
						(project) => steps.approve(project, revision, note.trim()),
						`I approve the request. Start. ${note}`.trim(),
						ctx,
					),
				sendBack: ({ revision, note }, ctx) => {
					if (note.trim() === "")
						throw invalid("args", "teamwork: a note is needed", { message: messages.message("noteNeeded") });
					const text = `I don't approve the request yet. Propose it again with this changed: ${note}`;
					return decide((project) => steps.sendBack(project, revision, note), text, ctx);
				},
				stop: ({ note }, ctx) =>
					decide(
						steps.stop,
						`I stopped the project. Its reviewers and the owners of its paths are stopped; stop any other subagent that works on it, and work no further on it. ${note}`.trim(),
						ctx,
						// The agent first: a subagent's end is reported to it, and it must know why.
						end,
					),
				resume: ({ note }, ctx) =>
					decide(
						(project) => steps.resume(project, note.trim()),
						`I resumed the project. Go on. ${note}`.trim(),
						ctx,
					),
			};
		},
		making: async ({ thing, input }, ctx) => {
			steps.checkRequest(input);
			await State.start(thing, { ...steps.EMPTY, request: input }, ctx);
		},
	});
});

/** Ends those of project `thing` that work now; the session's worker (`worker.ts`) lets none that comes later do anything. */
async function stopSubagents(workspace: WorkspaceId, thing: ProjectId, root: Ctx<PiRoamPrincipal>): Promise<void> {
	const shown = async (kind: KindName) => {
		const { list } = await root.get(ThingsList, { workspace, kind, from: "" });
		return (await until(list, () => true, root)).rows;
	};
	const row = (await shown(AgentKind.name)).findLast(({ hidden }) => !hidden);
	if (row === undefined) return;
	const projects: steps.Project[] = [];
	const own: steps.Project[] = [];
	for (const one of await shown(ProjectKind.name)) {
		if (one.from !== null) continue;
		const project = await root.get(ProjectKind.contract, { workspace, thing: idOf(ProjectKind, one)! });
		const now = withTicks(project, "read")!.project.value;
		projects.push(now);
		if (one.thing === thing) own.push(now);
	}
	const agent = await root.get(AgentKind.contract, { workspace, thing: idOf(AgentKind, row)! });
	const { rows } = await until(withTicks(agent, "read")!.subagents, () => true, root);
	const session = await root.get(SessionControl, { session: sessionOf(workspace) });
	const stopped = await Promise.allSettled(
		rows
			.filter(({ name }) => endedBy(own, name) !== undefined && endedBy(projects, name) !== undefined)
			.map(({ conversation }) => session.stop({ conversation }, root)),
	);
	for (const each of stopped) if (each.status === "rejected") throw each.reason;
}

/** Refuses a person who may not write to the session's agent: a decision speaks to it in their name. */
async function maySend(workspace: WorkspaceId, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	const { principal } = ctx;
	if (principal?.kind !== "person") throw forbidden("teamwork: only a person decides");
	const access = await ctx.get(SessionAccess, { session: sessionOf(workspace), callerKey: callerKey(principal) });
	const answer = await until(access.answer, (now) => now !== undefined, ctx);
	if (answer?.ticks.includes("send") !== true)
		throw forbidden("teamwork: you may not write to this session's agent", {
			message: messages.message("mayNotSend"),
		});
}

async function tell(
	host: Pick<Host<PiRoamPrincipal>, "root">,
	workspace: WorkspaceId,
	requestId: string,
	text: string,
	principal: PiRoamPrincipal | undefined,
): Promise<void> {
	if (principal?.kind !== "person") return;
	const author = { kind: "person", person: principal.person, name: principal.name } as const;
	await host.root(
		async (root) =>
			(await root.get(SessionControl, { session: sessionOf(workspace) })).send(
				{ text, author, requestId, whenBusy: "steer" },
				root,
			),
		// Not on the caller's context: one who leaves meanwhile can't tell whether it was heard.
		BACKGROUND_CONTEXT,
	);
}
