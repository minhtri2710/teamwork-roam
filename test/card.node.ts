// The card's session on the case's server: its agent proposes a project, which raises the card as in a real one.
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	Request,
	type SessionId,
	SessionRequests,
	sessionOf,
	sleep,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { callAnswer, caseServer, ids, owner, testModelProvider, within } from "@earendil-works/pi-roam/v1/testing";
import { ApprovalCard, ProjectKind } from "../contract.ts";

/** A project with `objective` proposed in a new session of `team`: its card, and where Pi put it. */
export async function proposed(team: WorkspaceId, objective: string) {
	const server = caseServer();
	const by = await owner(server, context);
	const requirements = [{ id: "R1", text: "Greets", check: "run it" }];
	const args = { name: "Greeter", request: { kind: "general", objective, requirements, ruledOut: [] } };
	const code = `return await tools.beowulf__teamwork__project__propose(${JSON.stringify(args)});`;
	const script = [callAnswer("codemode", { code }), "Done."];
	const provider = await testModelProvider(server, { workspace: team, by, script }, context);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;
	const { workspace, thing } = await server.host.root(async (ctx) => {
		const person = { kind: "person", person: by.person } as const;
		const place = { workspace: team, name: "Session", input: { model }, by: person };
		const { workspace } = await makeWorkspace(await ctx.get(Things, {}), SessionWorkspace, place, ctx);
		const author = { kind: "plugin", plugin: ids.plugin("beowulf.teamwork"), name: "Test" } as const;
		const control = await ctx.get(SessionControl, { session: sessionOf(workspace) });
		await control.send({ text: "Go.", author, requestId: "go", whenBusy: "steer" }, ctx);
		const { list } = await ctx.get(ThingsList, { workspace, kind: ProjectKind.name, from: "" });
		const [row] = (await until(list, ({ rows }) => rows.length > 0, within("the project", ctx))).rows;
		return { workspace, thing: idOf(ProjectKind, row!)! };
	}, context);
	const session = sessionOf(workspace)!;
	const request = await server.host.root(
		async (ctx) => {
			const requests = await ctx.get(SessionRequests, { session });
			const limit = within("the card", ctx);
			for (;;) {
				const { rows } = await requests.page({ closed: false, limit: 10 }, ctx);
				const card = rows.find(({ type }) => type === ApprovalCard.name);
				if (card !== undefined) return card.request;
				await sleep(20, limit);
			}
		},
		context,
		{ principal: { kind: "worker", session } },
	);
	// Pi draws the card only at its entry in the conversation, which comes a moment after the raise.
	const at = await (await server.client(by, context)).root(async (ctx) => {
		const held = withTicks(await ctx.get(Request, { request }), "view")!;
		const limit = within("the card's entry", ctx);
		for (;;) {
			const { conversation } = await held.read({}, ctx);
			if (conversation?.entry !== undefined)
				return { session, conversation: conversation.key, entry: conversation.entry };
			await sleep(20, limit);
		}
	}, context);
	return { thing, request, at };
}

/** Makes `session` Private: who is only in the workspace around it loses it. */
export async function makePrivate(session: SessionId): Promise<void> {
	const server = caseServer();
	const person = await server.client(await owner(server, context), context);
	await person.root(async (ctx) => {
		const place = await ctx.get(Workspace, { workspace: session as unknown as WorkspaceId });
		await withTicks(place, "share")!.setPrivate({ private: true }, ctx);
	}, context);
}
