import { ownerName } from '../../src/core/owner.js'

// docketship#5038: what a click on a home item, or a panel's Discuss button, sends as a thread's first message, and what a hover says the click will do.

/** The two sentences that close every brief: where the values came from and what the thread does with them. */
function note(at: string): string {
  return `${ownerName()} opened this from the picker home and wants to talk it through. The values above were shown on the picker home at ${at}. Check whether they are right and explain what produced them.`
}

/** The first message of a thread started from one home item: the item and its values on the first line, then when the home showed them. `shown` is the item's text as the home drew it. */
export function itemBrief(subject: string, shown: string, at: string): string {
  return `${subject}: ${shown}\n\n${note(at)}`
}

/** The first message of a thread started from a panel's Discuss button: the panel's name on the first line, then everything the panel showed. */
export function panelBrief(panel: string, shown: string, at: string): string {
  return `${panel} panel\n${shown}\n\n${note(at)}`
}

/** The hover text of a home item: a story's thread opens when the item has one, otherwise the click starts a thread. `story` is the story's `#N`. */
export function hoverText(thread: { story: string } | null): string {
  return thread === null ? 'starts a thread' : `opens story ${thread.story}'s thread`
}
