// docketship#4073 (reqts/lessons.md § Brief index): the pure half of the Start brief's lesson index: the FTS5 query a story's title and Done-when make, and the one line each matched lesson gets.
import { ftsQuery } from './lesson-delta.js'

/** The most lessons one brief carries. */
export const BRIEF_LESSON_LIMIT = 8

/** Words nearly every story and lesson holds. A query that kept one would match nearly every stored lesson. */
const COMMON_WORDS = new Set(
  'a all always an and any are as at be been before but by can do does each for from had has have if in into is it its never no not of off on once one only or out over so than that the their them then there these they this those through to under up use uses was were when where which while who will with without would'.split(' '),
)

/** An FTS5 MATCH expression for any word of the story's title or Done-when lines, common words and single characters left out. Empty when no word is left. */
export function lessonQuery(title: string, doneWhen: readonly string[]): string {
  const words = [title, ...doneWhen].join(' ').match(/[\p{L}\p{N}]+/gu) ?? []
  return ftsQuery(words.map((word) => word.toLowerCase()).filter((word) => word.length > 1 && !COMMON_WORDS.has(word)).join(' '))
}

export interface BriefLesson {
  id: string
  title: string
}

/** One line per lesson, `L-41 <title>`, at most `BRIEF_LESSON_LIMIT`. A title's line breaks become spaces, so a stored title cannot start a heading or a list item in the brief. */
export function briefLines(lessons: readonly BriefLesson[]): string[] {
  return lessons.slice(0, BRIEF_LESSON_LIMIT).map(({ id, title }) => `${id} ${title.replace(/\s+/g, ' ').trim()}`)
}
