// The decisions no agent is known to have heard of yet. One is put here before it is saved and dropped once it was told,
// so a server that stops in between tells it when it starts again. Server code only: it checks no caller.
import {
	type FacetHost,
	int,
	map,
	method,
	obj,
	oneOf,
	PersonId,
	type PiRoamPrincipal,
	type Static,
	str,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { teamworkPlugin } from "../plugin.ts";
import type { Project } from "./project.ts";

const Decision = obj({
	kind: oneOf("approve", "sendBack", "stop", "resume"),
	project: str(),
	workspace: WorkspaceId,
	/** The project's once the decision is saved. */
	revision: int(),
	/** The project's note once it is saved: tells a send-back from the agent's own change of the draft. */
	note: str(),
	text: str(),
	/** Who decided: the agent hears it as theirs. */
	person: PersonId,
	name: str(),
});
export type Decision = Static<typeof Decision>;

const LEAVES = { approve: "running", sendBack: "draft", stop: "stopped", resume: "running" } as const;

/** Whether `project` is as `decision` left it: it was saved, and nothing came after it. */
export const stands = ({ kind, revision, note }: Decision, project: Project) =>
	project.revision === revision && project.status === LEAVES[kind] && (project.note ?? "") === note;

const Stored = teamworkPlugin.document("untold", {
	version: 1,
	schema: obj({ decisions: map(Decision) }),
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({ decisions: {} }),
});

export const Untold = teamworkPlugin.local("untold-store", {
	version: 1,
	params: {},
	members: {
		/** By the request id each is told with. */
		decisions: map(Decision),
		put: method(obj({ id: str(), decision: Decision })),
		drop: method(obj({ id: str() })),
	},
});

export function serveUntold(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Untold, (_params, self) => {
		const stored = self.document(Stored);
		return {
			decisions: self.derive([stored], ([{ decisions }]) => decisions),
			put: async ({ id, decision }, ctx) => {
				await stored.change((draft) => {
					draft.decisions[id] = decision;
				}, ctx);
				return null;
			},
			drop: async ({ id }, ctx) => {
				await stored.change((draft) => {
					delete draft.decisions[id];
				}, ctx);
				return null;
			},
		};
	});
}
