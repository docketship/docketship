/** #413: the file a row's downloaded log is saved as. `subject` is the row's key; a story or epic key loses its `story:` or `epic:` prefix (the log subject is `owner/repo#N`). Every run of characters other than letters and digits becomes one `-`, so `story:acme/app#413` gives `row-log-acme-app-413.txt` and `pr:acme/app#5` gives `row-log-pr-acme-app-5.txt`. */
export function rowLogFileName(subject: string): string {
  const id = subject.replace(/^(story|epic):/, '')
  return `row-log-${id.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '')}.txt`
}
