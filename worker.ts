// The project kind on a session's worker: the agent's tools, the prompt section that guides the main agent while a
// project runs, and the ownership gate. `submit` starts the reviewers itself and records what they reply, so the main
// agent neither words their task nor reports their verdict.
import {
	agentTool,
	arr,
	BACKGROUND_CONTEXT,
	bool,
	type Ctx,
	contribute,
	defineFacet,
	described,
	int,
	type JsonObject,
	obj,
	opt,
	type PiRoamPrincipal,
	reportError,
	str,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import {
	type ConversationKey,
	conversationId,
	conversationKey,
	type ModelChoice,
} from "@earendil-works/pi-roam/v1/harness";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import {
	chord,
	GenerationTask,
	hook,
	LiveDoc,
	type ToolExecutionApi,
	ToolTask,
} from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	getThingWith,
	makeAsAgents,
	SessionHarness,
	type SessionObjects,
	SessionSettings,
	thingHarness,
	thingTools,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { HALT, ProjectId, ProjectKind, Workers } from "./contract.ts";
import { teamworkPlugin } from "./plugin.ts";
import { ApprovalCards } from "./src/cards.ts";
import {
	blockedBy,
	endedBy,
	FINAL_GATE,
	type Gate,
	gateTask,
	isReviewer,
	judge,
	LANE,
	LANE_RUN,
	replySchema,
	reviewer,
} from "./src/gates.ts";
import { levelModel, unused } from "./src/levels.ts";
import { type Claim, refusal } from "./src/ownership.ts";
import {
	current,
	Evidence,
	Milestones,
	Project,
	Request,
	requiredGates,
	roundOf,
	Verdict,
	type Verdict as VerdictOf,
} from "./src/project.ts";

const tool = (verb: string) => agentTool(ProjectKind.name, verb);
const SPAWN = agentTool(SubagentToolsKind.name, "spawn");
const SEND = agentTool(SubagentToolsKind.name, "send");
const STOP = agentTool(SubagentToolsKind.name, "stop");
const OPEN = agentTool(Workspace.name, "open");
const ASK = agentTool(Workspace.name, "ask");

/** What a reviewer gets: reading and commands, also in the lane. No edit or write, none of the project's tools. */
const REVIEW_TOOLS = ["read", "bash", "codemode", LANE];
/** Reviewers a gate gets in one submission when each is ended before it answers, by restarts or from outside. */
const ATTEMPTS = 5;

export default defineFacet((host, self) => {
	let cards: ApprovalCards;
	thingTools(self, ProjectKind, {
		description:
			"Teamwork projects: larger work a person approves first, run in milestones that independent reviewers must pass.",
		instructions: INSTRUCTIONS,
		tools: ({ here }) => [propose(here, () => cards), read(), plan(), own(), submit(), halt()],
	});
	contribute(host, teamworkPlugin.id("running"), (self) => {
		const settings = self.registry(SessionSettings);
		const harness = self.registry(SessionHarness);
		const approvals = new ApprovalCards(self);
		cards = approvals;
		thingHarness(self, ProjectKind, (things) => {
			approvals.follow(
				things.flatMap(({ thing, depth, ref }) => {
					const project = withTicks(ref, "read")?.project;
					return project === undefined ? [] : [{ thing, depth, project }];
				}),
			);
			const projects = () =>
				things.flatMap(({ thing, depth, ref }) => {
					// One from above is no project of this session: every session below would run it.
					if (depth !== 0) return [];
					const project = withTicks(ref, "read")?.project.value;
					return project === undefined ? [] : [{ thing, name: ref.name.value, project }];
				});
			const nameOf = (key: ConversationKey) => {
				const known = settings.value;
				return known?.known === true ? known.conversations.get(key)?.name : undefined;
			};
			const ended = (name: string | undefined) =>
				endedBy(
					projects().map(({ project }) => project),
					name,
				) !== undefined;
			return {
				prompt: [
					{
						key: "teamwork",
						render: ({ conversationId }) => {
							const known = settings.value;
							if (known?.known !== true || known.main !== conversationKey(conversationId)) return undefined;
							const active = projects().filter(({ project }) => ["running", "blocked"].includes(project.status));
							if (active.length === 0) return undefined;
							return [GUIDE, ...active.map(({ thing, name, project }) => standing(thing, name, project))].join(
								"\n\n",
							);
						},
					},
				],
				hooks: [
					hook(GenerationTask, { onRunEnd: () => approvals.askAgain() }),
					hook(ToolTask, {
						beforeTool: async (call, api, context) => {
							const caller = nameOf(conversationKey(api.conversationId));
							if (ended(caller)) return { block: "teamwork: a person stopped this work: do nothing more" };
							const to =
								call.name === SPAWN ? call.arguments.name : call.name === SEND ? call.arguments.to : null;
							if (typeof to === "string" && ended(to))
								return {
									block:
										`teamwork: ${to} belongs to a project or submission that a person stopped: it works on once they ` +
										"resume the project. For other work, start a subagent of another name.",
								};
							if (call.name.startsWith(`${LANE}__`) && call.name !== LANE_RUN) {
								const known = settings.value;
								const main = known?.known === true && known.main === conversationKey(api.conversationId);
								// One whose name isn't known yet may be a reviewer.
								if (!main && (caller === undefined || isReviewer(caller)))
									return { block: "teamwork: a reviewer gets this only to run commands in the lane" };
							}
							if (call.name !== "edit" && call.name !== "write") return undefined;
							const all = projects().flatMap(({ project: { status, workers } }) =>
								workers.map((worker) => ({ ...worker, status, running: status === "running" })),
							);
							const { path } = call.arguments;
							if (all.length === 0 || typeof path !== "string") return undefined;
							const known = settings.value;
							if (known?.known !== true)
								return { block: "teamwork: who may write here is not loaded yet: try again" };
							const key = conversationKey(api.conversationId);
							const open = harness.value;
							const location = await open?.location(key, context);
							const env = location === undefined ? undefined : await open?.env(location, context);
							// Nowhere to write: the tool says so itself.
							if (env === undefined) return undefined;
							const named = new Map<string, ConversationKey>();
							for (const [one, { name, archived }] of known.conversations)
								if (name !== undefined && !(archived && named.has(name))) named.set(name, one);
							const claims: Claim[] = [];
							for (const { status, running, ...worker } of all) {
								// It goes on for another project only.
								if (status === "stopped" && worker.name === caller) continue;
								const at = named.get(worker.name);
								// Owners that still work after a halt are held to their paths, and others kept out.
								if (!running) {
									const live = at && (await api.snapshot(LiveDoc, conversationId(at), context));
									if (live?.run === undefined) continue;
								}
								// Its paths start where it works; before it is spawned, where the main agent does.
								const from = await open?.location(at ?? known.main, context);
								if (from !== undefined && from.machine !== location!.machine) continue;
								const own = from && (await open?.env(from, context));
								claims.push({ ...worker, running, ...(own && { env: own }) });
							}
							const block = await refusal(claims, caller, path, env, context);
							return block === undefined ? undefined : { block };
						},
						// A submission that was stopped or cut off for good: nothing reviews it now.
						afterTool: async (call, result, api, context) => {
							const { project } = call.arguments;
							if (call.name !== tool("submit") || !result.isError || typeof project !== "string")
								return undefined;
							const run = Number(api.taskId);
							if (projects().find(({ thing }) => thing === project)?.project.open?.run === run)
								await chord(
									async (ctx) => (await working(project as ProjectId, ctx)).dropRound({ run }, ctx),
									context,
								);
							return undefined;
						},
					}),
					hook(GenerationTask, {
						// A stop ends those that work then; one that comes later, or goes on after a restart, ends here.
						beforeRequest: async (_request, api, context) => {
							if (!ended(nameOf(conversationKey(api.conversationId)))) return undefined;
							const agent = await harness.value?.durable.conversation(api.conversationId, context);
							if (agent === undefined) return undefined;
							const over = new Promise<void>((resolve) => {
								if (context.abortSignal?.aborted) resolve();
								context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
								// Not awaited: the abort waits for this request.
								agent.abort(BACKGROUND_CONTEXT).then(
									() => resolve(),
									(error) => {
										reportError("teamwork: ending a stopped project's subagent", error, BACKGROUND_CONTEXT);
										resolve();
									},
								);
							});
							await over;
							return undefined;
						},
					}),
				],
			};
		});
	});
});

const INSTRUCTIONS = [
	"For work that takes several steps and must be right. For a one-off job, use subagents without a project.",
	"First agree on the goal with the person: ask what is unclear and what they rule out. Then propose: an objective, and " +
		"requirements R1, R2, ... each with how it is checked (a command, a measurement, a rubric). ruledOut names shortcuts " +
		"they don't want: libraries, open-source-core (copying core logic), external-tools (handing them core work), " +
		"read-tests (reading tests to guess the answer). level (easy, medium, hard) only when they want the reviewers on the " +
		"model they set for such work; left out, or when it has none, reviewers run on yours.",
	`Show it with ${OPEN}({ thing: project }) and tell the person to approve it or send it back there. Then end your turn: ` +
		"their decision comes as a message, and no agent can approve. Sent back: call propose again with `project`.",
	"kind: general (software, research; gates critic, challenger, auditor), review (a review of a document; critic, " +
		"auditor), math (a proof; verifier, critic, auditor). After the last milestone's gates the Success Auditor checks " +
		"every requirement.",
].join("\n");

const GUIDE = [
	"You run the teamwork projects below for the person who approved them.",
	`1. Without a plan, write one with ${tool("plan")}: milestones in order, each with a goal that can be checked and the ` +
		"requirement ids it covers, together covering all. A small change is one milestone.",
	`2. Work on the current milestone only. Give separate parts to subagents (${SPAWN}); before two edit at once, give ` +
		`each its own paths with ${tool("own")}. Check what they report yourself.`,
	`3. When its goal is met, call ${tool("submit")} with evidence: what changed, where, and each command you ran with its ` +
		"real result. Independent reviewers check it; the call takes as long as they do, so set no timeout on its script. " +
		"Only this passes a milestone. After an objection, fix what it says and submit again.",
	`4. A decision only the person can make: ${ASK}. When you can't go on without them, or the goal can't be reached, ` +
		`call ${tool("halt")}. A blocked project waits for the person to resume it: do no work on it.`,
	"Never weaken, skip or fake a check to get past a gate.",
].join("\n");

/** Where a project stands, for the prompt. */
function standing(thing: string, name: string, project: Project): string {
	const milestone = current(project);
	const last = milestone?.rounds.findLast(({ verdicts }) => verdicts.length > 0);
	const state = {
		project: thing,
		name,
		status: project.status,
		...(project.reason === null ? {} : { reason: project.reason }),
		...(project.note === null ? {} : { personSaid: project.note }),
		request: project.request,
		milestones: project.milestones.map(({ id, title, done }) => ({ id, title, done })),
		...(milestone === undefined
			? {}
			: {
					current: {
						id: milestone.id,
						goal: milestone.goal,
						requirements: milestone.requirements,
						roundsLeft: milestone.allowed - milestone.rounds.length,
						...(last === undefined ? {} : { objections: last.verdicts.filter(({ pass }) => !pass) }),
					},
				}),
		...(project.workers.length === 0 ? {} : { owners: project.workers }),
	};
	return JSON.stringify(state).replaceAll("<", "\\u003c");
}

const Id = described(ProjectId, `From propose's answer or ${agentTool(Workspace.name, "things")}`);

/** Project `project` as the agents may work on it, for one call. */
const working = (project: ProjectId, ctx: Ctx<PiRoamPrincipal>) => getThingWith(ProjectKind, project, "work", ctx);

function propose(here: SessionObjects["here"], cards: () => ApprovalCards) {
	return defineTool({
		name: "propose",
		description:
			"Writes a project's request for the person to approve; with `project`, replaces that draft's. Read this " +
			`namespace's instructions first. Answers \`{ project }\`; next call ${OPEN}({ thing: project }) and end your turn.`,
		scope: "main",
		parameters: obj({ project: opt(Id), name: str({ min: 1, max: 200 }), request: Request }),
		structuredOutputSchema: obj({ project: ProjectId }),
		execute: async ({ project, name, request }, api, context) => {
			const proposed = await chord(async (ctx) => {
				if (project === undefined) return makeAsAgents(here, undefined, ProjectKind, { name, input: request }, ctx);
				await (await working(project, ctx)).revise(request, ctx);
				return project;
			}, context);
			await cards().raise(proposed, api, context);
			return answered({ project: proposed });
		},
	});
}

function read() {
	return defineTool({
		name: "read",
		description: "Reads a project: its request, status, milestones with every round's verdicts, and owners.",
		parameters: obj({ project: Id }),
		structuredOutputSchema: Project,
		replay: "safe",
		execute: async ({ project }, _api, context) =>
			answered(await chord(async (ctx) => (await working(project, ctx)).project.value, context)),
	});
}

const Done = obj({ ok: bool() });

function plan() {
	return defineTool({
		name: "plan",
		description:
			"Writes an approved project's milestones (1 to 12, M1, M2, ... in order), together covering every requirement. " +
			"Can be replaced until the first submit.",
		scope: "main",
		parameters: obj({ project: Id, milestones: Milestones }),
		structuredOutputSchema: Done,
		execute: async ({ project, milestones }, _api, context) => {
			await chord(async (ctx) => (await working(project, ctx)).plan({ milestones }, ctx), context);
			return answered({ ok: true });
		},
	});
}

function own() {
	return defineTool({
		name: "own",
		description:
			"Says which subagent (by name) alone may edit which files and folders, relative to its folder, replacing what was " +
			"set; [] ends it. Then edit and write refuse a named one outside its paths and everyone else inside them. Shell " +
			"commands are not checked. Call it before you spawn them; a passed milestone ends it.",
		scope: "main",
		parameters: obj({ project: Id, workers: Workers }),
		structuredOutputSchema: Done,
		execute: async ({ project, workers }, _api, context) => {
			await chord(async (ctx) => (await working(project, ctx)).own({ workers }, ctx), context);
			return answered({ ok: true });
		},
	});
}

function halt() {
	return defineTool({
		name: "halt",
		description:
			"Halts a running project until the person resumes it: blocked when it needs something from them (say what), failed " +
			"when its goal can't be reached.",
		scope: "main",
		parameters: obj({ project: Id, ...HALT }),
		structuredOutputSchema: Done,
		execute: async ({ project, status, reason }, _api, context) => {
			await chord(async (ctx) => (await working(project, ctx)).halt({ status, reason }, ctx), context);
			return answered({ ok: true });
		},
	});
}

function submit() {
	return defineTool({
		name: "submit",
		description:
			"Submits the current milestone: independent reviewers check it with your evidence, and it passes only when all do. " +
			"Waits for them (minutes). Answers the round's verdicts and the project's status.",
		scope: "main",
		// Safe: the round is this call's own (its task's id), and a rerun finds the reviewers it started.
		replay: "safe",
		parameters: obj({ project: Id, evidence: Evidence }),
		structuredOutputSchema: obj({
			milestone: str(),
			passed: bool(),
			verdicts: arr(Verdict),
			status: str(),
			roundsLeft: int(),
			note: opt(str()),
		}),
		execute: async ({ project: id, evidence }, api, context) => {
			const run = Number(api.taskId);
			let project = await chord(async (ctx) => (await working(id, ctx)).openRound({ run, evidence }, ctx), context);
			const { level } = project.request;
			// The same after a restart, whose rerun finds its reviewers by what they were started with.
			const model =
				level && (await api.memo(teamworkPlugin.id("reviewers"), await levelModel(level, api, context), context));
			if (roundOf(project, run) === undefined) {
				const verdicts = await review(project, model ?? undefined, run, api, context);
				project = await chord(async (ctx) => (await working(id, ctx)).closeRound({ run, verdicts }, ctx), context);
			}
			const { milestone, round } = roundOf(project, run)!;
			return answered({
				milestone: milestone.id,
				passed: round.passed,
				verdicts: round.verdicts,
				status: project.status,
				roundsLeft: milestone.allowed - milestone.rounds.length,
				...(level && model === null ? { note: unused(level, "the reviewers ran on your model") } : {}),
			});
		},
	});
}

type Context = Parameters<ToolExecutionApi["agent"]>[0];

/**
 * Runs the current milestone's gates at once, then the Success Auditor when they passed and it is due. Where one could not
 * judge, as a command was refused, and none objects, the submission ends without a verdict, at no cost in rounds. An
 * objection counts as ever: the round fails by it, and says which gate was blocked.
 */
async function review(
	project: Project,
	model: ModelChoice | undefined,
	run: number,
	api: ToolExecutionApi,
	context: Context,
): Promise<VerdictOf[]> {
	const gates = requiredGates(project);
	const check = async (some: readonly Gate[]) => {
		const all = await Promise.all(some.map((gate) => reviewed(project, gate, model, run, api, context)));
		const blocked = all.filter((one) => "blocked" in one);
		const verdicts = all.filter((one): one is VerdictOf => !("blocked" in one));
		if (blocked.length === 0) return verdicts;
		if (verdicts.some(({ pass }) => !pass)) {
			const unjudged = blocked.map(({ gate, blocked }) => ({
				gate,
				pass: false,
				summary: `Blocked, so this says nothing about the work: ${blocked}`.slice(0, 4_000),
			}));
			return [...verdicts, ...unjudged];
		}
		throw new Error(
			`teamwork: ${blocked.map(({ gate, blocked }) => `the ${gate} was blocked: ${blocked}`).join(" ")} So this submission ended ` +
				"without a verdict: it did not pass, no test of the work failed by that, and it costs no round. Once that " +
				"command can run, submit again; if only the person can allow it, tell them.",
		);
	};
	const verdicts = await check(gates.filter((gate) => gate !== FINAL_GATE));
	if (gates.includes(FINAL_GATE) && verdicts.every(({ pass }) => pass)) verdicts.push(...(await check([FINAL_GATE])));
	return verdicts;
}

/**
 * One gate: a fresh subagent's reply. One a restart cut off, or an update that words its task anew, is stopped and
 * started again under another name, `ATTEMPTS` in all: then the submission ends without a verdict, at no cost in rounds.
 */
async function reviewed(
	project: Project,
	gate: Gate,
	model: ModelChoice | undefined,
	run: number,
	api: ToolExecutionApi,
	context: Context,
): Promise<VerdictOf | { readonly gate: Gate; readonly blocked: string }> {
	const milestone = current(project)!;
	for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
		const name = reviewer(milestone.id, gate, run, attempt);
		const args = {
			name,
			task: gateTask(project, milestone, gate),
			tools: REVIEW_TOOLS,
			...(model && { model }),
			once: true,
			schema: replySchema(gate) as JsonObject,
		};
		const done = await api.executeTool(SPAWN, args, context, { key: `${gate}-${attempt}` }).catch((error) => {
			// Durable tells it by its words alone.
			if (String(error).includes("already made with another tool or other arguments")) return undefined;
			throw error;
		});
		const answer = done?.structuredOutput as { result?: unknown; error?: unknown } | undefined;
		// Pi ends a subagent it doesn't know yet as a session opens, also one started then; told by its words alone.
		const orphaned = answer?.error === "It ended without an answer (aborted).";
		if (done !== undefined && !orphaned && !done.diagnostics.some(({ code }) => code === "interrupted")) {
			const error = done.isError ? done.diagnostics.map(({ message }) => message).join(" ") : undefined;
			const blocked = blockedBy(answer);
			if (blocked !== undefined) return { gate, blocked };
			return judge(project, gate, answer ?? (error === undefined ? undefined : { error }));
		}
		await api.executeTool(STOP, { name, archive: true }, context, { key: `${gate}-${attempt}-stop` });
	}
	throw new Error(
		`teamwork: the ${gate} was ended ${ATTEMPTS} times before it could answer, so this submission ended without a verdict. ` +
			"That says nothing about the work and costs no round: submit again. If it happens again, tell the person.",
	);
}
