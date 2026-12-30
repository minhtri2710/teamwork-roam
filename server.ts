// The project kind on the server: its state in one stored value, and a person's decisions told to the session's agent.
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	callerKeyOf,
	contribute,
	defineFacet,
	forbidden,
	idOf,
	invalid,
	isChordError,
	type KindName,
	type PiRoamPrincipal,
	reportError,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import {
	callerKey,
	Gives,
	ServerRuntime,
	SessionAccess,
	serveRequestTypes,
	thingServer,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ApprovalCard, HaltCard, type ProjectId, ProjectKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { teamworkPlugin } from "./plugin.ts";
import { endedBy } from "./src/gates.ts";
import * as steps from "./src/project.ts";
import { type Decision, serveUntold, stands, Untold } from "./src/untold.ts";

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

export default defineFacet((host, facet) => {
	serveUntold(host);
	serveRequestTypes(facet, [ApprovalCard, HaltCard]);
	contribute(host, teamworkPlugin.id("tell-left"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.onLive(async (live) => {
			await runtime.value.host.root(async (root) => {
				const left = Object.entries((await root.get(Untold, {})).decisions.value);
				await Promise.all(
					left.map(([id, decision]) =>
						tellLeft(id, decision, root).catch((error) => {
							// It stays there for the next start.
							if (live.abortSignal?.aborted !== true)
								reportError("teamwork: telling a decision left by a stopped server", error, live);
						}),
					),
				);
			}, live);
		});
	});
	/** The decisions being saved, by project: the next waits, so that only one that is saved has an entry. */
	const saving = new Map<ProjectId, Promise<unknown>>();
	/** The last stop still being told, by project: whether it was taken back, once that is known. */
	const telling = new Map<ProjectId, Promise<boolean>>();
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
			const untold = self.get(Untold, {});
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
				kind: Decision["kind"],
				step: (project: steps.Project) => void,
				/** From the project's name and the project as decided. People read it too, so it names no id. */
				text: (name: string, project: steps.Project) => string,
				ctx: Ctx<PiRoamPrincipal>,
				heard?: () => Promise<void>,
			) => {
				// Living in the session itself, not coming down to it from above, where every session sees it.
				const lives = (await until(given, () => true, ctx))[thing]?.depth === 0;
				if (!lives || (await until(place, () => true, ctx)) !== SessionWorkspace.name)
					throw invalid("args", "teamwork: the project is in no session", {
						message: messages.message("noSession"),
					});
				const { person, name } = await maySend(workspace, ctx);
				const { host } = runtime.value;
				// Not on the caller's context: one who leaves meanwhile can't tell whether it was saved or heard.
				const asServer = <T>(act: (root: Ctx<PiRoamPrincipal>) => Promise<T>) => host.root(act, BACKGROUND_CONTEXT);
				const id = uuidv7();
				const drop = () => asServer((root) => untold.drop({ id }, root));
				const nameOf = async (root: Ctx<PiRoamPrincipal>) => {
					const { list } = await root.get(ThingsList, { workspace, kind: ProjectKind.name, from: "" });
					return (
						(await until(list, () => true, root)).rows.find((row) => row.thing === thing)?.name ?? "the project"
					);
				};
				const outcome = Promise.withResolvers<boolean>();
				type Saved = { before: steps.Project; decision: Decision };
				/** Or, for a stop of a stopped project, which changes nothing: whether the stop before it is taken back. */
				const save = async (root: Ctx<PiRoamPrincipal>): Promise<Saved | { takenBack: Promise<boolean> }> => {
					const before: steps.Project = JSON.parse(JSON.stringify(state.value.value));
					if (kind === "stop" && before.status === "stopped")
						return { takenBack: telling.get(thing) ?? Promise.resolve(false) };
					const next: steps.Project = JSON.parse(JSON.stringify(before));
					// Before the entry: a decision that is refused must leave none.
					step(next);
					const decision = {
						kind,
						project: thing,
						workspace,
						revision: before.revision + 1,
						note: next.note ?? "",
						text: text(await nameOf(root), next).trim(),
						person,
						name,
					};
					await untold.put({ id, decision }, root);
					let saved = false;
					await state.update((project) => {
						saved = project.revision === before.revision;
						return saved ? { ...next, revision: decision.revision } : project;
					}, root);
					if (saved && kind === "stop") telling.set(thing, outcome.promise);
					// The project changed meanwhile: the entry must name the revision that is saved.
					return saved ? { before, decision } : save(root);
				};
				const inTurn = () => {
					const mine = (saving.get(thing) ?? Promise.resolve())
						.catch(() => {})
						.then(() => asServer(save))
						.catch(async (error) => {
							await drop();
							throw error;
						});
					saving.set(thing, mine);
					return mine.finally(() => {
						if (saving.get(thing) === mine) saving.delete(thing);
					});
				};
				let saved = await inTurn();
				while ("takenBack" in saved) {
					if (!(await saved.takenBack)) {
						await heard?.();
						return null;
					}
					saved = await inTurn();
				}
				const { before, decision } = saved;
				const { revision } = decision;
				const told = () => asServer((root) => tell(id, decision, root));
				let takenBack = false;
				try {
					await told().catch((error) => {
						// A link that dropped can't tell whether it was heard. Sent again, a message that was is dropped as a repeat.
						if (isChordError(error) && error.code === "unavailable") return told();
						throw error;
					});
				} catch (error) {
					// The agent heard nothing: taken back, so the person can decide again. The revision goes on: it names what
					// the agent is told.
					await asServer((root) =>
						state.update((project) => {
							takenBack = project.revision === revision;
							return takenBack ? { ...before, revision: revision + 1 } : project;
						}, root),
					);
					await drop();
					throw error;
				} finally {
					outcome.resolve(takenBack);
					if (telling.get(thing) === outcome.promise) telling.delete(thing);
				}
				await drop();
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
						"approve",
						(project) => steps.approve(project, revision, note.trim()),
						(project, { request: { requirements } }) => {
							const size = requirements.length === 1 ? "1 requirement" : `${requirements.length} requirements`;
							return `Approved: ${project} (${size}). Start. ${note}`;
						},
						ctx,
					),
				sendBack: ({ revision, note }, ctx) => {
					if (note.trim() === "")
						throw invalid("args", "teamwork: a note is needed", { message: messages.message("noteNeeded") });
					const text = (project: string) =>
						`Not approved yet: ${project}. Propose the request again with this changed: ${note}`;
					return decide("sendBack", (project) => steps.sendBack(project, revision, note), text, ctx);
				},
				stop: ({ note }, ctx) =>
					decide(
						"stop",
						steps.stop,
						(project) =>
							`Stopped: ${project}. Its reviewers and the owners of its paths are stopped; stop any other subagent that works on it, and work no further on it. ${note}`,
						ctx,
						// The agent first: a subagent's end is reported to it, and it must know why.
						end,
					),
				resume: ({ note }, ctx) =>
					decide(
						"resume",
						(project) => steps.resume(project, note.trim()),
						(project) => `Resumed: ${project}. Go on. ${note}`,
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
async function maySend(workspace: WorkspaceId, ctx: Ctx<PiRoamPrincipal>) {
	const { principal } = ctx;
	if (principal?.kind !== "person") throw forbidden("teamwork: only a person decides");
	const access = await ctx.get(SessionAccess, { session: sessionOf(workspace), callerKey: callerKey(principal) });
	const answer = await until(access.answer, (now) => now !== undefined, ctx);
	if (answer?.ticks.includes("send") !== true)
		throw forbidden("teamwork: you may not write to this session's agent", {
			message: messages.message("mayNotSend"),
		});
	return principal;
}

/** Tells the session's main agent of a decision, as the person's message; a repeat of `id` is dropped. */
async function tell(
	id: string,
	{ workspace, text, person, name }: Decision,
	root: Ctx<PiRoamPrincipal>,
): Promise<void> {
	const session = await root.get(SessionControl, { session: sessionOf(workspace) });
	await session.send({ text, author: { kind: "person", person, name }, requestId: id, whenBusy: "steer" }, root);
}

/** Tells a decision that a server left untold when it stopped, unless it was never saved or the project moved on. */
async function tellLeft(id: string, decision: Decision, root: Ctx<PiRoamPrincipal>): Promise<void> {
	const { workspace } = decision;
	const rowsOf = async () => {
		const { list } = await root.get(ThingsList, { workspace, kind: ProjectKind.name, from: "" });
		return (await until(list, () => true, root)).rows;
	};
	const rows = await rowsOf().catch((error) => {
		// Its session was removed.
		if (isChordError(error, "forbidden")) return [];
		throw error;
	});
	const row = rows.find(({ thing }) => thing === decision.project);
	if (row !== undefined) {
		const held = await root.get(ProjectKind.contract, { workspace, thing: idOf(ProjectKind, row)! });
		if (stands(decision, withTicks(held, "read")!.project.value)) await tell(id, decision, root);
	}
	await (await root.get(Untold, {})).drop({ id }, root);
}
