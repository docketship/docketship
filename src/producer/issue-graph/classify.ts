// lib/issue-graph/classify.ts: the one classifier (GRAPH-1, claude-conductor (retired) issue-graph.md "Derived: lane and reasons").
// Pure: a graph, a local overlay and a policy in; a lane, a kind, the nearest epic and an ordered
// reason list per issue out. Lane is the first match of the spec's table. The reasons list keeps
// every condition that holds, so a running story with a lint hit shows both (fixes D9).

import { ports } from '../../ports/index.js';
import { storyMarkerOf } from '../common/status-comment.js';
import { normalizeIssueBody } from '../../core/issue-body.js';
import { hasDoneWhenSection } from '../../core/done-when-items.js';
import { storyState } from '../common/story-state.js';
import { unknownJourneyRefs, unreadableJourneyLines } from '../../verify/journeys.js';
import type { ReviewItem } from '../../core/model.js';
import { isReviewItemAccepted, ownerDoneWhenItems, stripAcceptedMarkerLines } from '../../core/review-items.js';
import { graphEpicPrefix, ladderIdFor, storedTitlePrefix } from './ladder-id.js';
import { closedMarkerBlockers } from './marker-refs.js';
import { INVARIANT_OF, type Classified, type ClassifyOptions, type Graph, type GraphIssue, type Kind, type Lane, type Overlay, type Policy, type Reason, type ReasonCode } from './schema.js';
import { ownerName } from '../../core/owner.js'
import { bulletBody } from '../../core/md-lines.js'
import { parkedBullets } from '../../core/parked-bullets.js'
import { parseParkedQuestion } from '../../core/parked-options.js'

// PICKER-35: the last markdown image URL in a merged PR's body, for the review row's screenshot.
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g;

interface Ancestor {
  number: number;
  state: 'OPEN' | 'CLOSED';
  labels: string[];
  looksLikeEpic: boolean;
}

const CLAUDE_HEADER = /^\s*\*\*(Parked|Guess|Log):\*\*/;
const PARKED_HEADER = /^\s*\*\*Parked:\*\*/;
const ANSWERED_BODY_HEADING = /^##\s+Answered\s*$/;

/** The first PR merged into the graph's default branch, for the issue that stayed open. */
export function mergedPullRequest(issue: GraphIssue, graph: Pick<Graph, 'defaultBranch'>): GraphIssue['prs'][number] | undefined {
  return graph.defaultBranch ? issue.prs.find((p) => p.state === 'MERGED' && p.baseRefName === graph.defaultBranch) : undefined;
}

export const isEpic = (labels: readonly string[]): boolean => labels.includes('epic');
const looksLikeEpic = (i: Pick<GraphIssue, 'title' | 'body'>): boolean => i.title.startsWith('EPIC:') || /^\s*rung:\s*epic\s*$/m.test(i.body);

/**
 * docketship#2744: the top-level entries of the body's `## Answered` section (a thread moves each answered `## Parked` bullet there, with its answer nested below), each joined with its nested lines into one line.
 * Text before the first bullet counts as one entry. Empty when the body has no such section.
 */
export function answeredEntries(body: string): string[] {
  const lines = body.split('\n');
  const start = lines.findIndex((l) => ANSWERED_BODY_HEADING.test(l.trim()));
  if (start === -1) return [];
  const entries: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s+/.test(line.trim())) break;
    if (line.trim() === '') continue;
    const top = bulletBody(line);
    if (top !== null || entries.length === 0) entries.push((top ?? line).trim());
    else entries[entries.length - 1] += ` ${bulletBody(line.trim()) ?? line.trim()}`;
  }
  return entries;
}

/** The index of the newest `**Parked:**` comment when it still reads as parked (no later comment that is not Claude's), else null. */
function countingParkComment(comments: readonly string[]): number | null {
  const at = comments.map((c) => PARKED_HEADER.test(c)).lastIndexOf(true);
  return at >= 0 && !comments.slice(at + 1).some((c) => !CLAUDE_HEADER.test(c)) ? at : null;
}

/**
 * PICKER-34: the questions a parked issue waits on, or null when it is not parked. Parked is a `## Parked` section in
 * the body with at least one unanswered top-level bullet (those bullets are the questions) or a newest `**Parked:**` comment with no later non-Claude comment (the text
 * after the header is the question).
 */
