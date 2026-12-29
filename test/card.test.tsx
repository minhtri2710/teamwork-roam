// The card of a project that waits, drawn by Pi's own card in a page on a real server.
// roam-test: plugins node_modules/@earendil-works/pi-roam/src/api/v1/testing/faux-model-provider
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT, Request, withTicks } from "@earendil-works/pi-roam/v1";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { RequestCard } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { ProjectKind } from "../contract.ts";
import { proposed } from "./card.node.ts";

/** A wait that fails by itself. */
const SOON = { timeout: 5_000 };

async function opened(language = "en", goal = "A polite greeter") {
	const page = await componentPage({
		as: "participant",
		// Pi's own texts have no Vietnamese: those stay English.
		...(language === "en" ? {} : { expectErrors: "texts of Pi without this language" }),
		language,
		builtIns: ["things", "transcript", "mentions", "preferences", "subagents", "sessions"],
	});
	const { thing, request, at } = await proposed(page.team, goal);
	page.render(<RequestCard at={at} request={request} />);
	await page.loaded();
	return { page, thing, request };
}
const buttons = () => [...document.querySelectorAll("[data-teamwork-card] button")].map((one) => one.textContent);

it("shows the goal and leads to the project, and decides nothing", async () => {
	const { page, thing } = await opened();
	await page.screen.findByText("A polite greeter", {}, SOON);
	const open = await page.screen.findByRole("button", { name: "Open the project" }, SOON);
	assert.deepEqual(buttons(), ["Open the project"]);
	assert.equal(page.screen.queryByRole("button", { name: /Approve|Allow/ }), null);
	await page.user.click(open);
	await waitFor(() => assert.ok(location.pathname.endsWith(`/t/${thing}`), location.pathname), SOON);
	const decided = page.calls.log.filter(
		({ contract, method }) =>
			(contract === ProjectKind.name && method === "approve") || (contract === Request.name && method === "answer"),
	);
	assert.deepEqual(decided, []);
});

it("speaks Vietnamese", async () => {
	const { page } = await opened("vi");
	await page.screen.findByText("Dự án chờ duyệt", {}, SOON);
	await page.screen.findByRole("button", { name: "Mở dự án" }, SOON);
});

it("fits a phone, with a button a finger can press", async () => {
	const { page } = await opened("en", "x".repeat(290));
	await page.setViewport({ width: 380, height: 800, phone: true });
	const open = await page.screen.findByRole("button", { name: "Open the project" }, SOON);
	const { left, right, height } = open.getBoundingClientRect();
	assert.ok(left >= 0 && right <= 380 && height >= 44, JSON.stringify({ left, right, height }));
	assert.ok(document.documentElement.scrollWidth <= 380, String(document.documentElement.scrollWidth));
});

it("says after a Decline that only the card is closed", async () => {
	const { page, request } = await opened();
	await page.host.root(async (ctx) => {
		await withTicks(await ctx.get(Request, { request }), "respond")!.decline({}, ctx);
	}, BACKGROUND_CONTEXT);
	await page.screen.findByText("Only the card is closed. You decide in the project.", {}, SOON);
	assert.deepEqual(buttons(), []);
});
