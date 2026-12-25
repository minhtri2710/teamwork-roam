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
	const leadsTo = async (owned: string) => {
		const real = await realPath(env, owned, context);
		return real === undefined ? undefined : `${folded(target)}/`.startsWith(`${folded(real)}/`);
	};
	// One name may own paths in several projects.
	const own = workers.filter(({ name }) => name === caller).flatMap(({ paths }) => paths);
	if (own.length > 0 && !(await Promise.all(own.map(leadsTo))).includes(true))
		return `teamwork: ${path} is outside the paths you own (${own.join(", ")}). Report what else needs changing.`;
	for (const { name, paths } of workers) {
		if (name === caller) continue;
		for (const owned of paths) {
			const leads = await leadsTo(owned);
			if (leads === undefined) return `teamwork: can't tell where ${name}'s ${owned} leads, so whose ${path} is`;
			if (leads) return `teamwork: ${path} belongs to ${name}`;
		}
	}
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