export function parkedQuestions(issue: Pick<GraphIssue, 'body' | 'comments'>): string[] | null {
  const questions: string[] = [];
  let parked = false;
  const section = parkedBullets(issue.body);
  if (section !== null) {
    // docketship#211: a bullet whose lines list `(a)`/`(b)` options keeps them (`detail`), so the card draws the choices; a plain bullet keeps its question line.
    questions.push(...section.filter((b) => !b.answered).map((b) => (b.detail !== undefined && parseParkedQuestion(b.detail) !== null ? b.detail : b.text)));
    // docketship#258: a `## Parked` section with no bullets (`None.`), only answered ones, or only `- None` bullets (#834), is not parked.
    parked = questions.length > 0;
  }
  const parkedAt = countingParkComment(issue.comments);
  if (parkedAt !== null) {
    parked = true;
    const text = (issue.comments[parkedAt] ?? '').replace(PARKED_HEADER, '').trim();
    if (text) questions.push(text);
  }
  return parked ? questions : null;
}

function reason(code: ReasonCode, text: string, refs?: number[]): Reason {
  const invariant = INVARIANT_OF[code];
  return { code, text, ...(invariant ? { invariant } : {}), ...(refs ? { refs } : {}) };
}

/** Issues on a `blocked_by` cycle: the members of every strongly connected component with an edge among its own members (Tarjan). */
function cycleMembers(edges: ReadonlyMap<number, readonly number[]>): Set<number> {
  const index = new Map<number, number>();
  const low = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const members = new Set<number>();
  let counter = 0;
  const visit = (v: number): void => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v) ?? []) {
      if (!edges.has(w)) continue;
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
    }
    if (low.get(v) === index.get(v)) {
      const component: number[] = [];
      let w: number;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      if (component.length > 1 || (edges.get(v) ?? []).includes(v)) component.forEach((n) => members.add(n));
    }
  };
  for (const v of edges.keys()) if (!index.has(v)) visit(v);
  return members;
}

const sameRepo = (repo: string, nameWithOwner: string | null | undefined): boolean => !nameWithOwner || nameWithOwner.toLowerCase() === repo.toLowerCase();

/** The open issues on a `blocked_by` cycle among the graph's own open issues (a blocker in another repo is no edge). */
export function blockedByCycle(graph: Pick<Graph, 'repo' | 'issues'>): Set<number> {
  const edges = new Map<number, number[]>();
  for (const i of graph.issues) {
    if (i.state !== 'OPEN') continue;
    edges.set(i.number, i.blockedBy.nodes.filter((b) => sameRepo(graph.repo, b.repository?.nameWithOwner)).map((b) => b.number));
  }
  return cycleMembers(edges);
}

/** PICKER-35: `issue`'s `owner:`-tagged Done-when items with no accepted marker in its body or comments. */
export function unacceptedReviewItems(issue: Pick<GraphIssue, 'body' | 'comments'>): ReviewItem[] {
  return ownerDoneWhenItems(normalizeIssueBody(stripAcceptedMarkerLines(issue.body))).filter((item) => !isReviewItemAccepted(issue.body, item, issue.comments));
}

/**
 * What an issue's place in the ladder reads from the graph: its ancestors, kind, epic and ladder id. `classify` and `ladderFacts` both read it, so the two cannot name different epics.
 * The returned reader is cheap per issue; the graph-wide work (the epic prefixes, the number index) is done once here.
 */
