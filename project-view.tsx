// A project beside the conversation: its request with the person's decision, its milestones with their gates, its workers.
import { Button, Card, Heading, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import { ErrorLine, type ThingViewProps, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useLayoutEffect, useRef, useState } from "react";
import type { ProjectKind } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./project.module.css";
import { current, type Milestone, type Project } from "./src/project.ts";

export const PROJECT_READ = ["project"] as const;

type Props = ThingViewProps<typeof ProjectKind, typeof PROJECT_READ>;

export function ProjectScreen({ held }: Props) {
	const { project } = held.data;
	const { t } = useMessages(messages);
	const { request } = project;
	const state = useRef<HTMLParagraphElement>(null);
	return (
		<Stack className={styles.view} gap="large" data-teamwork-status={project.status}>
			<Stack gap="xSmall">
				<Text ref={state} tabIndex={-1}>
					{t(`status_${project.status}`)}
				</Text>
				{project.reason === null ? null : <Text>{project.reason}</Text>}
				{project.note === null ? null : (
					<Text>{t(project.status === "draft" ? "sentBack" : "note", project.note)}</Text>
				)}
			</Stack>
			<Decision held={held} onGone={() => state.current?.focus()} />
			{project.status === "draft" ? null : <Milestones project={project} />}
			<Text>{request.objective}</Text>
			<Stack gap="small">
				<Heading level={2} size={6}>
					{t("requirements")}
				</Heading>
				{request.requirements.map(({ id, text, check }) => (
					<Stack gap="xSmall" key={id}>
						<Text>{`${id}: ${text}`}</Text>
						<Text color="secondary">{t("checkedBy", check)}</Text>
					</Stack>
				))}
				{request.ruledOut.length === 0 ? null : <Text>{t("ruledOut", request.ruledOut.join(", "))}</Text>}
				{request.level === undefined ? null : <Text>{t("reviewLevel", request.level)}</Text>}
			</Stack>
			{project.workers.length === 0 ? null : (
				<Stack gap="small">
					<Heading level={2} size={6}>
						{t("workers")}
					</Heading>
					{project.workers.map(({ name, paths }) => (
						<Text key={name}>{`${name}: ${paths.join(", ")}`}</Text>
					))}
				</Stack>
			)}
		</Stack>
	);
}

function Milestones({ project }: { readonly project: Project }) {
	const { t } = useMessages(messages);
	const now = current(project)?.id;
	// The current one is the first that is not done.
	const shown = [...project.milestones.filter(({ done }) => !done), ...project.milestones.filter(({ done }) => done)];
	const state = ({ id, done }: Milestone) => {
		if (done) return t("milestoneDone");
		if (id !== now) return t("milestoneNext");
		if (project.status !== "running") return t("milestoneHalted");
		return project.open === null ? t("milestoneNow") : t("milestoneChecking");
	};
	return (
		<Stack gap="small">
			<Heading level={2} size={6}>
				{t("milestones")}
			</Heading>
			{project.milestones.length === 0 ? <Text>{t("noPlan")}</Text> : null}
			{shown.map((milestone) => (
				<Card data-teamwork-milestone={milestone.id} key={milestone.id}>
					<Stack gap="xSmall">
						<Text>{`${milestone.id} ${milestone.title} · ${state(milestone)}`}</Text>
						<Text color="secondary">{milestone.goal}</Text>
						<Text color="secondary">{t("covers", milestone.requirements.join(", "))}</Text>
						{milestone.rounds.map((round, index) => (
							<Stack gap="xSmall" key={round.run}>
								<Text>{t("round", index + 1, milestone.allowed)}</Text>
								{round.verdicts.length === 0 ? <Text>{t("noVerdicts")}</Text> : null}
								{round.verdicts.map(({ gate, pass, summary }) => (
									<Text key={gate}>{`${gate}: ${pass ? t("pass") : t("fail")}. ${summary}`}</Text>
								))}
							</Stack>
						))}
					</Stack>
				</Card>
			))}
		</Stack>
	);
}

/** After a change of what the buttons offer, a second press of a double one may still come: it was meant for before. */
const CALM_MS = 800;

/** Whether a press comes too soon after `offer` changed on the page, or first showed. Nothing shows it. */
function useTooSoon(offer: string) {
	const changed = useRef(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the time of each change of the offer
	useLayoutEffect(() => {
		changed.current = performance.now();
	}, [offer]);
	return (event: { readonly timeStamp: number }) => event.timeStamp - changed.current < CALM_MS;
}

/** What the person may decide now; nothing for a reader, or once the project is done. */
function Decision({ held, onGone }: Pick<Props, "held"> & { readonly onGone: () => void }) {
	const { status, revision } = held.data.project;
	const decide = held.can.decide;
	const action = useAction(held);
	const { t } = useMessages(messages);
	const [note, setNote] = useState("");
	const pressed = useRef<HTMLElement>(null);
	const tooSoon = useTooSoon(status);
	// Stop is of no revision: it works however often the agent changes the project.
	const unread = useTooSoon(String(revision));
	/** When a press was last taken: Stop leaves a stopped project's buttons as they are, so nothing else marks it. */
	const taken = useRef(Number.NEGATIVE_INFINITY);
	// A pressed button that is gone takes the keyboard's place with it.
	useLayoutEffect(() => {
		if (pressed.current === null || pressed.current.isConnected) return;
		pressed.current = null;
		if (document.activeElement === document.body) onGone();
	});
	if (decide === undefined || status === "done") return null;
	const run = async (step: Parameters<typeof action.run>[0], keepNote = false) => {
		if ((await action.run(step))?.kind === "done" && !keepNote) setNote("");
	};
	const steps = {
		approve: () => run((ctx) => decide.approve(note.trim() === "" ? { revision } : { revision, note }, ctx)),
		sendBack: () => run((ctx) => decide.sendBack({ revision, note }, ctx)),
		// Of a stopped project it tells nobody: the note is still to be sent.
		stop: () => run((ctx) => decide.stop({ note }, ctx), status === "stopped"),
		resume: () => run((ctx) => decide.resume({ note }, ctx)),
	};
	const offered: (keyof typeof steps)[] =
		status === "draft"
			? ["approve", "sendBack"]
			: status === "running"
				? ["stop"]
				: status === "failed"
					? ["resume"]
					: ["resume", "stop"];
	return (
		<Stack align="stretch" className={styles.decision} gap="small">
			<TextArea
				aria-label={t("noteLabel")}
				maxLength={4_000}
				onValueChange={(value: string) => setNote(value)}
				placeholder={t("noteLabel")}
				value={note}
			/>
			<Stack direction="row" gap="small" style={{ alignSelf: "stretch" }}>
				{offered.map((step, index) => (
					<Button
						// At the other end from what starts work: neither ever takes the other's place.
						className={step === "stop" ? styles.stop : undefined}
						data-teamwork-step={step}
						hierarchy={index === 0 && step !== "stop" ? "primary" : "secondary"}
						key={step}
						onClick={(event) => {
							if (tooSoon(event) || (step !== "stop" && unread(event))) return;
							if (event.timeStamp - taken.current < CALM_MS) return;
							taken.current = event.timeStamp;
							pressed.current = event.currentTarget;
							void steps[step]();
						}}
						pending={action.pending}
					>
						{t(step)}
					</Button>
				))}
			</Stack>
			<ErrorLine text={action.error} />
		</Stack>
	);
}
