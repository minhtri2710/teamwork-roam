// The project kind: a request a person approves, then milestones whose gates the agents' tools enforce.
import {
	arr,
	editor,
	type IdOf,
	int,
	method,
	nul,
	obj,
	oneOf,
	opt,
	participant,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { cardMessages, messages } from "./messages.ts";
import { teamworkPlugin } from "./plugin.ts";
import { Evidence, Milestones, Project, ProjectV2, Request, RequestV2, Verdict, Worker } from "./src/project.ts";

export { messages } from "./messages.ts";
export { Level } from "./src/project.ts";

const Note = str({ max: 4_000 });
export const Workers = arr(Worker, { max: 50 });
export const HALT = { status: oneOf("blocked", "failed"), reason: str({ min: 1, max: 4_000 }) };

export const ProjectView = teamworkPlugin.view("project");

const ProjectKindV1 = teamworkPlugin.thing("project", {
	version: 1,
	make: { atLeast: editor },
	state: { project: ProjectV2 },
	methods: {
		revise: method(RequestV2),
		plan: method(obj({ milestones: Milestones })),
		own: method(obj({ workers: Workers })),
		halt: method(obj(HALT)),
		openRound: method(obj({ run: int(), evidence: Evidence }), ProjectV2),
		closeRound: method(obj({ run: int(), verdicts: arr(Verdict) }), ProjectV2),
		approve: method(obj({ revision: int() })),
		sendBack: method(obj({ revision: int(), note: Note })),
		stop: method(obj({ note: Note })),
		resume: method(obj({ note: Note })),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["project"], atLeast: viewer },
		work: {
			label: messages.message("tickWork"),
			for: "agents",
			gives: ["read", "revise", "plan", "own", "halt", "openRound", "closeRound"],
			atLeast: participant,
		},
		decide: {
			label: messages.message("tickDecide"),
			for: "people",
			gives: ["read", "approve", "sendBack", "stop", "resume"],
			atLeast: participant,
		},
	},
	input: RequestV2,
});

/** Version 2: `dropRound`, for a submission that ended without its verdicts, and an approval's note. */
export const ProjectKindV2 = ProjectKindV1.evolve((e) =>
	e
		.args("approve", obj({ revision: int(), note: opt(Note) }))
		.addMethod("dropRound", obj({ run: int() }), nul())
		.changeTick("work", {
			gives: ["read", "revise", "plan", "own", "halt", "openRound", "closeRound", "dropRound"],
		}),
);

/** Version 3: a request's `level`. */
export const ProjectKind = ProjectKindV2.evolve(
	(e) =>
		e.state("project", Project).args("revise", Request).result("openRound", Project).result("closeRound", Project),
	{ input: Request },
);

export type ProjectId = IdOf<typeof ProjectKind>;
export const ProjectId = str<ProjectId>();

/** The card of a project that waits for approval. Nothing on it decides: it leads to the project. */
export const ApprovalCard = teamworkPlugin.request("approval", {
	version: 1,
	input: obj({ project: ProjectId, revision: int(), goal: str() }),
	answer: obj({}),
	raisedBy: "agents",
	workerRaise: true,
	// The project tells the agent what the person decided; a card that closes is none of its business.
	notice: false,
	answeredBy: { atLeast: participant },
	lasts: 30 * 86_400_000,
	title: cardMessages.message("title"),
	describe: ({ goal }) => goal,
});

/** The card of a project that is blocked or failed. It leads there too, and doesn't say which project or why. */
export const HaltCard = teamworkPlugin.request("halt", {
	version: 1,
	input: obj({ project: ProjectId, status: HALT.status }),
	answer: obj({}),
	raisedBy: "agents",
	workerRaise: true,
	notice: false,
	answeredBy: { atLeast: participant },
	lasts: 30 * 86_400_000,
	title: cardMessages.message("haltTitle"),
	describe: ({ status }) => cardMessages.in(undefined)("halted", status),
});