function identityReader(graph: Graph, known: ClassifyOptions['known']): (issue: GraphIssue) => { self: boolean; chain: Ancestor[]; epicAt: number; nearestEpic: Ancestor | null; kind: Kind; epicNumber: number | null; prefix: string | null; ladderId: string | null } {
  const epicPrefix = graphEpicPrefix(graph, known);
  const byNumber = new Map(graph.issues.map((i) => [i.number, i]));

  /** Parents from the nearest outward. An ancestor outside the graph (closed long ago) is a stub: its labels and state come from the child's `parent` field and the walk stops there. */
  function ancestors(issue: GraphIssue): Ancestor[] {
    const chain: Ancestor[] = [];
    const seen = new Set<number>([issue.number]);
    let link = issue.parent;
    while (link && !seen.has(link.number)) {
      seen.add(link.number);
      const found = byNumber.get(link.number);
      chain.push({ number: link.number, state: found?.state ?? link.state, labels: found?.labels ?? link.labels, looksLikeEpic: found ? looksLikeEpic(found) : false });
      link = found?.parent ?? null;
    }
    return chain;
  }

  return (issue) => {
    const self = isEpic(issue.labels);
    const chain = ancestors(issue);
    const epicAt = chain.findIndex((a) => isEpic(a.labels));
    const nearestEpic = self ? null : epicAt >= 0 ? chain[epicAt]! : null;
    const kind: Kind = self ? 'epic' : chain.length > 0 && epicAt !== 0 ? 'task' : 'story';
    const epicNumber = self ? issue.number : (nearestEpic?.number ?? null);
    const prefix = epicNumber === null ? null : epicPrefix(epicNumber).prefix;
    const ladderId = prefix === null ? null : self ? prefix : ladderIdFor(prefix, issue.number);
    return { self, chain, epicAt, nearestEpic, kind, epicNumber, prefix, ladderId };
  };
}

/** The last screenshot in the body of the PR that merged `issue`'s work, which the review card shows; null for a closed issue or one with no merged PR. */
function reviewScreenshotOf(issue: GraphIssue, graph: Pick<Graph, 'defaultBranch'>): string | null {
  if (issue.state === 'CLOSED') return null;
  const mergedPr = mergedPullRequest(issue, graph);
  const screenshotMatches = mergedPr ? [...mergedPr.body.matchAll(MARKDOWN_IMAGE_RE)] : [];
  return screenshotMatches.length > 0 ? screenshotMatches[screenshotMatches.length - 1]![1]! : null;
}

/**
 * docketship#105: the ladder facts the page rows read of every issue (its epic, ladder id and review screenshot), without the lanes. `classify` read the lane inputs of every issue (markers, Done-when
 * items, cycles) to give the same three fields, and the hub ran it over a whole repo each time one issue write made a new graph.
 */
export function ladderFacts(graph: Graph, options: Pick<ClassifyOptions, 'known'> = {}): Array<{ number: number; epic: number | null; ladderId: string | null; reviewScreenshotUrl: string | null }> {
  const identity = identityReader(graph, options.known);
  return graph.issues.map((issue) => {
    const { epicNumber, ladderId } = identity(issue);
    return { number: issue.number, epic: epicNumber, ladderId, reviewScreenshotUrl: reviewScreenshotOf(issue, graph) };
  });
}

