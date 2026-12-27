// A project and its state machine, ported from pi-teamwork: pure steps that change the project in place or refuse.
import { arr, bool, int, invalid, nul, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { messages } from "../messages.ts";
import { FINAL_GATE, GATES, Gate, KINDS, SHORTCUTS } from "./gates.ts";

/** Gate rounds a milestone gets, and gets again at each resume. */
export const ROUNDS = 3;
const ITEMS_MAX = 20;
const MILESTONES_MAX = 12;

const Text = str({ min: 1, max: 4_000 });
export const Evidence = str({ min: 1, max: 20_000 });

export const Requirement = obj({ id: str({ pattern: "^R[1-9][0-9]*$" }), text: Text, check: Text });

export const Level = oneOf("easy", "medium", "hard");
export type Level = Static<typeof Level>;

const REQUEST = {
	kind: oneOf(...KINDS),
	objective: str({ max: 8_000 }),
	requirements: arr(Requirement, { max: ITEMS_MAX }),
	ruledOut: arr(oneOf(...SHORTCUTS), { max: SHORTCUTS.length }),
};
/** A request up to the kind's version 2. */
export const RequestV2 = obj(REQUEST);
/** `level`: whose model the reviewers run on. In the request, so that the person approves it. */
export const Request = obj({ ...REQUEST, level: opt(Level) });
export type Request = Static<typeof Request>;

export const MilestoneDraft = obj({ title: str({ min: 1, max: 200 }), goal: Text, requirements: arr(str()) });
export type MilestoneDraft = Static<typeof MilestoneDraft>;
export const Milestones = arr(MilestoneDraft, { min: 1, max: MILESTONES_MAX });

export const Verdict = obj({ gate: Gate, pass: bool(), summary: str({ max: 4_000 }) });
export type Verdict = Static<typeof Verdict>;

/**
 * One without verdicts was cut short, by a stop, another submission or its call's end: it stays so its call can't go on
 * later.
 */
const Round = obj({ run: int(), evidence: Evidence, passed: bool(), verdicts: arr(Verdict) });

const Milestone = obj({
	id: str(),
	title: str(),
	goal: str(),
	requirements: arr(str()),
	done: bool(),
	/** How many rounds it may use in all: a resume raises it. */
	allowed: int(),
	rounds: arr(Round),
});
export type Milestone = Static<typeof Milestone>;

/** A subagent and the paths it alone may edit, relative to the folder it works in. */
export const Worker = obj({
	name: str({ min: 1, max: 200 }),
	paths: arr(str({ min: 1, max: 1_000 }), { min: 1, max: 100 }),
});
export type Worker = Static<typeof Worker>;

const PROJECT = {
	/** One more at each change: an approval names the one the person read. */
	revision: int(),
	status: oneOf("draft", "running", "blocked", "failed", "stopped", "done"),
	request: RequestV2,
	/** What the person said last (what to change, a resume's note). */
	note: union([str(), nul()]),
	/** Why it is blocked, failed or stopped. */
	reason: union([str(), nul()]),
	milestones: arr(Milestone),
	workers: arr(Worker),
	/** The submission its gates check now: the call that made it and its evidence. */
	open: union([obj({ run: int(), evidence: Evidence }), nul()]),
};
export const ProjectV2 = obj(PROJECT);
export const Project = obj({ ...PROJECT, request: Request });
export type Project = Static<typeof Project>;

export const EMPTY: Project = {
	revision: 1,
	status: "draft",
	request: { kind: "general", objective: "", requirements: [], ruledOut: [] },
	note: null,
	reason: null,
	milestones: [],
	workers: [],
	open: null,
};

const refuse = (text: string) => invalid("args", `teamwork: ${text}`);

/** Refuses a person's or agent's step the project's state doesn't allow. */
function only(project: Project, step: string, ...statuses: Project["status"][]): void {
	if (statuses.includes(project.status)) return;
	throw invalid("args", `teamwork: ${step} needs a ${statuses.join(" or ")} project; this one is ${project.status}`, {
		message: messages.message("wrongStatus"),
	});
}

function duplicate(items: readonly string[]): string | undefined {
	return items.find((item, index) => items.indexOf(item) !== index);
}

export function checkRequest({ objective, requirements, ruledOut }: Request): void {
	if (objective.trim() === "") throw refuse("the objective is empty");
	if (requirements.length === 0) throw refuse("a request needs at least one requirement");
	for (const { id, text, check } of requirements)
		if (text.trim() === "" || check.trim() === "") throw refuse(`${id} needs a text and how it is checked`);
	const twice = duplicate(requirements.map(({ id }) => id)) ?? duplicate([...ruledOut]);
	if (twice !== undefined) throw refuse(`${twice} is there twice`);
}

export function revise(project: Project, request: Request): void {
	only(project, "changing the request", "draft");
	checkRequest(request);
	project.request = request;
	project.note = null;
}

export function approve(project: Project, revision: number, note = ""): void {
	only(project, "an approval", "draft");
	sameRevision(project, revision);
	project.status = "running";
	project.note = note === "" ? null : note;
}

export function sendBack(project: Project, revision: number, note: string): void {
	only(project, "sending back", "draft");
	sameRevision(project, revision);
	project.note = note;
}

function sameRevision(project: Project, revision: number): void {
	if (project.revision === revision) return;
	throw invalid("args", "teamwork: the request changed since it was read", { message: messages.message("changed") });
}

export function plan(project: Project, drafts: readonly MilestoneDraft[]): void {
	only(project, "a plan", "running");
	const cut = project.milestones.flatMap(({ rounds }) => rounds);
	if (project.open !== null || cut.some(({ verdicts }) => verdicts.length > 0))
		throw refuse("the plan is fixed once a milestone was submitted");
	const known = project.request.requirements.map(({ id }) => id);
	const covered = drafts.flatMap(({ requirements }) => requirements);
	const unknown = covered.find((id) => !known.includes(id));
	if (unknown !== undefined) throw refuse(`the request has no ${unknown}`);
	const missing = known.filter((id) => !covered.includes(id));
	if (missing.length > 0) throw refuse(`no milestone covers ${missing.join(", ")}`);
	project.milestones = drafts.map((draft, index) => ({
		...draft,
		id: `M${index + 1}`,
		done: false,
		allowed: index === 0 ? ROUNDS + cut.length : ROUNDS,
		rounds: index === 0 ? cut : [],
	}));
}

/** The milestone worked on now: the first not done. */
export const current = (project: Project): Milestone | undefined => project.milestones.find(({ done }) => !done);

const isLast = (project: Project) => project.milestones.filter(({ done }) => !done).length === 1;

/** The gates the current milestone must pass; the last one's end with the Success Auditor. */
export function requiredGates(project: Project): Gate[] {
	const gates = [...GATES[project.request.kind]];
	return isLast(project) ? [...gates, FINAL_GATE] : gates;
}

/** The round submission `run` made, if any. */
export function roundOf(project: Project, run: number) {
	for (const milestone of project.milestones) {
		const round = milestone.rounds.find((one) => one.run === run);
		if (round !== undefined) return { milestone, round };
	}
	return undefined;
}

const gone = () => refuse("this submission no longer counts: it or the project was stopped, or submitted again");

/** Whether submission `run` has its verdicts; refused when it was cut short. */
function closed(project: Project, run: number): boolean {
	const found = roundOf(project, run);
	if (found?.round.verdicts.length === 0) throw gone();
	return found !== undefined;
}

/** Cuts the open submission short, if any: its round costs none of those allowed. */
function cutShort(project: Project): void {
	const milestone = current(project);
	if (project.open !== null && milestone !== undefined) {
		milestone.rounds.push({ ...project.open, passed: false, verdicts: [] });
		milestone.allowed += 1;
	}
	project.open = null;
}

/** Opens a gate round. The same call again (a restart) finds its own; another call replaces it. */
export function openRound(project: Project, run: number, evidence: string): void {
	if (closed(project, run)) return;
	only(project, "a submission", "running");
	if (current(project) === undefined) throw refuse("write the plan before you submit");
	if (project.open?.run !== run) cutShort(project);
	project.open = { run, evidence };
}

/** Cuts submission `run` short when its call ended without verdicts. */
export function dropRound(project: Project, run: number): void {
	if (project.open?.run === run) cutShort(project);
}

/** Closes a round with its verdicts: the only way a milestone gets done. A required gate without a verdict fails. */
export function closeRound(project: Project, run: number, verdicts: readonly Verdict[]): void {
	if (closed(project, run)) return;
	const milestone = current(project);
	if (project.open?.run !== run || milestone === undefined) throw gone();
	const settled: Verdict[] = [];
	for (const gate of requiredGates(project)) {
		// The Success Auditor runs only once the milestone's own gates passed.
		if (gate === FINAL_GATE && settled.some(({ pass }) => !pass)) continue;
		settled.push(verdicts.find((one) => one.gate === gate) ?? { gate, pass: false, summary: "No verdict." });
	}
	const passed = settled.every(({ pass }) => pass);
	milestone.rounds.push({ run, evidence: project.open.evidence, passed, verdicts: settled });
	project.open = null;
	if (passed) {
		milestone.done = true;
		project.workers = [];
		if (current(project) === undefined) project.status = "done";
	} else if (milestone.rounds.length >= milestone.allowed) {
		project.status = "blocked";
		project.reason = `${milestone.id} did not pass its gates in ${milestone.rounds.filter((one) => one.verdicts.length > 0).length} rounds.`;
	}
}

/** Halts the project until a person resumes it. */
export function halt(project: Project, status: "blocked" | "failed", reason: string): void {
	only(project, "this", "running");
	project.status = status;
	project.reason = reason;
	cutShort(project);
}

export function stop(project: Project): void {
	// Again too: what still works of it is ended then.
	only(project, "a stop", "running", "blocked", "stopped");
	project.status = "stopped";
	project.reason = null;
	cutShort(project);
}

/** Goes on where it stopped: done milestones stay, the current one gets `ROUNDS` more. */
export function resume(project: Project, note: string): void {
	only(project, "a resume", "blocked", "failed", "stopped");
	project.status = "running";
	project.reason = null;
	project.note = note === "" ? null : note;
	const milestone = current(project);
	if (milestone !== undefined) milestone.allowed = milestone.rounds.length + ROUNDS;
}

/** Sets who owns which paths, replacing what was set. */
export function own(project: Project, workers: readonly Worker[]): void {
	only(project, "ownership", "running");
	const twice = duplicate(workers.map(({ name }) => name));
	if (twice !== undefined) throw refuse(`${twice} is there twice`);
	const claims = workers.flatMap(({ name, paths }) =>
		paths.map((path) => ({ name, path, parts: relativeParts(path) })),
	);
	for (const a of claims)
		for (const b of claims)
			if (a.name !== b.name && a.parts.every((part, index) => part === b.parts[index]))
				throw refuse(`${b.name}'s ${b.path} is inside ${a.name}'s ${a.path}`);
	project.workers = [...workers];
}

function relativeParts(path: string): string[] {
	const parts = path.split("/").filter((part) => part !== "" && part !== ".");
	if (path.startsWith("/") || parts.length === 0 || parts.includes("..") || /[*?[\]{}\\]/.test(path))
		throw refuse(`${path} is no plain path below the working folder`);
	return parts.map(folded);
}

/** A path's text as paths are compared: spellings a case-insensitive or macOS file system takes for one file are one. */
export const folded = (path: string) =>
	path
		.normalize("NFC")
		.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ")
		.replaceAll("\u2019", "'")
		.toLowerCase();
