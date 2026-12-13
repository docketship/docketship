// docketship#2350 (reqts/first-run-walkthrough.md): the hub's `walkthrough` service behind the home page's first-run card.
// `GET /api/walkthrough` says whether to offer the walkthrough, which repos it may file on, and where the sample story stands. `POST /api/walkthrough:file` files one sample epic and story through the
// hub machine's `gh` and records the story in `walkthrough:story`. `POST /api/walkthrough:dismiss` writes `walkthrough:dismissed-at`. Every dependency is injected.
import { BadRequest, NotImplemented, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { z } from 'zod'
import { walkthroughStage, type StageRow } from '../../../src/core/walkthrough-stage.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import { AUTOSTART_REPOS_KEY, parseAutostartRepos } from '../../../src/state/prefs-store.ts'
import { ensureLabels } from '../../../src/github-writes/ensure-labels.ts'
import { fileStory } from '../../../src/github-writes/story-file.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import { OK, requireWriter, saving, type CardDeps } from './settings-card-services.ts'
import { serviceSchemas } from './schemas.ts'

/** The pref holding the ISO time Go last ran (`setup-services.ts`). The walkthrough is offered only after it. */
const SETUP_COMPLETED_KEY = 'setup:completed-at'
const STORY_KEY = 'walkthrough:story'
const DISMISSED_KEY = 'walkthrough:dismissed-at'

export const SAMPLE_EPIC_TITLE = 'EPIC: Hello docketship: the repo holds a greeting file'
const SAMPLE_STORY_TITLE = 'docs: docketship-hello.md is a greeting file with one line'
const SAMPLE_EPIC_BODY = `The repo holds a greeting file, so a first story has something small to build.

## Done when

- \`cmd:\` \`grep -c "Hello from docketship" docketship-hello.md\` prints \`1\`.

## Won't

- Any change outside \`docketship-hello.md\`.
`

/** The sample story's issue body. `epicRef` is the epic's `owner/repo#N`. `docs/tutorial.md` shows the same text, and a test pins the two together. */
export const sampleStoryBody = (epicRef: string): string => `The repo holds a one-line greeting file, so a first story has something small to build.

## Done when

- \`cmd:\` \`grep -c "Hello from docketship" docketship-hello.md\` prints \`1\`.

## Won't

- Any change outside \`docketship-hello.md\`.

## Related

- none found: a sample story filed by the first-run walkthrough.

Epic: ${epicRef}
`

type WalkthroughView = z.infer<typeof serviceSchemas['walkthrough']['find']['result']>
type WalkthroughFileResult = z.infer<typeof serviceSchemas['walkthrough']['file']['result']>
type RecordedStory = NonNullable<WalkthroughView['story']>

export interface WalkthroughDeps {
  card: CardDeps
  /** The hub machine's `gh`, which files the sample. Absent: `file` answers 501. */
  gh: Pick<GitHubPort, 'run'> | undefined
  /** The rows of one repo, as the hub holds them, with at least the fields `StageRow` names. */
  rows: (repo: string) => Promise<readonly StageRow[]>
}

const issueNumberOf = (stdout: string): { number: number; url: string } | null => {
  const url = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/issues\/(\d+)/.exec(stdout)
  return url === null ? null : { number: Number(url[1]), url: url[0] }
}

/** The recorded story, or null when the pref is missing or no longer parses. */
const recordedStory = (raw: string | undefined): RecordedStory | null => {
  if (raw === undefined) return null
  try {
    const parsed = serviceSchemas.walkthrough.file.result.shape.story.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export class WalkthroughService {
  constructor(private readonly deps: WalkthroughDeps) {}

  /** `GET /api/walkthrough`. */
  async find(_params: Params): Promise<WalkthroughView> {
    const held = await this.deps.card.read()
    const story = recordedStory(held[STORY_KEY])
    const offer = held[SETUP_COMPLETED_KEY] !== undefined && held[DISMISSED_KEY] === undefined
    const repos = parseAutostartRepos(held[AUTOSTART_REPOS_KEY]) ?? []
    const sample = { epicTitle: SAMPLE_EPIC_TITLE, storyTitle: SAMPLE_STORY_TITLE }
    if (!offer || story === null) return { offer, repos, sample, story, stage: null, label: null, prUrl: null }
    const { stage, label, prUrl } = walkthroughStage(await this.deps.rows(story.repo), story.repo, story.number)
    return { offer, repos, sample, story, stage, label, prUrl }
  }

  /** `POST /api/walkthrough:file { repo }`. */
  async file(data: unknown, _params: Params): Promise<WalkthroughFileResult> {
    const parsed = serviceSchemas.walkthrough.file.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a repo (owner/repo)', { issues: parsed.error.issues })
    const held = await this.deps.card.read()
    const already = recordedStory(held[STORY_KEY])
    if (already !== null) return { story: already }
    const watched = parseAutostartRepos(held[AUTOSTART_REPOS_KEY]) ?? []
    const chosen = watched.find((repo) => repo.toLowerCase() === parsed.data.repo.toLowerCase())
    if (chosen === undefined) throw new BadRequest(`${parsed.data.repo} is not a repo the setup page watches; press Go on the setup page with it ticked first`)
    const writer = requireWriter(this.deps.card, 'the walkthrough story')
    const gh = this.deps.gh
    if (gh === undefined) throw new NotImplemented('This hub has no gh login to file the sample story with')
    const repo = this.deps.card.repos().find((name) => name.toLowerCase() === chosen.toLowerCase()) ?? chosen
    // A read or create that fails (no auth, no such repo) shows again at `gh issue create`, so this ignores the error. The labels get the list's colour and description (docketship#136).
    await ensureLabels(gh, repo, ['epic', 'story'], { repo }).catch(() => undefined)
    const epic = await this.create(gh, repo, ['--title', SAMPLE_EPIC_TITLE, '--body', SAMPLE_EPIC_BODY, '--label', 'epic'], 'the epic')
    // #4312: the sample story files through `fileStory`, so it is the same kind of story a thread files: a sub-issue of its epic with a Related section.
    const story = await fileStory(gh, { repo, parent: epic.number, title: SAMPLE_STORY_TITLE, body: sampleStoryBody(`${repo}#${epic.number}`), labels: ['story'] }, this.deps.card.now(), { repo }).catch((error: unknown) => {
      throw new Unavailable(`gh issue create failed for the story (the epic ${epic.url} was filed): ${errorMessage(error)}`)
    })
    const recorded: RecordedStory = { repo, number: story.number, url: story.url, epicNumber: epic.number, epicUrl: epic.url, filedAt: this.deps.card.now().toISOString() }
    await saving('the walkthrough story', () => writer.set(STORY_KEY, JSON.stringify(recorded)))
    return { story: recorded }
  }

  /** `POST /api/walkthrough:dismiss`. */
  async dismiss(_data: unknown, _params: Params): Promise<typeof OK> {
    const writer = requireWriter(this.deps.card, 'the walkthrough dismissal')
    await saving('the walkthrough dismissal', () => writer.set(DISMISSED_KEY, this.deps.card.now().toISOString()))
    return OK
  }

  private async create(gh: Pick<GitHubPort, 'run'>, repo: string, args: string[], what: string): Promise<{ number: number; url: string }> {
    let stdout: string
    try {
      stdout = (await gh.run(['issue', 'create', '--repo', repo, ...args], { repo })).stdout
    } catch (error) {
      throw new Unavailable(`gh issue create failed for ${what}: ${errorMessage(error)}`)
    }
    const issue = issueNumberOf(stdout)
    if (issue === null) throw new Unavailable(`gh issue create for ${what} printed no issue URL (stdout: ${JSON.stringify(stdout.trim())})`)
    return issue
  }
}
