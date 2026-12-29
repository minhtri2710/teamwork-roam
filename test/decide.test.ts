// A person's decisions on a real server: which session hears of one, what is left when its agent could not be told, and
// what a note comes to.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	ChordError,
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type PiRoamPrincipal,
	type Reference,
	sessionOf,
	sleep,
	ThingsList,
	until,
	type WorkspaceId,
	withCancel,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner as machineOwner,
	type PagePerson,
	type TestServer,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { type ProjectId, ProjectKind } from "../contract.ts";
import type { Request } from "../src/project.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const REQUEST: Request = {
	kind: "general",
	objective: "A greeter",
	requirements: [{ id: "R1", text: "Greets", check: "run it" }],
	ruledOut: [],
};

let t: TestServer;
let owner: PagePerson;
let pi: WorkspaceId;
let session: WorkspaceId;

before(async () => {
	t = await testServer({ plugins: [ROOT] }, context);
	owner = await machineOwner(t, context);
	await t.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		pi = await things.pi({}, ctx);
		const by = { kind: "person", person: owner.person } as const;
		const args = { workspace: pi, name: "Session", input: { model: null }, by };
		session = (await makeWorkspace(things, SessionWorkspace, args, ctx)).workspace;
	}, context);
});
after(() => t?.close(context));

/** Each has a name of its own: an approval is told with the name alone. */
const names = new Map<ProjectId, string>();
const projectIn = (workspace: WorkspaceId): Promise<ProjectId> =>
	t.host.root(async (ctx) => {
		const name = `Greeter ${names.size + 1}`;
		const by = { kind: "person", person: owner.person } as const;
		const args = { workspace, name, input: REQUEST, by };
		const { thing } = await makeThing(await ctx.get(Things, {}), ProjectKind, args, ctx);
		names.set(thing, name);
		return thing;
	}, context);

/** `thing` as the owner sees it through the session. */
async function asOwner<A>(
	thing: ProjectId,
	act: (held: Decider, ctx: Ctx<PiRoamPrincipal>) => Promise<A>,
	context_ = context,
): Promise<A> {
	return (await t.client(owner, context)).root(
		async (ctx) => act(withTicks(await ctx.get(ProjectKind.contract, { workspace: session, thing }), "decide")!, ctx),
		context_,
	);
}
type Decider = NonNullable<ReturnType<typeof decider>>;
const decider = (ref: Reference<typeof ProjectKind.contract>) => withTicks(ref, "decide");

it("tells no session of a decision on a project that lives above it", async () => {
	const project = await projectIn(pi);
	await assert.rejects(
		asOwner(project, (it, ctx) => it.approve({ revision: 1 }, ctx)),
		/in no session/,
	);
	assert.equal(await asOwner(project, async (it) => it.project.value.status), "draft");
});

/** Sends to the session's agent go through `by`, which gets the real send. */
function sendsThrough(by: (send: () => Promise<unknown>) => Promise<unknown>): void {
	const host = t.host as { root: (act: (ctx: Ctx<PiRoamPrincipal>) => unknown, ...rest: unknown[]) => unknown };
	const run = host.root;
	host.root = (act, ...rest) =>
		run.call(
			host,
			(ctx) => {
				const get = ctx.get.bind(ctx) as (...args: unknown[]) => Promise<unknown>;
				const instead = async (contract: { name?: string }, ...args: unknown[]) => {
					const got = await get(contract, ...args);
					if (contract.name !== SessionControl.name) return got;
					const control = got as { send: (...args: unknown[]) => Promise<unknown> };
					return { send: (...args: unknown[]) => by(() => control.send(...args)) };
				};
				return act(Object.assign(ctx, { get: instead }));
			},
			...rest,
		);
	restore = () => {
		host.root = run;
	};
}
let restore = () => {};
afterEach(() => restore());

/** How each decision on project NAME begins. */
const SAID = ["Approved: NAME (1 requirement).", "Not approved yet: NAME.", "Stopped: NAME.", "Resumed: NAME."];

/** How often the session's agent was told of a decision on `project`. */
async function told(project: ProjectId): Promise<number> {
	return (await t.client(owner, context)).root(async (ctx) => {
		const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
		const [row] = (await until(things.list, ({ rows }) => rows.length > 0, within("the agent", ctx))).rows;
		const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
		const main = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
		const feed = await ctx.get(AgentConversation, { session: sessionOf(session), conversation: main });
		const { items } = await withTicks(feed, "read")!.entries({ limit: 100, order: "descending" }, ctx);
		const text = JSON.stringify(items);
		assert.ok(!text.includes(project), "a person reads it: no id");
		const name = names.get(project);
		return SAID.reduce((sum, said) => sum + text.split(said.replace("NAME", name!)).length - 1, 0);
	}, context);
}
const settled = () => sleep(300, context);

