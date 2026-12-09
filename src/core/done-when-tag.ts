// The tags a Done-when item starts with. `owner:` is the canonical owner tag; `James:` stays accepted as an alias
// because existing issues use it (#3294).

/** The tag words an item may start with, as a regex alternation: `test|cmd|owner|James|journey`. */
export const DONE_WHEN_TAG_WORDS = 'test|cmd|owner|James|journey';

/** True for the two spellings of the owner tag. */
export const isOwnerTag = (tag: string): boolean => tag === 'owner' || tag === 'James';
