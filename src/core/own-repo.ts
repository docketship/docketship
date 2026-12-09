// docketship#3339: the repo docketship files its own issues in: the Flag button, a heal escalation, an error-fix or review thread, the page's own-repo lookup. It is `docketship/docketship`
// until the config lists a rename (`repoAliases`), then the renamed slug. A function, not a constant: the aliases load after the modules do.
import { aliasSubject } from './repo-alias.js'

const OWN_REPO = 'docketship/docketship'

/** The slug of docketship's own development repo as this process knows it. */
export const ownRepo = (): string => aliasSubject(OWN_REPO)