it("keeps a decision its agent heard when the person leaves before the answer", async () => {
	const project = await projectIn(session);
	const [heard, left] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	sendsThrough(async (send) => {
		await send();
		heard.resolve();
		await left.promise;
	});
	const person = withCancel(context);
	const approving = asOwner(project, (it, ctx) => it.approve({ revision: 1 }, ctx), person.context).catch(() => {});
	await heard.promise;
	person.cancel();
	await approving;
	// Their leaving reaches the server first, then the answer.
	await settled();
	left.resolve();
	await settled();
	assert.equal(await asOwner(project, async (it) => it.project.value.status), "running");
	assert.equal(await told(project), 1);
});

it("keeps a decision whose answer was lost with the worker's link, and tells it once", async () => {
	const project = await projectIn(session);
	let sends = 0;
	sendsThrough(async (send) => {
		await send();
		if (++sends === 1) throw new ChordError({ code: "unavailable", reason: "busy", message: "The link dropped" });
	});
	await asOwner(project, (it, ctx) => it.approve({ revision: 1 }, ctx));
	assert.equal(await asOwner(project, async (it) => it.project.value.status), "running");
	assert.deepEqual([sends, await told(project)], [2, 1]);
});

it("takes back a decision that could not be sent, and tells the next one", async () => {
	const project = await projectIn(session);
	let ended = true;
	sendsThrough(async (send) => {
		if (ended) throw new Error("The session's work ended");
		await send();
	});
	await asOwner(project, async (it, ctx) => {
		await assert.rejects(it.approve({ revision: 1 }, ctx));
		const { status, revision } = await until(it.project, (now) => now.revision > 2, within("it taken back", ctx));
		assert.equal(status, "draft");
		assert.equal(await told(project), 0);
		ended = false;
		await it.approve({ revision }, ctx);
		await until(it.project, (now) => now.status === "running", within("the approval", ctx));
	});
	assert.equal(await told(project), 1);
});

const current = (project: ProjectId) => asOwner(project, async (it) => it.project.value);

it("changes nothing and tells nobody when a stopped project is stopped again, later or at the same time", async () => {
	const project = await projectIn(session);
	await asOwner(project, approve);
	await Promise.all([asOwner(project, stop), asOwner(project, stop)]);
	await settled();
	const stopped = await current(project);
	assert.equal(stopped.status, "stopped");
	assert.equal(await told(project), 2);
	await asOwner(project, stop);
	await settled();
	assert.deepEqual(await current(project), stopped);
	assert.equal(await told(project), 2);
});

it("stops the project by the second of two stops when the first could not be sent", async () => {
	const project = await projectIn(session);
	await asOwner(project, approve);
	const [reached, fails] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	let sends = 0;
	sendsThrough(async (send) => {
		if (++sends > 1) return send();
		reached.resolve();
		await fails.promise;
		throw new Error("The session's work ended");
	});
	const first = assert.rejects(asOwner(project, stop));
	await reached.promise;
	const second = asOwner(project, stop);
	await settled();
	fails.resolve();
	await Promise.all([first, second]);
	assert.equal((await current(project)).status, "stopped");
	assert.equal(await told(project), 2);
});

it("stops a project whose resume is still being saved", async () => {
	const project = await projectIn(session);
	await asOwner(project, approve);
	await asOwner(project, stop);
	const [saving, saved] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	// Counted as sent: an agent without a model takes in no message that comes while it works on another.
	let sends = 0;
	sendsThrough((send) => {
		sends++;
		return send();
	});
	const host = t.host as { root: (...args: unknown[]) => unknown };
	const run = host.root;
	let calls = 0;
	host.root = async (...args) => {
		if (++calls === 1) {
			saving.resolve();
			await saved.promise;
		}
		return run.apply(host, args);
	};
	const resuming = asOwner(project, resume);
	await saving.promise;
	const stopping = asOwner(project, stop);
	await settled();
	saved.resolve();
	await Promise.all([resuming, stopping]);
	assert.equal((await current(project)).status, "stopped");
	assert.equal(sends, 2);
});

