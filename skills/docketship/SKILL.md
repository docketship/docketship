---
name: docketship
description: Use docketship to file stories and epics on GitHub, write and lint Done-when checks, configure .github/docketship.yml repo policy and stakeholder approvals, or inspect docketship status and holds. Invoke whenever the user asks to file a story/issue, break down a feature into stories/epics, configure docketship policy, or run docketship CLI commands.
---

# Docketship

Docketship reads GitHub issues and pull requests, hands a story to one coding-agent thread, checks the story's `## Done when` items on the pull request, and merges work that repo policy approves. A story is a GitHub issue. An epic is an issue that groups stories. This skill covers three jobs: filing stories, setting repo policy, and the day-to-day CLI.

Every command below runs as `docketship <command>`. Run `docketship doctor` first if a command is missing or fails to reach GitHub.

## 1. File a story or an epic

### Rules

- File with `docketship story file`. `gh issue create --parent` does not exist and does not link the story to its epic.
- One story is one branch and one pull request. If the work needs two pull requests, file two stories.
- The first line of the body is one plain sentence a reader with no context understands: what the story changes and why it matters. Write it before any section.
- Lint the body before filing. Filing a body that fails the lint wastes a thread.

### Story skeleton

```markdown
<One plain sentence: what this story changes and why it matters.>

## Done when

- `test:` <a test that fails first, at the HTTP or CLI boundary, and names the observable it asserts>
- `cmd:` `<a command that exits 0>` prints <the output it must print>
- `owner:` <only a check the owner alone can make, with the URL or file to open>
- `journey:` <feature>/<name>

## Won't

- <a nearby thing this story leaves out>

## Related

- #<n>: <assumption both stories share>. agrees | conflicts: <how, and how it resolves>
- none found: <the search you ran>

blocked by: <a story that must merge first, or delete this line>

Epic: <owner/repo>#<epic number>
```

