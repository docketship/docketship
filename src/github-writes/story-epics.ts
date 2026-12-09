// Story #4312: the epic each hub filer files its stories under. A filer finds its epic by this exact title (`ensureEpic`) and creates one, labelled
// `epic` and `thread-filed`, only when no open epic with the title has room for another sub-issue (#4597). The self-heal title is the open epic #3858's own.
import type { EpicSpec } from './story-file.js'

export const SELF_HEAL_EPIC: EpicSpec = {
  title: 'EPIC: Self-heal defects: a repeat hub repair gets its code fix, so the repair stops firing',
  outcome: 'A repair the hub makes again and again gets a defect story, so its cause is fixed and the repair stops firing.',
  doneWhen: '- test: a repair that fired three times in a day has a closed story whose fix stops it',
}

export const FLAGGED_CARDS_EPIC: EpicSpec = {
  title: 'EPIC: Flagged cards: a needs card the owner flags as rendered wrong gets its generator fixed',
  outcome: 'A needs card the owner flags as rendered wrong reaches a story that names the source field or generator step behind it.',
  doneWhen: '- test: each flagged card has a story whose fix re-renders the card without the defect',
}

export const REVIEW_FOLLOW_UPS_EPIC: EpicSpec = {
  title: 'EPIC: Review follow-ups: a review item the owner wants tracked becomes a story',
  outcome: 'A review item the owner picks for a separate story reaches the tracker under an epic instead of as an orphan issue.',
  doneWhen: '- test: a follow-up filed from a review item has a parent epic and a Related section',
}

export const VERIFY_REGRESSIONS_EPIC: EpicSpec = {
  title: 'EPIC: Verify regressions: a feature the daily verify finds broken gets a fix',
  outcome: 'A feature that fails the daily verify run has a story that restores it.',
  doneWhen: '- test: each regression story closes with the feature passing its next daily verify',
}

export const RECURRING_STORIES_EPIC: EpicSpec = {
  title: 'EPIC: Recurring stories: a repo file schedules work and the hub files each due story',
  outcome: 'A story a repo file schedules with a recurring entry is filed under one epic when it falls due, with a Related section.',
  doneWhen: '- test: each story a recurring entry files has the epic as its parent and a Related section',
}
