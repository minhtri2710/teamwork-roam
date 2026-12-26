// A project stored before levels, and one with a level as an agent or page from before them sees it.
import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, defineFacet, withTicks } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { kindServer } from "@earendil-works/pi-roam/v1/testing";
import { ProjectKind, ProjectKindV2 } from "../contract.ts";
import { teamworkPlugin } from "../plugin.ts";
import server from "../server.ts";
import { EMPTY, ProjectV2 } from "../src/project.ts";

const REQUEST = {
	kind: "general" as const,
	objective: "A greeter",
	requirements: [{ id: "R1", text: "Greets", check: "run it" }],
	ruledOut: [],
};

it("loads a project stored before levels, and still serves those who hold it from then", async () => {
	const State = teamworkPlugin.thingValue(ProjectKindV2, "state", { version: 1, schema: ProjectV2, empty: EMPTY });
	const before = defineFacet((host) => {
		thingServer(host, ProjectKindV2, {
			accepts: { 1: { methods: { approve: { args: (old) => old } } } },
			values: [State],
			making: async ({ thing, input }, ctx) => {
				await State.start(thing, { ...EMPTY, request: input }, ctx);
			},
			implement: ({ thing, self }) => ({ project: () => State.at(self, thing).value }) as never,
		});
	});
	const root = fileURLToPath(new URL("../", import.meta.url));
	const k = await kindServer({ name: teamworkPlugin.name, root, server: before }, ProjectKind, context);
	try {
		const thing = await k.thingIn(k.pi, "Old", REQUEST);
		await k.world.reload(teamworkPlugin.name, context, server);
		await k.host.root(async (ctx) => {
			const at = { workspace: k.pi, thing };
			const now = await ctx.get(ProjectKind.contract, at);
			assert.deepEqual(withTicks(now, "read")!.project.value, { ...EMPTY, request: REQUEST });
			await withTicks(now, "work")!.revise({ ...REQUEST, level: "hard" }, ctx);
			const old = await ctx.get(ProjectKindV2.contract, at);
			assert.deepEqual(withTicks(old, "read")!.project.value, { ...EMPTY, revision: 2, request: REQUEST });
			await withTicks(old, "work")!.revise(REQUEST, ctx);
			assert.equal(withTicks(now, "read")!.project.value.revision, 3);
		}, context);
		assert.deepEqual(k.world.errors, []);
	} finally {
		await k.close();
	}
});
