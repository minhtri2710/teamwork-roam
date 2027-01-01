# Changelog

## [Unreleased]

- Fixed: reviewers couldn't run a whole test suite or build where the Heavy lane plugin holds those back from `bash`. They
  get the lane's `run` now, and nothing else more.
- New: a reviewer that can't judge because a command was refused says so. Unless another
  reviewer objects, the submission then ends without a verdict, at no cost in rounds, instead of counting as failed work.
- Fixed: the card of a project that waits for approval showed the goal also to people who could no longer open the
  session, as after it was made Private. The card takes it from the project now, for who may read that; the Inbox's list
  and what is made from it say only that a project was proposed. Cards from before hide it too, while this version runs.
- New: a project that is blocked or failed also comes as a card in the conversation and the Inbox, in English and
  Vietnamese, with **Open the project**. It says only which of the two it is, decides nothing, and closes once the
  project is resumed, stopped or removed.
- Fixed: a project that changed twice in quick succession could cut off the closing of its card. It was closed right
  after, but Pi logged an error.
- New: a project that waits for approval also comes as a card in the conversation and the Inbox, in English and
  Vietnamese, with its goal and **Open the project**. It can't approve, and closes once the project is decided, changed
  or removed.
- An approved project shows its milestones, with what the reviewers said, before its request: the current one first, the
  passed ones last.
- The note's field is as wide as the page.
- The keyboard goes on from the project's state when the button pressed is gone, as after **Approve**.
- A double press on **Approve** or **Resume** no longer stops the project, nor one on **Stop** resumes it: Stop has a
  place of its own, and for 0.8 seconds after the buttons changed they take no press. Stop works however often the
  agent changes the project.
- **Stop** of a project that is stopped already changes nothing and tells the agent nothing, whoever presses it: the
  agent hears of a stop once, and **Resume** works right after it. What still works of the project is ended all the same.
- The current milestone of a blocked, failed or stopped project says "not finished", no longer "in progress".
- On a touch screen the buttons are at least 44 pixels high.
- New: a request can name a level (easy, medium, hard) for its reviewers. Their model comes from the Utils plugin's
  levels at each submission; without one they run on the session agent's model, as before.
- Going back to an older version: once that meets one project saved by this one, it refuses all projects, new ones too.
  Nothing is lost: install this version again and they work.
- Fixed: `npm run link` made links that lead nowhere when Pi Roam is not installed; it says so now.
- Fixed: a project that lives above a session guided and guarded every session below it, and a decision on it went to
  whichever session it was opened from. A project belongs to the session it lives in alone.
- Fixed: a decision the session's agent could not be told of stayed saved, so the project ran without anyone working on
  it. It is taken back now, and the person can decide again. Closing the page meanwhile takes nothing back.
- Fixed: a submission that was stopped left its milestone in review for good, and its plan fixed.
- Fixed: after a stop and a resume, a restart let a submission from before the stop go on, with its verdicts. The agent
  submits again now; the project shows the old one as cut short.
- Fixed: a submission whose call had ended could open again after a stop, a resume and a restart, and pass the milestone
  with its old evidence. It stays cut short now, at no cost in rounds.
- Fixed: an update that changed what reviewers are told ended a review that was running. It goes on now.
- Fixed: `edit` and `write` let an owner into paths another owns through a link or in another project, let everyone
  into owned paths that can't be resolved, and refused a subagent the paths it owns in a second project.
- Fixed: owners in two projects whose paths overlap locked each other out. The one whose path is deeper has it now; of two
  with the same path, the first project's.
- Fixed: an approval, a send-back, a stop or a resume that a restart of Pi cut off before the agent was told never reached
  it, so an approved project ran without anyone working on it. The agent is told once Pi runs again, and only once.
- Fixed: a reviewer that kept being ended before it could answer was started again without end. After five the submission
  ends, which is no FAIL and costs no round, and the agent can submit again.
- Fixed: ruling out one shortcut made reviewers fail the work for others the person allowed.
- Fixed: a note typed before **Approve** was thrown away; the agent gets it now.
- Fixed: a stopped, blocked or failed project let everyone into its owners' paths at once, and its owners out of them,
  while they still worked. That holds now until each of them is done.
- Fixed: an owner's paths were taken from the folder of whoever wrote, so with a folder of its own its files were open to
  others and theirs closed. They start where the owner works now. While the session's agents aren't known, writes wait.
- Fixed: a reviewer that added requirements in words to its reply ended the submission with an error.
- **Stop** now ends the project's reviewers and the subagents that own its paths, also when you close the page
  meanwhile. Other subagents go on. A submission that is stopped ends its reviewers too. That holds until you resume
  the project: one that starts later, or goes on after a restart, is ended as well, and **Stop** can be chosen again.
- Fixed: an owner that also owns paths in a running project lost those of a blocked or failed one while it still worked.
- Fixed: a reviewer that Pi ended while a session opened again counted as an objection. It is started again now.
- What you decide stands in the chat in plain words, as "Approved: Greeter (3 requirements).", without the project's id.

## [0.1.0]

- First version: projects a person approves, milestones with independent reviewers, stop and resume, path ownership.
