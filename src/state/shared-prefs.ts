// docketship#1030 (Design 7 of the retired GitHub-sync spec): the bridge's prefs, including `repos:disabled`, live in the shared state store, so every bridge has the same enabled repos and Settings.
/** The shared set and change log the bridges' prefs live in; the hub's `prefs` service writes the same ones (docketship#2359). */
export const PREFS_SET = 'prefs'
export const PREFS_LOG = 'prefs:changes'
export const PREFS_LOG_MAX_LEN = 1000
/** #896: the page cache lives in the browser's localStorage; it is never stored. */
export const DROPPED_KEY = 'picker:cache'
