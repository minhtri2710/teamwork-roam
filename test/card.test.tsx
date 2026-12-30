// The card of a project that waits, drawn by Pi's own card in a page on a real server.
// roam-test: plugins node_modules/@earendil-works/pi-roam/src/api/v1/testing/faux-model-provider
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT, Request, withTicks } from "@earendil-works/pi-roam/v1";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { PageView, RequestCard, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { ProjectKind } from "../contract.ts";
import { makePrivate, proposed } from "./card.node.ts";
import { stored } from "./project-view.node.ts";

/** A wait that fails by itself. */
const SOON = { timeout: 5_000 };
const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function opened(language = "en", goal = "A polite greeter") {
	const page = await componentPage({
		as: "participant",
		// Pi's own texts have no Vietnamese: those stay English.
		...(language === "en" ? {} : { expectErrors: "texts of Pi without this language" }),
		language,
		builtIns: ["things", "transcript", "mentions", "preferences", "subagents", "sessions"],
	});
	const { thing, request, at } = await proposed(page.team, goal);
	/** The card, and the project's page in its place once that is opened. */
	function Page() {
		const shown = usePageView();
		if (shown.kind === "target") return <PageView current page={shown} />;
		return (
			<div data-test-card="">
				<RequestCard at={at} request={request} />
			</div>
		);
	}
	page.render(<Page />);
	await page.loaded();
	return { page, thing, request, session: at.session };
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

for (const width of [380, 1200])
	for (const name of ["Approve", "Send back"])
		it(`decides nothing by a double press that lands on ${name}, ${width} wide`, async () => {
			const { page, thing, session } = await opened();
			await page.setViewport({ width, height: 800, phone: width === 380 });
			const press = async () => {
				await page.user.mouse.down();
				await page.user.mouse.up();
			};
			const button = (named: string) => page.screen.findByRole("button", { name: named }, SOON);
			const middle = (one: Element) => {
				const { left, top, width, height } = one.getBoundingClientRect();
				return { x: left + width / 2, y: top + height / 2 };
			};
			await page.user.click(await button("Open the project"));
			const there = middle(await button(name));
			await page.loaded();
			history.back();
			const from = middle(await button("Open the project"));
			// Where the button of the page it opens will be.
			document.querySelector<HTMLElement>("[data-test-card]")!.style.transform =
				`translate(${there.x - from.x}px, ${there.y - from.y}px)`;
			await page.user.mouse.move(await button("Open the project"));
			await press();
			const deciding = await button(name);
			assert.equal(document.elementFromPoint(there.x, there.y)?.closest("button"), deciding);
			await press();
			await page.loaded();
			const sent = page.calls.log.filter(
				({ contract, method }) => contract === ProjectKind.name && ["approve", "sendBack"].includes(method),
			);
			assert.deepEqual(sent, []);
			assert.equal((await stored({ session, thing })).status, "draft");
		});

for (const written of [false, true])
	for (const ms of [0, 50, 100, 200])
		it(`opens the project at the first touch held ${ms} ms${written ? " while an answer moves the card up" : ""}`, async () => {
			const { page, thing } = await opened();
			await page.setViewport({ width: 380, height: 800, phone: true });
			const root = document.querySelector<HTMLElement>("#root")!;
			let above = 400;
			const line = () => {
				above -= 24;
				root.style.paddingTop = `${above}px`;
			};
			line();
			const open = await page.screen.findByRole("button", { name: "Open the project" }, SOON);
			const lines = written ? setInterval(line, 300) : undefined;
			try {
				await after(900);
				await page.user.mouse.move(open);
				await page.user.mouse.down();
				await after(ms);
				await page.user.mouse.up();
				await waitFor(() => assert.ok(location.pathname.endsWith(`/t/${thing}`), location.pathname), SOON);
			} finally {
				clearInterval(lines);
			}
		});

it("shows the goal no longer to a person who may not open the session any more", async () => {
	const { page, session } = await opened();
	await page.screen.findByText("A polite greeter", {}, SOON);
	await makePrivate(session);
	await waitFor(() => assert.equal(page.screen.queryByText("A polite greeter"), null), SOON);
	assert.deepEqual(buttons(), []);
	assert.doesNotMatch(document.body.innerHTML, /polite greeter/);
});

it("cuts a long goal", async () => {
	const { page } = await opened("en", "x".repeat(2_000));
	await page.screen.findByText(`${"x".repeat(299)}…`, {}, SOON);
});

it("speaks Vietnamese", async () => {
	const { page } = await opened("vi");
	await page.screen.findByText("Dự án chờ duyệt", {}, SOON);
	await page.screen.findByText("Agent đã đề xuất một dự án.", {}, SOON);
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
