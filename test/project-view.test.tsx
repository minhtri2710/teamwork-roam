// The project's view in a page of a real browser on a real Pi: what a person reads, and the decisions each status offers
// them, each taken by the server. A component test: it is what one page draws and sends. The project lives in a session,
// as a decision is told to its agent (`project-view.node.ts`).
import assert from "node:assert/strict";
import { it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { ProjectKind, ProjectView } from "../contract.ts";
import { blocked, draft, type Made, stored } from "./project-view.node.ts";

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
	/** The decisions the page sent, in order. */
	const decisions = () =>
		page.calls.log
			.filter(({ contract }) => contract === ProjectKind.name)
			.map(({ method, args }) => [method, ...args]);
	return { page, made: made!, decisions };
}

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
	await page.user.click(page.screen.getByRole("button", { name: "Stop" }));
	await waitFor(() => assert.deepEqual(steps(), ["resume", "stop"]));
	await page.loaded();
});

it("shows why a project is blocked, each gate's verdict and the workers, and offers to resume it", async () => {
	const { page } = await opened(blocked, "participant");
	await page.screen.findByText("M1 did not pass");
	await page.screen.findByText("critic: fail. It is rude");
	await page.screen.findByText("Cut short, without verdicts.");
	await page.screen.findByText("ann: src/a");
	assert.deepEqual(steps(), ["resume", "stop"]);
});

it("offers a reader no decision", async () => {
	const { page } = await opened(draft, "viewer");
	await page.screen.findByText("A polite greeter");
	await page.loaded();
	assert.deepEqual(steps(), []);
});
