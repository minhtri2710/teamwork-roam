# Teamwork

For larger work that must be right. The agent writes down what you want, you approve it, and the work runs in
milestones that independent reviewers must pass. It uses Pi Roam's own subagents.

A port of [pi-teamwork](https://github.com/minhtri2710/pi-teamwork), a Pi CLI extension.

## Use

1. In a session, ask for it: "Run this as a teamwork project: ...". The agent agrees on the goal with you, then opens a
   **project** beside the conversation: an objective, and requirements, each with how it is checked.
2. Read it and choose **Approve**, with a note if you like, or write what to change and choose **Send back**. No work starts before you approve, and no
   agent can approve. A project that waits for you also comes as a card in the conversation and in your Inbox, with its
   goal and **Open the project**. Nothing on the card decides.
3. The agent plans milestones and works on them, with subagents where that helps. For each milestone it submits
   evidence, and the plugin starts the reviewers itself:

   | Kind of project | Reviewers |
   | --- | --- |
   | general | critic, challenger, auditor |
   | review (of a document) | critic, auditor |
   | math (a proof) | verifier, critic, auditor |

   After the last milestone, a Success Auditor also checks every requirement.
4. One objection sends the milestone back. After three failed rounds the project is **blocked** until you choose
   **Resume**, which gives three more. You can **Stop** a project and resume it later. A project that is blocked, or that
   the agent gave up as failed, also comes as a card in the conversation and in your Inbox. It says only that, not which
   project or why, and **Open the project** leads there.

To put the reviewers on another model, ask for a level in the request: `easy`, `medium` or `hard`, as set in Beowulf's
Utils plugin. You see it in the project before you approve, and the agent can't change it after. Its model is looked up
at each submission. Without Utils, when it doesn't answer, or when the level has no model the session may use,
reviewers run on the session agent's model, and the agent is told so.

The project shows its status, milestones, each reviewer's verdict and who owns which paths. It survives a restart: a
decision that one cut off reaches the agent once Pi runs again, unless the project changed since, and a
review that was cut off starts its unfinished reviewers again. A reviewer that is ended five times before it can answer
ends the submission: that is no FAIL and costs no round, and the agent can submit again.

## Limits

- The card of a blocked or failed project closes once you resume or stop it, or it is removed. What follows on the
  session's worker and **Decline** holds for it too. One that no person closed, as when its 30 days ended, the session was
  archived or an agent took it back, comes again once the session starts or ends a run, at most once each time.
- The card closes once its project is approved, sent back, changed or removed; a new proposal brings a new one. The
  session's worker closes it, and only when it knows of that: while the session's agents can't read a project, its card
  stays, also when you have decided. When a project is removed while the session sleeps, the card says it can't be
  reached until the session runs again. **Decline** in the Inbox's own menu closes the card only, and so does the end
  of its 30 days. A card for approval that closed as its session was archived doesn't come again once that is restored:
  the project waits on its own page.
- When an approval or a send-back could not be told to the agent and was taken back, the project waits again, without a
  card. A project that waited before this version has none either.
- After going back to a version without the card, an open card stays in the Inbox, where it can't be answered or
  declined; the project is decided on its own page. Back in this version the card works again. The same holds for a
  version whose card still kept the goal in Pi's request; it can't raise a new one either. A version that has only the
  card for approval closes that of a blocked or failed project; back in this version a new one comes.
- Pi shows a request also to people who were asked and can't open the session any more. So the card for approval holds
  only which project it is; the goal on it comes from the project, for who may read that. Cards from before hide
  the goal from others only while this version runs: it stays in Pi's data until the session is removed, and with the
  plugin off or an older version back Pi sends it again to everyone who was asked. Cards raised by this version stay
  clean.
- Reviewers are told to change nothing, but they can run commands, so nothing stops a command that changes files.
- Reviewers get `read`, `bash`, code mode and, where the Heavy lane plugin is installed, its `run`, for whole test suites
  and builds that it holds back from `bash`. They take turns there, so a submission may wait long. Pi gives a subagent
  all of a plugin's tools or none, so they see the lane's `make`, `config` and `switch` too, but a call is refused.
- When a command that a reviewer needs is refused, or a person stops it, the reviewer answers that it was blocked. The
  submission then ends without a verdict: the milestone doesn't pass, and it costs no round. If another reviewer objects,
  the round fails by that as ever, and says who was blocked. Whether a command was
  refused or failed is the reviewer's word.
- While subagents own paths, `edit` and `write` are refused outside them. Shell commands are not checked.
  Where owners in two projects overlap, the deeper path counts; for the same path, the first project.
- **Stop** ends the project's reviewers and the subagents that own its paths, also one that starts later or goes on after
  a restart, until you choose **Resume**. The plugin knows no other helper of the project: the agent is told to stop
  those. You can choose **Stop** again: it ends those of them that still work, but changes nothing on the project and
  tells the agent nothing. A note you typed stays in its field.
- The end takes a moment: a command or an edit that already runs can still finish, and a late subagent can take a step
  before the session has heard of the stop. If the agent can't be told of the stop, the project goes on, but subagents
  may have ended by then.
- A subagent whose name also owns paths in a project you didn't stop goes on: the plugin can't tell which of the two it
  works for, and ending it could end the other's work. Stop it yourself if it works for the stopped one.
- When a project is blocked or fails, its owners that still work are held to their paths, and others kept out, until
  they are done.
- Paths are free at once, also while their owner still works, when the milestone passes, when the agent sets other
  owners, and when the project is removed.
- Each round starts two to four reviewers. They use the session agent's model, unless the request names a level.
- Projects work in sessions with code mode and subagents on.

## What differs from the original

- The session's main agent runs the project. There is no separate orchestrator process.
- One-off jobs without a project are left to Pi Roam's subagents.
- Left out: tournaments, model fallbacks, nudges to an idle orchestrator, archiving, and the `request.md`, `plan.md`
  and `progress.md` files (the project holds them).

## Develop

```sh
npm install --ignore-scripts
npm run link   # links the Pi Roam installed on this machine; again after each npm install
npm run check
npm test
```

The page tests need Chrome or Chromium; `CHROMIUM_BIN` names one they do not find by themselves.

`LANE_ROAM=<checkout of lane-roam> npm test` runs `test/lane.test.ts` and `test/e2e.test.ts` beside that plugin; unset, they run where there is none.
