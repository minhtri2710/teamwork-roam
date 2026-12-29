// The project's view in a page of a real browser on a real Pi: what a person reads, and the decisions each status offers
// them, each taken by the server. A component test: it is what one page draws and sends. The project lives in a session,
// as a decision is told to its agent (`project-view.node.ts`).
import assert from "node:assert/strict";
import { it } from "node:test";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { ProjectKind, ProjectView } from "../contract.ts";
import { blocked, changed, draft, type Made, second, stopped, stored } from "./project-view.node.ts";

function Page() {
	return <PageView current page={usePageView()} />;
}

/** The page of a person with role `as`, at the project `make` makes. */
async function opened(make: typeof blocked, as: "participant" | "viewer") {
	let made: Made | undefined;
	const page = await componentPage({
		as,
		builtIns: ["things", "transcript", "mentions", "preferences"],
		address: async ({ pi, team, person, name }) => {
			made = await make(team, person, name);
			return `/w/${pi}/${team}/${made.session}/t/${made.thing}?view=${ProjectView}`;
		},
	});
	page.render(<Page />);
	await page.screen.findByText("A polite greeter");
	await settled();
	/** The decisions the page sent, in order. */
	const decisions = () =>
		page.calls.log
			.filter(({ contract }) => contract === ProjectKind.name)
			.map(({ method, args }) => [method, ...args]);
	return { page, made: made!, decisions };
}

/** Longer than the buttons take no press after what they offer changed. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 900));
const steps = () =>
	[...document.querySelectorAll<HTMLElement>("[data-teamwork-step]")].map(({ dataset }) => dataset.teamworkStep);

it("sends a draft back with the person's note, and approves the revision they read", async () => {
	const { page, made, decisions } = await opened(draft, "participant");
	await page.screen.findByText("A polite greeter");
	await page.screen.findByText("Check: run it");
	await page.screen.findByText("Reviewers: the model of level hard");
	await page.user.type(page.screen.getByLabelText("Note to the agent"), "Shorter");
	await page.user.click(page.screen.getByRole("button", { name: "Send back" }));
	await page.screen.findByText("Sent back: Shorter");
	await page.loaded();
	await settled();
	await page.user.click(page.screen.getByRole("button", { name: "Approve" }));
	await waitFor(() => assert.equal(decisions().length, 2));
	assert.deepEqual(decisions(), [
		["sendBack", { revision: 4, note: "Shorter" }],
		["approve", { revision: 5 }],
	]);
	await waitFor(() => assert.deepEqual(steps(), ["stop"]));
	const { status, note } = await stored(made);
	assert.deepEqual([status, note], ["running", null]);
	await page.loaded();
});

it("sends the note typed with an approval along", async () => {
	const { page, made, decisions } = await opened(draft, "participant");
	await page.screen.findByText("A polite greeter");
	await page.user.type(page.screen.getByLabelText("Note to the agent"), "Use French");
	await page.user.click(page.screen.getByRole("button", { name: "Approve" }));
	await waitFor(() => assert.equal(decisions().length, 1));
	assert.deepEqual(decisions(), [["approve", { revision: 4, note: "Use French" }]]);
	await waitFor(() => assert.deepEqual(steps(), ["stop"]));
	const { status, note } = await stored(made);
	assert.deepEqual([status, note], ["running", "Use French"]);
	await page.loaded();
	await settled();
	await page.user.click(page.screen.getByRole("button", { name: "Stop" }));
	await waitFor(() => assert.deepEqual(steps(), ["resume", "stop"]));
	await page.loaded();
});

it("shows why a project is blocked, each gate's verdict and the workers, and offers to resume it", async () => {
	const { page } = await opened(blocked, "participant");
	await page.screen.findByText("M1 did not pass");
	await page.screen.findByText("M1 Greet · not finished");
	await page.screen.findByText("critic: fail. It is rude");
	await page.screen.findByText("Cut short, without verdicts.");
	await page.screen.findByText("ann: src/a");
	assert.deepEqual(steps(), ["resume", "stop"]);
});

it("shows an approved project's milestones before its request", async () => {
	const { page } = await opened(blocked, "participant");
	const verdict = await page.screen.findByText("critic: fail. It is rude");
	const follows = (one: Element, other: Element) =>
		(one.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
	assert.ok(follows(verdict, page.screen.getByText("A polite greeter")));
	assert.ok(follows(verdict, page.screen.getByText("Check: run it")));
});

it("puts the current milestone first", async () => {
	const { page } = await opened(second, "participant");
	await page.screen.findByText(/^M2 Again · in progress/);
	const shown = [...document.querySelectorAll<HTMLElement>("[data-teamwork-milestone]")];
	assert.deepEqual(
		shown.map(({ dataset }) => dataset.teamworkMilestone),
		["M2", "M1"],
	);
	await page.user.click(page.screen.getByRole("button", { name: "Stop" }));
	await page.screen.findByText("M2 Again · not finished");
	page.screen.getByText("M1 Greet · passed");
	await page.loaded();
});

it("puts the keyboard on the project's state once its button is gone, never on Stop", async () => {
	const { page, decisions } = await opened(draft, "participant");
	await page.screen.findByText("A polite greeter");
	await page.loaded();
	page.screen.getByRole("button", { name: "Approve" }).focus();
	await page.user.keyboard("{Enter}");
	await waitFor(() => assert.deepEqual(steps(), ["stop"]));
	assert.equal(document.activeElement?.textContent, "Running");
	await page.user.keyboard("{Enter}");
	await page.loaded();
	assert.equal(decisions().length, 1);
});

const GAPS = [0, 60, 120, 250, 350, 500, 700];
const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Presses the mouse twice where button `name` is, `gap` apart, whatever is there by then. */
async function twice(on: ComponentPage, name: string, gap: number) {
	await on.user.mouse.move(await on.screen.findByRole("button", { name }));
	for (const wait of [gap, 0]) {
		await on.user.mouse.down();
		await on.user.mouse.up();
		await after(wait);
	}
}

