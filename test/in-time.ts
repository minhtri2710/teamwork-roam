// A deadline with a name for each wait of a case, well before the runner ends the case without one.
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context, sleep, withCancel } from "@earendil-works/pi-roam/v1";

/** `work`, failing by itself once it takes too long. */
export async function inTime<T>(what: string, work: Promise<T>): Promise<T> {
	const { context: limit, cancel } = withCancel(context);
	const late = sleep(20_000, limit).then(() => assert.fail(`${what}: not within 20 s`));
	try {
		return await Promise.race([work, late]);
	} finally {
		cancel();
	}
}
