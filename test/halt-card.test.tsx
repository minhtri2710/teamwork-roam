// The card of a project that is blocked or failed, drawn by Pi's own card in a page on a real server.
// roam-test: plugins node_modules/@earendil-works/pi-roam/src/api/v1/testing/faux-model-provider
import assert from "node:assert/strict";
import { it } from "node:test";
import { Request } from "@earendil-works/pi-roam/v1";
import { type ComponentPage, componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { PageView, RequestCard, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { ProjectKind } from "../contract.ts";
import { halted } from "./card.node.ts";
import { stored } from "./project-view.node.ts";

/** A wait that fails by itself. */
const SOON = { timeout: 5_000 };
const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function opened(status: "blocked" | "failed" = "blocked", language = "en") {
	const page = await componentPage({
		as: "participant",
		// Pi's own texts have no Vietnamese: those stay English.
		...(language === "en" ? {} : { expectErrors: "texts of Pi without this language" }),
		language,
		builtIns: ["things", "transcript", "mentions", "preferences", "subagents", "sessions"],
	});
	const { thing, request, at } = await halted(page.team, "A polite greeter", status);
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
	const now = async () => (await stored({ session: at.session, thing })).status;
	return { page, thing, status: now };
}
const decisions = (page: ComponentPage) =>
	page.calls.log.filter(
		({ contract, method }) =>
			(contract === ProjectKind.name && ["approve", "sendBack", "stop", "resume"].includes(method)) ||
			(contract === Request.name && method === "answer"),
	);
const leads = (thing: string) =>
	waitFor(() => assert.ok(location.pathname.endsWith(`/t/${thing}`), location.pathname), SOON);

it("says only what happened to a project, leads to it, and decides nothing", async () => {
	const { page, thing } = await opened();
	await page.screen.findByText("A project is blocked and waits for you.", {}, SOON);
	const text = document.querySelector("[data-test-card]")!.textContent!;
	for (const secret of ["polite", "secret", "Greeter"]) assert.ok(!text.includes(secret), secret);
	const shown = [...document.querySelectorAll("[data-teamwork-card] button")].map((one) => one.textContent);
	assert.deepEqual(shown, ["Open the project"]);
	await page.user.click(page.screen.getByRole("button", { name: "Open the project" }));
	await leads(thing);
	await page.screen.findByRole("button", { name: "Resume" }, SOON);
	assert.deepEqual(decisions(page), []);
});

for (const width of [380, 1280])
	for (const name of ["Resume", "Stop"])
		it(`decides nothing by a double press that lands on ${name}, ${width} wide`, async () => {
			const { page, status } = await opened();
			await page.setViewport({ width, height: 800, phone: width === 380 });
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
			await page.user.mouse.down();
			await page.user.mouse.up();
			const deciding = await button(name);
			assert.equal(document.elementFromPoint(there.x, there.y)?.closest("button"), deciding);
			await page.user.mouse.down();
			await page.user.mouse.up();
			await page.loaded();
			assert.deepEqual(decisions(page), []);
			assert.equal(await status(), "blocked");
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
			const { left, right, height } = open.getBoundingClientRect();
			assert.ok(left >= 0 && right <= 380 && height >= 44, JSON.stringify({ left, right, height }));
			const lines = written ? setInterval(line, 300) : undefined;
			try {
				await after(900);
				await page.user.mouse.move(open);
				await page.user.mouse.down();
				await after(ms);
				await page.user.mouse.up();
				await leads(thing);
			} finally {
				clearInterval(lines);
			}
			assert.deepEqual(decisions(page), []);
		});

it("speaks Vietnamese", async () => {
	const { page } = await opened("failed", "vi");
	await page.screen.findByText("Dự án cần bạn", {}, SOON);
	await page.screen.findByText("Một dự án thất bại và đang chờ bạn.", {}, SOON);
	await page.screen.findByRole("button", { name: "Mở dự án" }, SOON);
});
