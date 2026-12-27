// Who may edit which paths: a gate on the `edit` and `write` tools, also when a script calls them. Shell commands are
// not seen. Paths are compared where they really lead, links followed, on the machine the caller works on.
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { folded, type Worker } from "./project.ts";

/**
 * An owner. `env`: where its paths start from; left out, where the caller works. `running` false: its project stopped,
 * and it still works.
 */
export type Claim = Worker & { readonly env?: ExecutionEnv; readonly running?: boolean };

/** Why `caller` may not write `path` under the ownership `workers`; undefined: it may. */
export async function refusal(
	workers: readonly Claim[],
	caller: string | undefined,
	path: string,
	env: ExecutionEnv,
	context: Context,
): Promise<string | undefined> {
	const target = await realPath(env, path, context);
	if (target === undefined) return `teamwork: can't tell where ${path} leads, so whose it is`;
	/** How deep `owned` is when `path` lies in it, else 0; undefined: can't tell. */
	const depthOf = async (owned: string, from = env) => {
		const real = await realPath(from, owned, context);
		if (real === undefined) return undefined;
		const start = `${folded(real)}/`;
		return `${folded(target)}/`.startsWith(start) ? start.length : 0;
	};
	// One name may own paths in several projects.
	const own = workers.filter(({ name }) => name === caller).flatMap(({ paths }) => paths);
	if (own.length > 0 && !(await Promise.all(own.map((owned) => depthOf(owned)))).some(Boolean))
		return `teamwork: ${path} is outside the paths you own (${own.join(", ")}). Report what else needs changing.`;
	// Owners in two projects may claim one path: the deepest claim has it, of equal ones the first.
	let owner: { name: string; depth: number; running: boolean } | undefined;
	for (const { name, paths, env: from, running = true } of workers)
		for (const owned of paths) {
			const depth = await depthOf(owned, from);
			if (depth === undefined) {
				if (name === caller) continue;
				return `teamwork: can't tell where ${name}'s ${owned} leads, so whose ${path} is`;
			}
			if (depth > (owner?.depth ?? 0)) owner = { name, depth, running };
		}
	if (owner === undefined || owner.name === caller) return undefined;
	const still = owner.running ? "" : ", which still works though its project stopped: wait for it, or stop it";
	return `teamwork: ${path} belongs to ${owner.name}${still}`;
}

/** `path` with its links followed, also when it doesn't exist yet; undefined when a link leads nowhere or it can't be read. */
async function realPath(env: ExecutionEnv, path: string, context: Context): Promise<string | undefined> {
	const absolute = await env.absolutePath(path, context);
	if (!absolute.ok) return undefined;
	let at = absolute.value;
	const missing: string[] = [];
	for (;;) {
		const real = await env.canonicalPath(at, context);
		if (real.ok) return [real.value.replace(/\/$/, ""), ...missing].join("/");
		if (real.error.code !== "not_found") return undefined;
		// There, yet it resolves to nothing: a link that dangles.
		const there = await env.exists(at, context);
		if (!there.ok || there.value) return undefined;
		const cut = at.lastIndexOf("/");
		if (cut < 0 || at === "/") return undefined;
		missing.unshift(at.slice(cut + 1));
		at = at.slice(0, cut) || "/";
	}
}
