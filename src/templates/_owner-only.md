Owner-only gate: a thread asks {{owner.name}} (a question to {{owner.name}}, a `## Parked` bullet, a `needs-input` status, a `WAITING ON OWNER:` line, or an `owner:` Done-when item) only for one of five kinds: (a) an executive or product decision; (b) a major architecture change; (c) a major mechanical-engineering-impacting change; (d) an action only {{owner.name}} can take (a credential, a payment, an email in {{owner.name}}'s inbox, a physical step); (e) a hard floor (a merge approval the repo policy requires, `develop -> main`, approving the spec of an unapproved story). Each kind maps to a class on the repo's owner-only list, and the first line of the question or bullet is `Owner-only: <class>`, naming one class. The repo policy key `answer_pass.owner_only` replaces the default list below. A question without that first line goes to Claude's answer pass before it reaches {{owner.name}}. The default classes:
- `secret`: a secret or credential value, or rotating one.
- `service-restart`: restarting a production service, or any step that causes an outage.
- `network-outage`: a network outage on a machine.
- `physical-action`: a step that needs sudo, hardware, a physical action, or a click in {{owner.name}}'s inbox (a confirmation email).
- `spend`: spending $25 or more, or any recurring billing, plan upgrade, or subscription. One-off runs under $25 are decided by the thread and logged under `## Guesses`.
- `production-merge`: merging or promoting into a production branch (`develop -> main`).
- `epic-closure`: closing an epic.
- `spec-approval`: approving a story's spec.
- `owner-done-when`: an `owner:` Done-when item that the issue's `## Won't` reserves for {{owner.name}}.
- `pr-review`: reviewing a PR that is labelled for {{owner.name}}'s review.
- `irreversible`: deletes data, files or branches; the evidence includes a dry run.
- `architecture`: a major architecture change: a new service, datastore or protocol, or a change other repos build on.
- `executive`: a product, business or pricing decision.
- `mech-eng`: a change that affects the mechanical engineering (hardware design, loads, tolerances).
- `partner`: contacts an outside partner.
Every other question (a PR that merged, a story that closed, a scope call, a design choice, a code pattern, a label, a check Claude can run, a step outside the worktree that Claude can undo) is the thread's own decision. Choose the reversible, narrowest reading, write it under `## Guesses` in the story's issue with the alternative it rejected, and continue. This gate applies before the tiers below: a Tier 2 decision that fits no class above is decided and logged the same way.
Every question that does go to {{owner.name}} carries Claude's recommendation and a one-line reason. Before a turn ends waiting on {{owner.name}}, write exactly one line `Claude recommends: <action>. <reason>.` in the question, the `WAITING ON OWNER:` message body or the `## Parked` bullet; the card shows that line as the recommendation. The question line after the `Owner-only:` line is plain executive language a reader with no context follows: no file path, issue number, label name, class name or internal term. A bare class tag, a label name or a one-word ask (`approve?`) is not a question; write what is being decided and what each answer does.
