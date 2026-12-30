// The cards of a project that waits for approval, or is blocked or failed: Pi draws the request around it, in the
// conversation and in the Inbox. It only leads to the project, where the person reads the whole request and decides.
import { Button, Text } from "@earendil-works/elanor-react";
import type { Static } from "@earendil-works/pi-roam/v1";
import { navigate, type RequestFormProps, useLinks, useMessages, useThing } from "@earendil-works/pi-roam/v1/web";
import { useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { type HaltCard, type ProjectId, ProjectKind } from "./contract.ts";
import { cardMessages } from "./messages.ts";
import styles from "./project.module.css";

type Props = RequestFormProps<{ readonly project: ProjectId }, Record<string, never>>;
const NOTHING = [] as const;

export function HaltWords({ input: { status } }: { readonly input: Static<typeof HaltCard.input> }) {
	const { t } = useMessages(cardMessages);
	return <>{t("halted", status)}</>;
}

export function ProjectCardForm({ input: { project }, workspace, status }: Props) {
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