for (const gap of GAPS)
	it(`takes one decision on a double press, ${gap} ms apart`, async () => {
		const { page, decisions } = await opened(draft, "participant");
		const sent: string[] = [];
		for (const [name, then] of [
			["Approve", ["stop"]],
			["Stop", ["resume", "stop"]],
			["Resume", ["stop"]],
		] as const) {
			await twice(page, name, gap);
			await waitFor(() => assert.deepEqual(steps(), then));
			await settled();
			await page.loaded();
			sent.push(name.toLowerCase());
			assert.deepEqual(
				decisions().map(([method]) => method),
				sent,
			);
		}
	});

it("stops a stopped project once on a double press, and again by a later one", async () => {
	const { page, decisions } = await opened(second, "participant");
	await page.user.click(page.screen.getByRole("button", { name: "Stop" }));
	await waitFor(() => assert.deepEqual(steps(), ["resume", "stop"]));
	for (const [round, gap] of GAPS.entries()) {
		await settled();
		await page.loaded();
		await twice(page, "Stop", gap);
		await settled();
		await page.loaded();
		assert.deepEqual(
			decisions().map(([method]) => method),
			Array.from({ length: round + 2 }, () => "stop"),
			`${gap} ms`,
		);
	}
});

it("resumes a stopped project right after somebody stopped it again", async () => {
	let again = async () => {};
	const make: typeof second = async (team, person, name) => {
		const made = await second(team, person, name);
		again = () => stopped(made, person, name);
		await again();
		return made;
	};
	const { page, decisions } = await opened(make, "participant");
	await page.user.mouse.move(page.screen.getByRole("button", { name: "Resume" }));
	await again();
	// The page has heard of what there is to hear.
	await new Promise((resolve) => setTimeout(resolve, 200));
	await page.user.mouse.down();
	await page.user.mouse.up();
	await waitFor(() => assert.deepEqual(decisions(), [["resume", { note: "" }]]), { timeout: 5_000 });
	await page.loaded();
});

it("keeps the note typed with a stop of a stopped project, and empties it after a resume", async () => {
	const make: typeof second = async (team, person, name) => {
		const made = await second(team, person, name);
		await stopped(made, person, name);
		return made;
	};
	const { page, decisions } = await opened(make, "participant");
	const field = page.screen.getByLabelText<HTMLTextAreaElement>("Note to the agent");
	await page.user.type(field, "Use French");
	await page.user.click(page.screen.getByRole("button", { name: "Stop" }));
	await waitFor(() => assert.deepEqual(decisions(), [["stop", { note: "Use French" }]]));
	await page.loaded();
	await settled();
	assert.equal(field.value, "Use French");
	await page.user.click(page.screen.getByRole("button", { name: "Resume" }));
	await waitFor(() => assert.equal(field.value, ""));
	assert.deepEqual(decisions().at(-1), ["resume", { note: "Use French" }]);
	await page.loaded();
});

it("stops a project while its agent keeps changing it", async () => {
	const { page, made, decisions } = await opened(second, "participant");
	const { revision } = await stored(made);
	for (let change = 0; change < 6; change++) {
		await changed(made);
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	assert.equal((await stored(made)).revision, revision + 6);
	await page.user.mouse.move(page.screen.getByRole("button", { name: "Stop" }));
	await changed(made);
	await page.user.mouse.down();
	await page.user.mouse.up();
	await waitFor(() => assert.deepEqual(decisions(), [["stop", { note: "" }]]));
	await page.loaded();
});

it("sends a draft back once on a double press", async () => {
	const { page, decisions } = await opened(draft, "participant");
	const note = page.screen.getByLabelText<HTMLTextAreaElement>("Note to the agent");
	for (const [round, gap] of GAPS.entries()) {
		await waitFor(() => assert.equal(note.value, ""));
		await page.user.type(note, "Shorter");
		await twice(page, "Send back", gap);
		await page.screen.findByText("Sent back: Shorter");
		await settled();
		await page.loaded();
		assert.equal(decisions().length, round + 1, `${gap} ms`);
	}
});

it("gives the note the page's width, and a finger 44 pixels", async () => {
	const { page } = await opened(draft, "participant");
	const note = await page.screen.findByLabelText("Note to the agent");
	await page.loaded();
	const view = document.querySelector("[data-teamwork-status]")!;
	assert.ok(note.getBoundingClientRect().width > view.clientWidth * 0.9);
	const heights = () =>
		[...document.querySelectorAll("[data-teamwork-step]")].map((one) =>
			Math.round(one.getBoundingClientRect().height),
		);
	assert.ok(
		heights().every((height) => height < 44),
		heights().join(),
	);
	await page.setViewport({ width: 390, height: 844, phone: true });
	assert.ok(
		heights().every((height) => height >= 44),
		heights().join(),
	);
});

it("offers a reader no decision", async () => {
	const { page } = await opened(draft, "viewer");
	await page.screen.findByText("A polite greeter");
	await page.loaded();
	assert.deepEqual(steps(), []);
});
