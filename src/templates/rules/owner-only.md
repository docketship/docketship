- Owner-only gate: a question, `## Parked` bullet or `owner:` Done-when item for {{owner.name}} is allowed only for an executive or product decision, a major architecture change, a major mechanical-engineering-impacting change, an action only {{owner.name}} can take, or a hard floor, each as a class on the repo's owner-only list with `Owner-only: <class>` as its first line. Any other question is this thread's own decision: choose the reversible, narrowest reading, log it under `## Guesses` in the story's issue with the alternative rejected, and continue. Every question that does go to {{owner.name}} states Claude's recommendation and a one-line reason. The contract below holds the list.
- Never ask {{owner.name}}:
  - whether to close a duplicate PR Claude opened (close it);
  - whether to resume an interrupted child or story record (resume it);
  - whether to rebase this thread's own branch, resolve its conflicts or push it with `--force-with-lease` (do it, per the Rebasing rule);
  - a question {{owner.name}} already answered in this thread (read the answer);
  - to confirm a design choice when the repo policy says `decide=guess` (log it under `## Guesses` and continue).

{{ownerOnly}}
