// The project's view on page stand-ins: what a person reads, and the decisions each status offers them.
import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type PageStandIns, pageStandIns, standIn, standInValue } from "@earendil-works/pi-roam/v1/testing/page";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { ProjectKind, ProjectView } from "../contract.ts";
import { EMPTY, type Project } from "../src/project.ts";
import web from "../web.tsx";

const pi = ids.workspace("pi");
const thing = ids.thing("p1", ProjectKind);
const DRAFT: Project = {
	...EMPTY,
	revision: 4,
	request: {
		kind: "general",
		objective: "A polite greeter",
		requirements: [{ id: "R1", text: "Greets", check: "run it" }],
		ruledOut: ["libraries"],
	},
};
const BLOCKED: Project = {
	...DRAFT,
	status: "blocked",
	reason: "M1 did not pass",
	workers: [{ name: "ann", paths: ["src/a"] }],
	milestones: [
		{
			id: "M1",
			title: "Greet",
			goal: "It greets",
			requirements: ["R1"],
			done: false,
			allowed: 4,
			rounds: [
				{ run: 0, evidence: "x", passed: false, verdicts: [] },
				{
					run: 1,
					evidence: "x",
					passed: false,
					verdicts: [{ gate: "critic", pass: false, summary: "It is rude" }],
				},
			],
		},
	],
};

function Page() {
	return <PageView current page={usePageView()} />;
}

let page: PageStandIns;
afterEach(() => page.close(context));

async function opened(project: Project, ticks: ("read" | "decide")[]) {
	const value = standInValue<Project>(project);
	const refuse = async (): Promise<never> => {
		throw new Error("an agent's step");
	};
	page = await pageStandIns(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				things: [{ thing, kind: ProjectKind.name, name: "Greeter", ticks }],
			},
			serve: [
				standIn(ProjectKind, ({ self }) => ({
					project: () => value.watch(self),
					revise: refuse,
					plan: refuse,
					own: refuse,
					halt: refuse,
					openRound: refuse,
					closeRound: refuse,
					dropRound: refuse,
					approve: async () => {
						value.set({ ...value.value, status: "running" });
						return null;
					},
					sendBack: async ({ note }) => {
						value.set({ ...value.value, note });
						return null;
					},
					stop: async () => null,
					resume: async () => null,
				})),
			],
			builtIns: ["things", "transcript", "mentions", "preferences"],
			facets: [{ name: "beowulf.teamwork", facet: web }],
			address: `/w/${pi}/t/${thing}?view=${ProjectView}`,
		},
		context,
	);
	page.render(<Page />);
}

const steps = () =>
	[...document.querySelectorAll<HTMLElement>("[data-teamwork-step]")].map(({ dataset }) => dataset.teamworkStep);
const calls = () => page.log.calls.map(({ method, args }) => [method, args]);

it("sends a draft back with the person's note, and approves the revision they read", async () => {
	await opened(DRAFT, ["read", "decide"]);
	await page.screen.findByText("A polite greeter");
	await page.screen.findByText("Check: run it");
	await page.user.type(page.screen.getByLabelText("Note to the agent"), "Shorter");
	await page.user.click(page.screen.getByRole("button", { name: "Send back" }));
	await page.screen.findByText("Sent back: Shorter");
	await page.user.click(page.screen.getByRole("button", { name: "Approve" }));
	await waitFor(() => assert.deepEqual(steps(), ["stop"]));
	const made = JSON.stringify(calls());
	assert.ok(made.includes('["sendBack",{"revision":4,"note":"Shorter"}]'), made);
	assert.ok(made.includes('["approve",{"revision":4}]'), made);
	assert.deepEqual(page.errors, []);
});

it("sends the note typed with an approval along", async () => {
	await opened(DRAFT, ["read", "decide"]);
	await page.screen.findByText("A polite greeter");
	await page.user.type(page.screen.getByLabelText("Note to the agent"), "Use French");
	await page.user.click(page.screen.getByRole("button", { name: "Approve" }));
	await waitFor(() => assert.deepEqual(steps(), ["stop"]));
	const made = JSON.stringify(calls());
	assert.ok(made.includes('["approve",{"revision":4,"note":"Use French"}]'), made);
});

it("shows why a project is blocked, each gate's verdict and the workers, and offers to resume it", async () => {
	await opened(BLOCKED, ["read", "decide"]);
	await page.screen.findByText("M1 did not pass");
	await page.screen.findByText("critic: fail. It is rude");
	await page.screen.findByText("Cut short, without verdicts.");
	await page.screen.findByText("ann: src/a");
	assert.deepEqual(steps(), ["resume", "stop"]);
	assert.deepEqual(page.errors, []);
});

it("offers a reader no decision", async () => {
	await opened(DRAFT, ["read"]);
	await page.screen.findByText("A polite greeter");
	assert.deepEqual(steps(), []);
});
