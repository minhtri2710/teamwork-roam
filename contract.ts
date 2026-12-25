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
import { messages } from "./messages.ts";
import { teamworkPlugin } from "./plugin.ts";
import { Evidence, Milestones, Project, Request, Verdict, Worker } from "./src/project.ts";

export { messages } from "./messages.ts";

const Note = str({ max: 4_000 });
export const Workers = arr(Worker, { max: 50 });
export const HALT = { status: oneOf("blocked", "failed"), reason: str({ min: 1, max: 4_000 }) };

export const ProjectView = teamworkPlugin.view("project");

const ProjectKindV1 = teamworkPlugin.thing("project", {
	version: 1,
	make: { atLeast: editor },
	state: { project: Project },
	methods: {
		revise: method(Request),
		plan: method(obj({ milestones: Milestones })),
		own: method(obj({ workers: Workers })),
		halt: method(obj(HALT)),
		openRound: method(obj({ run: int(), evidence: Evidence }), Project),
		closeRound: method(obj({ run: int(), verdicts: arr(Verdict) }), Project),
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
	input: Request,
});

/** Version 2: `dropRound`, for a submission that ended without its verdicts, and an approval's note. */
export const ProjectKind = ProjectKindV1.evolve((e) =>
	e
		.args("approve", obj({ revision: int(), note: opt(Note) }))
		.addMethod("dropRound", obj({ run: int() }), nul())
		.changeTick("work", {
			gives: ["read", "revise", "plan", "own", "halt", "openRound", "closeRound", "dropRound"],
		}),
);

export type ProjectId = IdOf<typeof ProjectKind>;
export const ProjectId = str<ProjectId>();
