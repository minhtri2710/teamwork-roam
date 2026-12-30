import { teamworkPlugin } from "./plugin.ts";

export const messages = teamworkPlugin.messages({
	en: {
		kindTitle: "Project",
		view: "Project",
		tickRead: "Read",
		tickWork: "Run",
		tickDecide: "Decide",
		status_draft: "Waiting for approval",
		status_running: "Running",
		status_blocked: "Blocked",
		status_failed: "Failed",
		status_stopped: "Stopped",
		status_done: "Done",
		sentBack: (note: string) => `Sent back: ${note}`,
		note: (note: string) => `Your note: ${note}`,
		requirements: "Requirements",
		checkedBy: (check: string) => `Check: ${check}`,
		ruledOut: (items: string) => `Ruled out: ${items}`,
		reviewLevel: (level: string) => `Reviewers: the model of level ${level}`,
		milestones: "Milestones",
		noPlan: "No plan yet.",
		milestoneDone: "passed",
		milestoneNow: "in progress",
		milestoneChecking: "in review",
		/** The current one of a project that is blocked, failed or stopped. */
		milestoneHalted: "not finished",
		milestoneNext: "waiting",
		covers: (ids: string) => `Covers ${ids}`,
		round: (number: number, of: number) => `Round ${number} of ${of}`,
		noVerdicts: "Cut short, without verdicts.",
		pass: "pass",
		fail: "fail",
		workers: "Workers",
		noteLabel: "Note to the agent",
		approve: "Approve",
		sendBack: "Send back",
		stop: "Stop",
		resume: "Resume",
		wrongStatus: "The project has moved on. Look at it again.",
		changed: "The request changed while you read it. Read it again.",
		noteNeeded: "Say what should change.",
		noSession: "This project is in no session here.",
		mayNotSend: "You may not write to this session's agent.",
	},
});

/** The cards of a project that waits for a person. */
export const cardMessages = teamworkPlugin.messages(
	{
		en: {
			title: "Project to approve",
			proposed: "The agent proposed a project.",
			open: "Open the project",
			closed: "Only the card is closed. You decide in the project.",
			gone: "This project can't be reached any more.",
			haltTitle: "Project needs you",
			halted: (status: "blocked" | "failed") =>
				({ blocked: "A project is blocked and waits for you.", failed: "A project failed and waits for you." })[
					status
				],
		},
		vi: {
			title: "Dự án chờ duyệt",
			proposed: "Agent đã đề xuất một dự án.",
			open: "Mở dự án",
			closed: "Chỉ có thẻ được đóng. Bạn quyết định trong dự án.",
			gone: "Không còn truy cập được dự án này.",
			haltTitle: "Dự án cần bạn",
			halted: (status: "blocked" | "failed") =>
				({ blocked: "Một dự án bị chặn và đang chờ bạn.", failed: "Một dự án thất bại và đang chờ bạn." })[status],
		},
	},
	"card",
);