`docketship body-template <owner/repo> story` prints the skeleton for a repo (the repo's own issue template wins over the shipped one). `docketship body-template <owner/repo> epic` prints the epic skeleton.

### Done-when tags

| Tag | Write it when | What happens |
| --- | --- | --- |
| `test:` | A test can prove the story. | The thread writes the test first and watches it fail. `done-check` does not run it. |
| `cmd:` | A command can prove the story. | `done-check` runs the command at the pull request's head commit. It must exit 0, or the `N` in a trailing `exits N` inside the backticks. |
| `owner:` | Only the owner can check it: a secret, a restart, spend, a production merge, a spec approval. | A person checks it. Claude never writes an `owner:` item for a check Claude can run. |
| `journey:` | A user-visible flow has a feature file in the repo's journeys directory. | The journey runner plays the `<feature>/<name>` flow. |

Rules for a `cmd:` item:

- Put the command in backticks right after the tag.
- The command runs at the repo root in its own shell, so a `cd` does not carry to a second command.
- No command may change cloud infrastructure (`pulumi up`, `terraform apply`, a mutating `aws` call). That check is an `owner:` item.
- Take every number, path and output in an item from a command you ran in the target repo. A threshold nobody measured gets rewritten by the thread that cannot meet it.

### Lint, then file

```bash
docketship done-check --lint body.md
docketship story file <owner/repo> --parent <epic number> --title "<title>" --body-file body.md
```

`--lint` runs no command. It prints one finding per rule a `cmd:` item breaks and exits 1 when it prints a finding, 0 after `0 findings`, and 2 when it cannot read the file. It does not read `test:`, `owner:` or `journey:` items, so read those yourself.

Before filing, look for overlap: `docketship story related <owner/repo> <N>` prints candidate related stories. Fill `## Related` from its output. A `conflicts` line names how the two stories resolve.

### Labels and approval

- Apply labels at filing time as repo policy requires. Read `docketship policy <owner/repo> --scope story` (section 2) first: its `approval_labels` and `holds` fields name the labels that start or hold a story.
- A story waits for a person when it carries an `approved`-style label the policy requires and the label is missing, or when an `approvals:` gate matches it (section 2). Do not add an approval label for the user. Approval is the user's decision.
- A repo with `autostart` set picks up unlabeled low-risk stories on its own. Check the policy before assuming a story waits.

### Epics

An epic is an issue whose body lists its stories and the outcome that closes it. File stories with `--parent <epic number>` so docketship links them. Do not hand-edit the epic body to add a story; the link is the record.

## 2. Repo policy: `.github/docketship.yml`

Policy decides how much docketship does without a person. Each key takes the last layer that sets it: the package default, the workspace default config, the repo's entry in the registry, then `.github/docketship.yml` in the repo. The exception is `merge_hold`, where the repo file adds patterns to the lower layers and never removes one.

```yaml
risk: low
auto_merge: true
merge_window: 6h
merge_hold:
  hold: ['migration', 'breaking']
  hold_paths: ['infra/**', '.github/workflows/**']
  labels: ['needs-review']
approvals:
  - id: design
    when_hint: A change to a screen or a component a person sees
    when: { stage: pr, paths: ['src/page/**'] }
    reviewers: [ana, '@acme/design']
    nudge_after: 72h
  - id: security
    when: { stage: both, labels: ['risk/*'] }
    cleared_by: label:security-ok
journeys:
  features_dir: verify/features
  runner: sandbox
merge_batch:
  max: 4
checks:
  batch: [e2e]
```

| Key | Values | Effect |
| --- | --- | --- |
| `risk` | `low`, `some`, `high` | Only `low` can auto-merge. |
| `auto_merge` | `true`, `false` | With `risk: low`, a green pull request with no hold merges after `merge_window`. |
| `merge_window` | `0`, `<n>h`, `<n>d` | How long an auto-merge pull request waits after it opens. `0` merges as soon as checks pass. Default `6h`. |
| `merge_hold` | `hold`, `hold_paths`, `labels` | Holds a pull request or a finished story for a person. `hold` takes regular expressions matched, ignoring case, against the title, body and head branch. `hold_paths` takes globs matched against changed files. `labels` takes labels. |
| `approvals` | list of gates | Groups that must approve a story or pull request matching their labels or paths. See below. |
| `journeys` | `features_dir`, `runner`, `cmd` | Where the repo keeps journey features (default `verify/features`) and what runs them: `sandbox` (default) or `cmd` with its `cmd`. |
| `merge_batch` | `max`, `form_window`, `test_timeout` | On a base with no merge queue, merges due pull requests onto one candidate branch, runs the `checks.batch` checks once, and lands them in order. On only when `checks.batch` names a check too. |

A pull request always waits for a person, whatever `auto_merge` says, when it carries `needs-review`, matches a `merge_hold` entry, has `risk` above `low`, promotes `develop` into `main`, or has no CI checks.

### Approval gates

A gate names a group that must approve before a story starts or a pull request merges.

| Field | Meaning |
| --- | --- |
| `id` | Group name. Unique inside one layer. |
| `when_hint` | Text telling a person or agent when to tag the group. Not evaluated. |
| `when.stage` | `story`, `pr` or `both`. |
| `when.paths` | Changed-file globs. A story has no changed files, so a gate with only `paths` never matches a story. |
| `when.labels` | Exact labels, or a prefix ending in `/*`, matched in any case. |
| `reviewers` | GitHub logins or `@org/team` handles to tag. |
| `cleared_by` | `approval` (default: a pull request review approval, or the `approved` label on a story) or `label:<name>`. |
| `reviewer_labels` | Map from a login in `reviewers` to the label in `when.labels` that waits on it. A reply from that login on the pull request, or on the story it closes, removes that label and adds `needs-review` (reqts/approvals-reviewer-reply.md). |
| `nudge_after` | `<n>d` or `<n>h`. |
| `blocks_start`, `blocks_merge` | Default true for stage `story` or `both` (start) and `pr` or `both` (merge). |

`when` must set `paths`, `labels` or both. A repo file cannot weaken or replace a gate a lower layer holds under the same `id`.

When you file a story whose labels or subject match a gate's `when.labels` or `when_hint`, tag the gate's group in the story and tell the user which group must approve.

### Inspect the resolved policy

```bash
docketship policy <owner/repo>                  # every key, with the layer that set it
docketship policy <owner/repo> --scope story    # resolved risk, merge, holds, approval_labels, autostart for story work
```

Run the `--scope story` form before filing, and again when a story sits in a state you did not expect.

## 3. Day-to-day CLI

| Command | Use it to |
| --- | --- |
| `docketship done-check <owner/repo> <pr>` | Run a pull request's `cmd:` items at its head commit and post the `docketship/done-when` check. |
| `docketship done-check --lint <file>` | Lint a story body without running anything. |
| `docketship explain <subject>` | Print why a row (story, pull request or thread) is in its current state and what holds it. |
| `docketship doctor` | Check this machine's config, registry, GitHub access and agent connection. |
| `docketship policy <owner/repo> [--scope story]` | Print the resolved policy with the layer behind each key. |
| `docketship skills install` | Link this skill into the user's Claude skills folder and add the docketship block to the user's `CLAUDE.md`. |
| `docketship skills instructions` | Print the short instruction block for a shared repo's `AGENTS.md` or `CLAUDE.md`. |

When a pull request is stuck, run `docketship explain` on it before reading code. The answer names the hold, the missing check or the gate that waits.

## Guardrails

- Do not merge, close, or relabel a story to move it along. File, lint, and let the hub drive it.
- Do not write a `Done when` line you did not source: a command's real output from the target repo, or a spec line.
- Do not edit `.github/docketship.yml` to loosen a hold on a pull request that the hold is stopping. Ask the user.
- Read the issue body with `gh api repos/<owner>/<repo>/issues/<n> --jq .body` before you patch it, and patch only the lines you were asked to change.
