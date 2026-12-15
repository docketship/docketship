// The tags a Done-when item starts with. `owner:` is the canonical owner tag; `James:` stays accepted as an alias
// because existing issues use it (#3294). `the owner:` is how migrated stories wrote it (docketship#233).

/** The tag words an item may start with, as a regex alternation: `test|cmd|owner|the owner|James|journey`. */
export const DONE_WHEN_TAG_WORDS = 'test|cmd|owner|the owner|James|journey';

/** True for the spellings of the owner tag. */
export const isOwnerTag = (tag: string): boolean => tag === 'owner' || tag === 'the owner' || tag === 'James';
