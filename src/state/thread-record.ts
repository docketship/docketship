// TEAM-3 (#44): a thread started from a story, epic or PR row publishes a record naming the thread's owner into the shared state store (sqlite,
// docketship#961). Another person's bridge reads the records, so its row can say whose thread is on the story. The bridge that published a record
// deletes it when the thread is gone. Only the owner's login and the thread id travel; the thread's content stays on the owner's machine.
// Earlier versions posted a visible comment on the issue; this bridge deletes the comments it still holds a record of, and posts none.

/** The store set that holds one record per owner and subject. */
export const THREAD_RECORDS_SET = 'thread-records'

