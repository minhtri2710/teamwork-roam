// The card of a project that waits for approval: Pi draws the request around it, in the conversation and in the Inbox. It
// shows the goal to who may read the project, and leads there, where the person reads the whole request and decides.
import { Button, Stack, Text } from "@earendil-works/elanor-react";
import type { Static } from "@earendil-works/pi-roam/v1";
import { navigate, type RequestFormProps, useLinks, useMessages, useThing } from "@earendil-works/pi-roam/v1/web";
import { useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ApprovalCard, type HaltCard, ProjectKind } from "./contract.ts";
import { cardMessages } from "./messages.ts";
import styles from "./project.module.css";

type Props = RequestFormProps<Static<typeof ApprovalCard.input>, Static<typeof ApprovalCard.answer>>;
const READ = ["project"] as const;
const NOTHING = [] as const;
/** How much of a long goal the card shows; the project has all of it. */
const GOAL_MAX = 300;

export function ApprovalWords() {
	const { t } = useMessages(cardMessages);
	return <>{t("proposed")}</>;
}

export function ApprovalForm({ input: { project }, workspace, status }: Props) {
	const { t } = useMessages(cardMessages);
	const hold = useThing(ProjectKind, workspace, status === "open" ? project : undefined, READ);
	const side = useSessionSide();
	const links = useLinks();
	if (status === "declined") return <Text color="secondary">{t("closed")}</Text>;
	if (status !== "open") return null;
	// Removed while the session's worker was away, which closes the card once it runs again.
	if (hold.kind === "unavailable") return <Text>{t("gone")}</Text>;
	// The goal comes above the button: drawn before it, the button would move under the pointer.
	if (hold.kind === "loading") return null;
	const signs = hold.kind === "ready" ? [...(hold.held.data.project?.request.objective ?? "")] : [];
	const open = () =>
		side === undefined ? navigate(links.href({ kind: "thing", workspace, thing: project })) : side.open(project);
	return (
		<Stack align="start" className={styles.card} data-teamwork-card="" gap="small">
			{signs.length === 0 ? null : (
				<Text>{signs.length > GOAL_MAX ? `${signs.slice(0, GOAL_MAX - 1).join("")}…` : signs.join("")}</Text>
			)}
			<Button onClick={open}>{t("open")}</Button>
		</Stack>
	);
}

/** The card of a project that is blocked or failed: it leads there too, and shows nothing of it. */
export function HaltWords({ input: { status } }: { readonly input: Static<typeof HaltCard.input> }) {
	const { t } = useMessages(cardMessages);
	return <>{t("halted", status)}</>;
}

export function HaltForm({
	input: { project },
	workspace,
	status,
}: RequestFormProps<Static<typeof HaltCard.input>, Static<typeof HaltCard.answer>>) {
	const { t } = useMessages(cardMessages);
	const hold = useThing(ProjectKind, workspace, status === "open" ? project : undefined, NOTHING);
	const side = useSessionSide();
	const links = useLinks();
	if (status === "declined") return <Text color="secondary">{t("closed")}</Text>;
	if (status !== "open") return null;
	// Removed while the session's worker was away, which closes the card once it runs again.
	if (hold.kind === "unavailable") return <Text>{t("gone")}</Text>;
	const open = () =>
		side === undefined ? navigate(links.href({ kind: "thing", workspace, thing: project })) : side.open(project);
	return (
		<div className={styles.card} data-teamwork-card="">
			<Button onClick={open}>{t("open")}</Button>
		</div>
	);
}