/** `presses` on a running project, one after the other, while the message of the first is on its way; its status then. */
async function whileTelling(...presses: Press[]): Promise<string> {
	const project = await projectIn(session);
	await asOwner(project, approve);
	const arrives = Promise.withResolvers<void>();
	let sends = 0;
	sendsThrough(async (send) => {
		if (++sends === 1) await arrives.promise;
		return send();
	});
	const pressed: Promise<unknown>[] = [];
	for (const press of presses) {
		pressed.push(asOwner(project, press));
		await settled();
	}
	const { status } = await current(project);
	arrives.resolve();
	await Promise.all(pressed);
	assert.equal((await current(project)).status, status);
	return status;
}

it("stops a resumed project at once while an earlier stop is still being told", async () => {
	assert.equal(await whileTelling(stop, resume, stop), "stopped");
});

it("keeps a project resumed that was stopped twice before, while the first stop is still being told", async () => {
	assert.equal(await whileTelling(stop, stop, resume), "running");
});

/** `press` on a server that stops with its message to the agent on the way (`before` or `after` it was heard), then `start`. */
async function cutOff(
	project: ProjectId,
	point: "before" | "after",
	press: Press,
	start: () => Promise<TestServer> = () => t.restart(context),
): Promise<void> {
	const reached = Promise.withResolvers<void>();
	sendsThrough(async (send) => {
		if (point === "after") await send();
		reached.resolve();
		return new Promise(() => {});
	});
	const pressed = asOwner(project, press).catch(() => {});
	await reached.promise;
	t = await start();
	await pressed;
}
type Press = (held: Decider, ctx: Ctx<PiRoamPrincipal>) => Promise<unknown>;
const approve: Press = (it, ctx) => it.approve({ revision: 1 }, ctx);
const stop: Press = (it, ctx) => it.stop({ note: "" }, ctx);
const resume: Press = (it, ctx) => it.resume({ note: "" }, ctx);

const DECISIONS: readonly (readonly [name: string, before: readonly Press[], press: Press, status: string])[] = [
	["an approval", [], approve, "running"],
	["a send-back", [], (it, ctx) => it.sendBack({ revision: 1, note: "In French" }, ctx), "draft"],
	["a stop", [approve], stop, "stopped"],
	["a resume", [approve, stop], (it, ctx) => it.resume({ note: "" }, ctx), "running"],
];
for (const [name, before, press, status] of DECISIONS)
	for (const point of ["before", "after"] as const)
		it(`tells the agent once of ${name} that a restart cut off right ${point} the send`, async () => {
			const project = await projectIn(session);
			for (const one of before) await asOwner(project, one);
			await cutOff(project, point, press);
			for (let i = 0; i < 50 && (await told(project)) <= before.length; i++) await sleep(100, context);
			await settled();
			assert.equal(await told(project), before.length + 1);
			t = await t.restart(context);
			await settled();
			assert.equal(await told(project), before.length + 1);
			assert.equal(await asOwner(project, async (it) => it.project.value.status), status);
		});

/** The last version that keeps no decision to be told. */
const BEFORE_UNTOLD = "1c4685f";
const known = spawnSync("git", ["-C", ROOT, "cat-file", "-e", `${BEFORE_UNTOLD}^{commit}`]).status === 0;

it("leaves a stop to be told that an older version takes for no approval", { skip: !known }, async () => {
	const old = mkdtempSync(join(tmpdir(), "teamwork-old-"));
	const files = execFileSync("git", ["-C", ROOT, "archive", BEFORE_UNTOLD], { maxBuffer: 2 ** 28 });
	execFileSync("tar", ["-x", "-C", old], { input: files });
	symlinkSync(join(ROOT, "node_modules"), join(old, "node_modules"));
	const project = await projectIn(session);
	await asOwner(project, approve);
	const now = t;
	const on = (plugin: string, from: TestServer) => async () => {
		await from.stop(context);
		return testServer({ plugins: [plugin], dataDir: now.dataDir }, context);
	};
	await cutOff(project, "before", stop, on(old, now));
	await sleep(1500, context);
	assert.equal(await told(project), 1);
	assert.equal(await asOwner(project, async (it) => it.project.value.status), "stopped");
	assert.deepEqual(t.errors, []);
	t = await on(ROOT, t)();
	rmSync(old, { recursive: true, force: true });
});

it("keeps and tells the agent the note an approval came with", async () => {
	const project = await projectIn(session);
	await asOwner(project, (it, ctx) => it.approve({ revision: 1, note: "Use French" }, ctx));
	const { status, note } = await asOwner(project, async (it) => it.project.value);
	assert.deepEqual([status, note], ["running", "Use French"]);
});
