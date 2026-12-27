// The ownership gate's decision on real files: links followed, others' paths refused.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { refusal } from "../src/ownership.ts";

const WORKERS = [
	{ name: "ann", paths: ["src/a/"] },
	{ name: "ben", paths: ["src/b.ts"] },
];
let folder: string;
let env: NodeExecutionEnv;

before(async () => {
	folder = await mkdtemp(join(tmpdir(), "teamwork-own-"));
	env = new NodeExecutionEnv({ cwd: folder });
	await mkdir(join(folder, "src/a"), { recursive: true });
	await writeFile(join(folder, "src/b.ts"), "");
	await symlink(join(folder, "src/b.ts"), join(folder, "src/a/link.ts"));
	await symlink(join(folder, "nowhere"), join(folder, "src/a/dangling.ts"));
});
after(() => rm(folder, { recursive: true, force: true }));

const refused = (caller: string | undefined, path: string) => refusal(WORKERS, caller, path, env, context);

it("lets an owner write its own paths alone, new files and absolute paths too", async () => {
	assert.equal(await refused("ann", "src/a/new/deep.ts"), undefined);
	assert.equal(await refused("ann", join(folder, "src/a/x.ts")), undefined);
	assert.match((await refused("ann", "src/b.ts")) ?? "", /outside the paths you own/);
	assert.match((await refused("ann", "src/a/../c.ts")) ?? "", /outside the paths you own/);
	assert.match((await refused("ann", "src/ab.ts")) ?? "", /outside the paths you own/);
});

it("follows links, and refuses one that leads nowhere", async () => {
	assert.match((await refused("ann", "src/a/link.ts")) ?? "", /outside the paths you own/);
	assert.match((await refused("ann", "src/a/dangling.ts")) ?? "", /can't tell/);
});

it("keeps everyone else out of owned paths only", async () => {
	assert.match((await refused(undefined, "src/b.ts")) ?? "", /belongs to ben/);
	assert.match((await refused("carl", "src/B.ts")) ?? "", /belongs to ben/);
	assert.equal(await refused(undefined, "README.md"), undefined);
});

it("lets a name own paths in two projects, and nobody what another owns by another way", async () => {
	const two = [...WORKERS, { name: "ann", paths: ["docs"] }];
	assert.equal(await refusal(two, "ann", "src/a/x.ts", env, context), undefined);
	assert.equal(await refusal(two, "ann", "docs/x.md", env, context), undefined);
	const inside = [...WORKERS, { name: "carl", paths: ["src"] }];
	assert.match((await refusal(inside, "carl", "src/b.ts", env, context)) ?? "", /belongs to ben/);
	await symlink(join(folder, "src/a"), join(folder, "alias"));
	const alias = [...WORKERS, { name: "dora", paths: ["alias"] }];
	assert.match((await refusal(alias, "dora", "alias/x.ts", env, context)) ?? "", /belongs to ann/);
});

it("gives a path that owners in two projects claim to one of them: the deeper claim, else the first", async () => {
	const deeper = [
		{ name: "ann", paths: ["src"] },
		{ name: "ben", paths: ["src/a"] },
	];
	for (const workers of [deeper, deeper.toReversed()]) {
		assert.equal(await refusal(workers, "ben", "src/a/x.ts", env, context), undefined);
		assert.match((await refusal(workers, "ann", "src/a/x.ts", env, context)) ?? "", /belongs to ben/);
		assert.equal(await refusal(workers, "ann", "src/c.ts", env, context), undefined);
		assert.match((await refusal(workers, undefined, "src/a/x.ts", env, context)) ?? "", /belongs to ben/);
	}
	const same = [
		{ name: "ann", paths: ["src/a"] },
		{ name: "ben", paths: ["src/A/"] },
	];
	assert.equal(await refusal(same, "ann", "src/a/x.ts", env, context), undefined);
	assert.match((await refusal(same, "ben", "src/a/x.ts", env, context)) ?? "", /belongs to ann/);
});

it("refuses a write while it can't tell where another's paths lead", async () => {
	const lost = [{ name: "ben", paths: ["src/a/dangling.ts"] }];
	assert.match((await refusal(lost, undefined, "nowhere", env, context)) ?? "", /can't tell where ben's/);
});

it("lets an owner write its other paths while one of them leads nowhere", async () => {
	const lost = [{ name: "ann", paths: ["src/a/dangling.ts", "docs"] }];
	assert.equal(await refusal(lost, "ann", "docs/x.md", env, context), undefined);
});
