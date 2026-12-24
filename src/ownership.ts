// Who may edit which paths: a gate on the `edit` and `write` tools, also when a script calls them. Shell commands are
// not seen. Paths are compared where they really lead, links followed, on the machine the caller works on.
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { folded, type Worker } from "./project.ts";

/** Why `caller` may not write `path` under the ownership `workers`; undefined: it may. */
export async function refusal(
	workers: readonly Worker[],
	caller: string | undefined,
	path: string,
	env: ExecutionEnv,
	context: Context,
): Promise<string | undefined> {
	const target = await realPath(env, path, context);
	if (target === undefined) return `teamwork: can't tell where ${path} leads, so whose it is`;
	const inside = async ({ paths }: Worker) => {
		for (const owned of paths) {
			const real = await realPath(env, owned, context);
			if (real === undefined) continue;
			if (`${folded(target)}/`.startsWith(`${folded(real)}/`)) return true;
		}
		return false;
	};
	const own = workers.find(({ name }) => name === caller);
	if (own !== undefined)
		return (await inside(own))
			? undefined
			: `teamwork: ${path} is outside the paths you own (${own.paths.join(", ")}). Report what else needs changing.`;
	for (const worker of workers) if (await inside(worker)) return `teamwork: ${path} belongs to ${worker.name}`;
	return undefined;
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
