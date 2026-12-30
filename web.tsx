import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { requestForm, StepsIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { ApprovalForm, ApprovalWords, HaltForm, HaltWords } from "./card.tsx";
import { ApprovalCard, HaltCard, ProjectKind, ProjectView } from "./contract.ts";
import { cardMessages, messages } from "./messages.ts";
import { PROJECT_READ, ProjectScreen } from "./project-view.tsx";

export default defineFacet((_host, self) => {
	// Once: Chord refuses a second contribution to the same registry.
	self.contribute(Translations, [...messages.translations, ...cardMessages.translations]);
	requestForm(self, ApprovalCard, ApprovalForm, { icon: StepsIcon, description: ApprovalWords });
	requestForm(self, HaltCard, HaltForm, { icon: StepsIcon, description: HaltWords });
	thingPage(self, ProjectKind, {
		title: messages.message("kindTitle"),
		icon: StepsIcon,
		views: [
			{
				id: ProjectView,
				title: messages.message("view"),
				area: "main",
				component: ProjectScreen,
				read: PROJECT_READ,
			},
		],
	});
});
