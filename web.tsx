import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { StepsIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { ProjectKind, ProjectView } from "./contract.ts";
import { messages } from "./messages.ts";
import { PROJECT_READ, ProjectScreen } from "./project-view.tsx";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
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