export function classify(graph: Graph, overlay: Overlay = {}, policy: Policy = { repoRiskLow: false }, options: ClassifyOptions = {}): Classified[] {
  const identity = identityReader(graph, options.known);

  const inCycle = blockedByCycle(graph);
  const now = options.now ?? new Date(ports().clock.now());
  const only = options.only;
  const wanted = (issue: GraphIssue): boolean => only === undefined || (typeof only === 'number' ? issue.number === only : only.has(issue.number));

  return graph.issues.filter(wanted).map((issue): Classified => {
    const { self, chain, epicAt, nearestEpic, kind, epicNumber, prefix, ladderId } = identity(issue);
    const base = { number: issue.number, title: issue.title, state: issue.state, kind, epic: epicNumber, ladderId, reviewItems: [], reviewScreenshotUrl: null };

    if (issue.state === 'CLOSED') return { ...base, lane: 'done', reasons: [] };

    // INBOX-4: the story's status marker (#897: its status comment, else the issue body's legacy marker). `needs-input`, `blocked` and an unexpired `deferred` add a reason to the
    // answer and waiting lanes below. #685: a `done` or `dropped` marker on an open issue retires nothing; the issue is open.
    const parsedMarker = storyMarkerOf(issue.body, issue.comments);
    const marker = parsedMarker.kind === 'valid' ? parsedMarker : null;
    if (parsedMarker.kind === 'invalid') console.warn(`conductor marker on ${graph.repo}#${issue.number} is invalid and ignored: ${parsedMarker.problem}`);

    // fix: invariants I1 to I7, then blocker data that needs a decision.
    const fix: Reason[] = [];
    const unlabelledEpic = chain.find((a) => !isEpic(a.labels) && a.looksLikeEpic);
    if (!self && looksLikeEpic(issue)) fix.push(reason('epic-not-labelled', 'epic not labelled'));
    if (self && issue.parent && !isEpic(issue.parent.labels)) {
      fix.push(reason('epic-nesting', `epic has a parent that is not an epic (#${issue.parent.number})`, [issue.parent.number]));
    }
    if (!self && !looksLikeEpic(issue)) {
      if (nearestEpic) {
        if (epicAt > 1) fix.push(reason('epic-nesting', `${epicAt} non-epic issues sit between this and epic #${nearestEpic.number}; the limit is epic, story, task`, [nearestEpic.number]));
        if (nearestEpic.state === 'CLOSED') fix.push(reason('closed-epic-open-children', `epic #${nearestEpic.number} is closed`, [nearestEpic.number]));
      } else if (unlabelledEpic) {
        fix.push(reason('epic-not-labelled', `epic not labelled (#${unlabelledEpic.number})`, [unlabelledEpic.number]));
      } else {
        fix.push(reason('no-epic', 'no epic'));
      }
    }
    const stored = storedTitlePrefix(issue.title);
    // Only the epic's own prefix is a stored ladder id; `UTF-8: handle BOM` is a title. The reason rides along
    // without choosing the lane, so a stored prefix never hides a running or ready story until the normalizer strips it.
    const advisory: Reason[] = stored && prefix !== null && stored.prefix === prefix ? [reason('stored-ladder-id', `title stores ${stored.id}; the ladder id is ${ladderId}`)] : [];
    if (inCycle.has(issue.number)) fix.push(reason('blocked-by-cycle', 'on a blocked_by cycle'));
    const mergedPr = mergedPullRequest(issue, graph);
    if (mergedPr) fix.push(reason('merged-pr-left-open', `PR #${mergedPr.number} merged into ${graph.defaultBranch} and this issue is still open`, [mergedPr.number]));
    // PICKER-35: a merged PR does not retire the story's own James:-tagged Done-when items.
    const reviewItems = mergedPr ? unacceptedReviewItems(issue) : [];
    const reviewScreenshotUrl = reviewScreenshotOf(issue, graph);
    for (const b of issue.blockedBy.nodes) {
      if (b.state === 'CLOSED' && (b.stateReason === 'NOT_PLANNED' || b.stateReason === 'DUPLICATE')) {
        fix.push(reason('dropped-blocker', `depends on dropped #${b.number}`, [b.number]));
      }
    }
    // docketship#4779: a `journey:` line the parser cannot read never runs; this needs no feature map.
    for (const line of unreadableJourneyLines(issue.body)) {
      fix.push(reason('unknown-journey', `journey: line cannot run; it holds only <feature>/<name>, and notes go on an indented line below it: ${line.trim()}`));
    }
    // docketship#949: a `journey:` Done-when item names `<feature>/<name>`; a feature outside the map can never run.
    if (overlay.knownFeatures !== undefined) {
      for (const ref of unknownJourneyRefs(issue.body, overlay.knownFeatures)) fix.push(reason('unknown-journey', `journey: names ${ref}, a feature that is not in the feature map`));
    }
    if (issue.blockedBy.total > issue.blockedBy.nodes.length) {
      fix.push(reason('blocker-overflow', `${issue.blockedBy.total} blockers, only ${issue.blockedBy.nodes.length} read`));
    }

    // The remaining lane conditions, in table order. Each one that holds adds its reason, whether or not an earlier lane won.
    const running: Reason[] = [];
    const openPrs = issue.prs.filter((p) => p.state === 'OPEN');
    const threadBound = overlay.threads?.has(issue.number) === true;
    if (threadBound) running.push(reason('thread-running', 'a live thread is bound'));
    // ALIVE-1 (#214): an open PR keeps the story in running only while a live thread works on it; without one the PR waits on the owner in review.
    if (threadBound) for (const pr of openPrs) running.push(reason('pr-open', `open PR #${pr.number} closes this`, [pr.number]));

    const answer: Reason[] = [];
    if (parkedQuestions(issue) !== null) {
      answer.push(reason('parked-question', 'waiting on ' + ownerName() + ': a ## Parked section or an unanswered **Parked:** comment'));
    }
    // PICKER-65: a needs-review marker collapses to status needs-input (INBOX-4) but lands in review, not answer.
    const markerNeedsReview = marker?.rawStatus === 'needs-review';
    if (marker?.status === 'needs-input' && !markerNeedsReview) answer.push(reason('marker-needs-input', marker.reason ?? 'needs input'));

    const review: Reason[] = [];
    if (issue.labels.includes('needs-review')) review.push(reason('needs-review', 'labelled needs-review'));
    if (markerNeedsReview) review.push(reason('marker-needs-review', marker.reason ?? 'needs review'));
    if (overlay.mergeReady?.has(issue.number)) review.push(reason('pr-ready-to-merge', 'an open PR is green and waits for merge approval'));
    if (!threadBound) for (const pr of openPrs) review.push(reason('pr-open', `PR #${pr.number}, no thread`, [pr.number]));

    const approve: Reason[] = [];
    // #723: the claim swap to `agent-in-progress` can drop `approved`; a claimed story was already approved.
    const approved = issue.labels.includes('approved') || issue.labels.includes('agent-in-progress') || nearestEpic?.labels.includes('auto-approve') || policy.repoRiskLow;
    if (!self && !approved) approve.push(reason('not-approved', 'not approved'));

    const held = issue.labels.includes('on-hold') ? [reason('on-hold', 'labelled on-hold')] : [];

    const waiting: Reason[] = [];
    for (const b of issue.blockedBy.nodes) {
      if (b.state !== 'OPEN') continue;
      const foreign = !sameRepo(graph.repo, b.repository?.nameWithOwner);
      waiting.push(reason('blocked', `blocked by ${foreign ? `${b.repository!.nameWithOwner}#${b.number}` : `#${b.number}`}`, foreign ? undefined : [b.number]));
    }
    if ((issue.blockedBy.unlisted ?? 0) > 0) waiting.push(reason('blocked', 'blocked by an issue GitHub does not list'));

    // docketship#129, #686: a blocked marker whose explicit refs are all closed (or not found) asks the owner to reconfirm, not to wait.
    // It speaks only when no blockedBy link holds, and never for an epic.
    const closedBlockers = !self && waiting.length === 0 && marker?.status === 'blocked' ? closedMarkerBlockers(marker, graph) : null;
    if (closedBlockers !== null) answer.push(reason('marker-blocker-closed', closedBlockers.text, closedBlockers.refs));
    const markerState = marker === null || closedBlockers !== null ? null : storyState({ now, marker });
    if (markerState?.state === 'deferred') waiting.push(reason('deferred', markerState.reason ?? 'deferred'));
    if (markerState?.state === 'blocked') waiting.push(reason('marker-blocked', markerState.reason ?? 'blocked'));

    const draft: Reason[] = [];
    if (!self && !hasDoneWhenSection(issue.body)) draft.push(reason('no-done-when', 'no ## Done when section'));
    for (const hit of overlay.lint?.get(issue.number) ?? []) draft.push(reason('lint', `lint: ${hit}`));

    // #133: with no thread bound, a needs-review marker outranks an open PR (the story waits on the owner, not on the PR).
    const reviewFirst = markerNeedsReview && !overlay.threads?.has(issue.number);
    const groups: [Lane, Reason[]][] = [
      ['fix', fix],
      ...(reviewFirst ? ([['review', review]] as [Lane, Reason[]][]) : []),
      ['running', running],
      ['answer', answer],
      ...(reviewFirst ? [] : ([['review', review]] as [Lane, Reason[]][])),
      ['approve', approve],
      ['held', held],
      ['waiting', waiting],
      ['draft', draft],
    ];
    const lane: Lane = groups.find(([, reasons]) => reasons.length > 0)?.[0] ?? 'ready';
    return { ...base, lane, reasons: [...groups.flatMap(([, reasons]) => reasons), ...advisory], reviewItems, reviewScreenshotUrl };
  });
}
