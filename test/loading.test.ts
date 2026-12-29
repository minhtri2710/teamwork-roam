// The ownership gate while the session's agents aren't known yet: its registries are served, and hold nothing.
import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, defineFacet, type SessionId } from "@earendil-works/pi-roam/v1";
import { testPlugin } from "@earendil-works/pi-roam/v1/testing";
import { SessionHarness, SessionSettings, ThingHarnessParts } from "@earendil-works/pi-roam/v1/worker/harness";
import { ProjectKind } from "../contract.ts";
import { EMPTY } from "../src/project.ts";

type Gate = { beforeTool(call: object, api: object, context: object): Promise<{ block: string } | undefined> };

it("refuses edit and write, and nothing else, while it can't tell who may write", async () => {
	const loading = defineFacet((host) => {
		host.serve(SessionSettings, { compose: () => undefined });
		host.serve(SessionHarness, { compose: () => undefined });
	});
	const plugin = await testPlugin(
		fileURLToPath(new URL("../", import.meta.url)),
		{ kind: "worker", session: "loading" as SessionId, stubs: [{ name: "test.loading", facet: loading }] },
		context,
	);
	try {
		const parts = plugin.contributions(ThingHarnessParts).flatMap(({ value }) => value);
		const { part } = parts.find(({ kind, part }) => kind === ProjectKind.name && part !== undefined)!;
		const project = { ...EMPTY, status: "running", workers: [{ name: "ann", paths: ["a"] }] };
		const ref = {
			granted: new Set(["read"]),
			name: { value: "Owned" },
			project: { value: project, watch: () => new Promise(() => {}) },
		};
		const { hooks } = part!([{ thing: "owned", depth: 0, ref }] as never, {} as never);
		const gate = hooks!.map(({ handlers }) => handlers as Gate).find(({ beforeTool }) => beforeTool)!;
		const tried = (name: string) =>
			gate.beforeTool({ name, arguments: { path: "a/x.txt" } }, { conversationId: 1 }, context);
		for (const name of ["edit", "write"]) assert.match((await tried(name))?.block ?? "", /not loaded yet: try again/);
		assert.equal(await tried("read"), undefined);
	} finally {
		await plugin.close(context);
	}
});
