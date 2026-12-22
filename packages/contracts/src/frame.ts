import { z } from 'zod'

// #3322: the body of the frame server's `GET /frame.json`. `src/frame/build-frame.ts` builds it; the frame page and its tests read it through the types below.
// The server sends it only to a request that holds the kiosk credential, so `home.needs.top` may carry titles.

const FrameStateSchema = z.enum(['working', 'waiting', 'blocked', 'failed', 'stalled', 'idle'])

const FrameThreadSchema = z.object({
  ref: z.string(),
  state: FrameStateSchema,
  /** Minutes since a `starting`, `stalled` or `failed` state began, or since a working thread's T3 creation time; null for the other states, and for a working thread whose row has no `threadStartedAt`. */
  ageMin: z.number().nullable(),
  /** Minutes since a working thread's newest activity; null for the other states. */
  lastActivityMin: z.number().nullable(),
  stalled: z.boolean(),
})

const FrameEnvironmentSchema = z.object({
  id: z.string(),
  label: z.string(),
  reachable: z.boolean(),
  counts: z.record(FrameStateSchema, z.number()),
  /** 288 five-minute buckets, oldest first: `[bucket start (epoch ms), peak running threads]`, null for a bucket with no sample. */
  series: z.array(z.tuple([z.number(), z.number().nullable()])),
  threads: z.array(FrameThreadSchema),
})

const FrameIncidentSchema = z.object({
  t: z.number(),
  /** The machine of the row's thread; a failed launch has no thread, so its launch's environment names it, and a local launch names the bridge's own. */
  envId: z.string(),
  ref: z.string(),
  /** The launch failure code (`t3-rejected`, `worktree`, ...). */
  kind: z.string(),
})

/** FRAME-10 (#1724): the wall frame's pace figures. Counts and shares only, no title or ref. */
export const FramePaceSchema = z.object({
  /** Stories closed since local midnight. */
  closedToday: z.number(),
  /** Stories per day the day is measured against (`docketship frame --pace-target`). */
  target: z.number(),
  /** Median of the daily close totals of the 7 local days before today. */
  median7d: z.number(),
  /** 24 entries: for each hour, the cumulative share 0..1 of a day's closes made by the end of that hour, median over the 7 prior days that had closes. */
  medianByHour: z.array(z.number()),
  /** 7 x 24 close counts per local hour, oldest day first; the last row is yesterday. */
  closedByHour7d: z.array(z.array(z.number())),
})

/** FRAME-9 (#1723): what the owner must fix or decide, one entry per ref. */
export const FrameProblemSchema = z.object({
  kind: z.enum(['ci', 'failed', 'stalled', 'waiting', 'pr']),
  ref: z.string(),
  /** The machine of the thread behind the problem; null for a problem only a PR row names. */
  envId: z.string().nullable(),
  /** Minutes since the problem began; null when the row carries no timestamp for it. */
  ageMin: z.number().nullable(),
  /** FRAME-16 (#1730): a failed problem's launch record id, the key a Seen mark on the frame page uses; absent for every other kind. */
  launchId: z.string().optional(),
})

/** FRAME-11 (#1725): the autostart queue and how fast stories close. */
export const FrameSupplySchema = z.object({
  /** Stories autostart could start now, plus stories that wait only on `blocked_by` chains no human gates. */
  queue: z.number(),
  /** Story issues closed as completed over the last 7 days, per hour. */
  closesPerHour: z.number(),
  /** `queue / closesPerHour` to one decimal; null while nothing closed in the window. */
  runwayH: z.number().nullable(),
  /** ISO time the queue runs dry at the recent close rate; null with `runwayH`. */
  dryAt: z.string().nullable(),
  /** True when the bridge's running thread count has reached its `localThreadCap`. */
  autostartFull: z.boolean(),
  /** Launches since local midnight, split by `overrides.autostart`. */
  startsToday: z.object({ auto: z.number(), manual: z.number() }),
  /** docketship#2500: "Starts wait: load <n> is above <limit>" while the machine's load is above its limit; absent otherwise. */
  loadHold: z.string().optional(),
})

const FrameTokenAccountSchema = z.object({
  label: z.string(),
  leftPct: z.number().nullable(),
  resetAt: z.string().nullable(),
  lastSeenMin: z.number().nullable(),
})

/** FRAME-14 (#1728): the token outlook. */
export const FrameTokensSchema = z.object({
  accounts: z.array(FrameTokenAccountSchema).nullable(),
  /** Pooled 5h headroom spent per hour; null with under 30 min of samples. */
  burnPctPerH: z.number().nullable(),
  /** 'after reset' when the pool covers the burn to the next 5h reset; else the ISO time it runs out; null while the burn is unknown. */
  tokensLastTo: z.string().nullable(),
  /** True when any account is past 85% of its 7d window. */
  sevenDayWarning: z.boolean(),
})

/** FRAME-16 (#1730): when autostart was paused, on the frame server's own machine and for every machine. */
const FrameAutostartSchema = z.object({
  /** The environment id of the machine the frame server runs on, the id `POST /autostart` takes for that machine alone. */
  localEnvId: z.string(),
  machineSince: z.string().nullable(),
  totalSince: z.string().nullable(),
  /** docketship#3517: each machine's own pause by environment id (the frame machine included): the time it was paused, or null while it runs. A machine whose read failed is absent. */
  machines: z.record(z.string(), z.string().nullable()).optional(),
})

/** #3322: the picker home's one-line summaries, computed on the frame server from the hub's `/api/env`, its needs-you rows and its bug lists. */
export const FrameHomeSchema = z.object({
  health: z.string().describe('The home\'s System health line, such as `Studio hot · 3 open`; empty when no machine reports'),
  pace: z.string().describe('The home\'s Pace line, such as `1 of 2 off normal`; empty when no chip reports'),
  backlog: z.string().describe('The home\'s Backlog line, such as `9 days left`; empty when no work is left'),
  needs: z.object({
    count: z.number().int().describe('The needs-you rows that wait on the owner (a `fix` row is automation\'s and stays out)'),
    summary: z.string().describe('The home\'s Needs you line, such as `4 waiting · 2 bugs`; empty when nothing waits'),
    top: z.array(z.object({
      title: z.string(),
      repo: z.string(),
      question: z.string().describe('docketship#3325: the row\'s decision question, else its title; Review shows it full screen'),
      threadUrl: z.string().nullable().describe('docketship#3325: the T3 thread URL of the row (the QR Review draws); null when the row has no thread'),
    })).max(3).describe('The first three of those rows in the home\'s order'),
  }),
})

/** reqts/frame-summary-screen.md: one machine's tile in the board's System health card. */
const FrameBoardMachineSchema = z.object({
  name: z.string().describe('`Studio-2`: the machine name without its domain'),
  machine: z.string().describe('`Studio-2.local`: the full name the hub knows the machine by; the health check probes it'),
  hot: z.boolean(),
  state: z.enum(['ok', 'hot', 'silent', 'offline']).describe('`silent`: the agent is connected and sends no load reading; `offline`: the agent is not connected'),
  fillPct: z.number().describe('The load meter\'s fill, 0 to 100'),
  tickPct: z.number().nullable().describe('The limit tick on the meter, 0 to 100; null when the machine has no max load'),
  read: z.string().describe('`0.2/core · 15% CPU · 33% mem free`'),
  cpuPct: z.number().nullable().describe('CPU busy, 0 to 100; null when the machine reports none'),
  memPct: z.number().nullable().describe('Memory in use, 0 to 100; null when the machine reports none'),
})

/** docketship#5091: the four numbers of the frame's strip, computed with the functions the /v2 home runs (`fleetView`, `needsYouTotal`, `capacityView`). */
const FrameBoardHeadlineSchema = z.object({
  busy: z.number().describe('Threads busy: the busy slots over every machine that reports slots; 0 when none does'),
  total: z.number().describe('Every slot of those machines; 0 when none reports slots'),
  waiting: z.number().describe('The needs-you count: the rows that wait on the owner; the matrix adds up to it'),
  daysLeft: z.number().nullable().describe('Backlog\'s days of work left; null while the hub has no days yet'),
  capacity: z.object({ text: z.string().describe('`-3D` or `+2.3D`: the margin before the weekly reset, as /v2 words it'), negative: z.boolean() }).nullable().describe('Runway\'s head figure; null while /api/runway has not answered or no account has a 7-day window'),
})

/** docketship#5091: one Moving row, from `movingRows` over the three pace chips of `/api/env`. A chip the hub did not send reads `value: \'\u2013\'` with an empty bar. */
const FrameBoardMovingRowSchema = z.object({
  id: z.enum(['merges', 'stories', 'epics']),
  label: z.string().describe('`PRs landed`, `Stories closed` or `Epics closed`'),
  today: z.number().nullable(),
  normal: z.number().nullable().describe('The median of the 14 days before the judged day'),
  tone: z.enum(['green', 'red', 'ink']),
  arrow: z.string().describe('`\u25b2`, `\u25bc` or `=`; empty with no normal'),
  value: z.string().describe('`3.1\u00d7`; a dash with no normal'),
  bar: z.number().describe('Today as a multiple of the normal, drawn up to 4\u00d7: 0 to 1 of the bar; the normal tick sits at 0.25'),
  count: z.string().describe('`25 vs 8`; a dash when the hub sent no chip'),
})

/** docketship#5091: the quality line of the hub's scorecard, from `qualityView`. */
const FrameBoardQualitySchema = z.object({
  fixed: z.string().describe('Share of first Fix launches that turned a red PR green with no rerun, `86%`'),
  normal: z.string(),
  fixPoints: z.number().nullable().describe('Today\'s share less its normal, in points; null with no normal or no fixes today'),
  tone: z.enum(['green', 'red', 'ink']),
  bar: z.number().describe('Today\'s share as a multiple of its normal, drawn up to 4\u00d7: 0 to 1 of the bar'),
  reverted: z.number().describe('Auto-merged PRs a later Revert named, on the judged day'),
  merged: z.number(),
  revertedNormal: z.number(),
  mergedNormal: z.number(),
})

const FrameBoardRepoSchema = z.object({
  name: z.string(),
  open: z.number(),
  status: z.enum(['finishing', 'shrinking', 'steady', 'growing', 'stuck', 'idle']),
  netUp: z.boolean().describe('True when the repo adds more work a day than it closes'),
  rate: z.string().describe('`0.8/d`'),
  days: z.string().describe('`19 d`, `< 1 d` or the dash'),
  donePct: z.number(),
})

const FrameBoardRunwayRowSchema = z.object({
  name: z.string(),
  kind: z.enum(['subscription', 'api']),
  weekPct: z.number().nullable().describe('The week window used, 0 to 100; for an API account its allowance used'),
  weekTick: z.number().nullable(),
  weekAhead: z.boolean(),
  fivePct: z.number().nullable().describe('The 5 h window used; null for an API account'),
  fiveTick: z.number().nullable(),
  fiveAhead: z.boolean(),
  pctText: z.string().describe('The week\'s percent, or the dollars left of an API account'),
  dots: z.array(z.boolean()).describe('One login dot per machine: true when signed in'),
})

const FrameBoardMatrixRowSchema = z.object({
  bucket: z.enum(['now', 'quick', 'deep', 'hands-on', 'others']),
  name: z.string(),
  total: z.number(),
  cells: z.array(z.object({ n: z.number(), tone: z.enum(['zero', 'others', 'fresh', 'young', 'aging', 'old']) })),
})

/**
 * reqts/frame-summary-screen.md: the picker home's cards as the frame paints them, computed on the frame server with the picker's own functions (`src/core/env-board.ts`,
 * `src/core/needs-board.ts`, `src/core/runway-view.ts`). The page only draws.
 */
export const FrameBoardSchema = z.object({
  health: z.object({
    summary: z.string().describe('`OK \u00b7 10 open`'),
    hot: z.boolean(),
    machines: z.array(FrameBoardMachineSchema),
    slots: z.object({ busy: z.number(), open: z.number(), reserved: z.number(), waiting: z.number(), note: z.string() }).nullable(),
    releaseLine: z.string().nullable().describe('`3 releases held: bitty-city, careers-ops, prediction`, or the one held release in full; null when none is held'),
    releasesHeld: z.number().describe('How many releases are held'),
  }),
  headline: FrameBoardHeadlineSchema,
  moving: z.object({ rows: z.array(FrameBoardMovingRowSchema), quality: FrameBoardQualitySchema.nullable().describe('Null while the hub sent no scorecard, or it holds no fix or merge rows') }),
  backlog: z.object({
    summary: z.string(),
    hot: z.boolean(),
    hero: z.string().describe('`5 days`; empty when the hub has no days yet'),
    estimate: z.boolean(),
    addBy: z.string().nullable().describe('`Nov 23`'),
    repos: z.array(FrameBoardRepoSchema),
  }),
  runway: z.object({ head: z.string(), hot: z.boolean(), rows: z.array(FrameBoardRunwayRowSchema) }).nullable(),
  needs: z.object({
    summary: z.string(),
    bugs: z.number().describe('Open bugs across every repo'),
    counts: z.array(z.object({ need: z.string(), n: z.number(), text: z.string() })),
    matrix: z.object({ ages: z.array(z.string()), rows: z.array(FrameBoardMatrixRowSchema) }).nullable(),
  }),
})

/** #3326: the most points one account's headroom series carries: 24 h of five-minute readings. */
export const FRAME_RUNWAY_MAX_POINTS = 288

/** #3326: each Claude account's 7-day headroom over the last 24 hours, from the hub's `GET /api/runway?series=24h`. */
export const FrameRunwaySchema = z.object({
  accounts: z.array(z.object({
    label: z.string(),
    /** `[epoch ms, percent of the 7-day window left]`, oldest first, at most 288 points. */
    series: z.array(z.tuple([z.number(), z.number()])).max(FRAME_RUNWAY_MAX_POINTS),
  })),
})

export const FrameSchema = z.object({
  asOf: z.string(),
  environments: z.array(FrameEnvironmentSchema),
  incidents: z.array(FrameIncidentSchema),
  /** FRAME-8 (#1722): `bridgeAsOf` is when the hub last derived its rows (the hub's `health.asOf`); the page reads a frozen hub from it. */
  health: z.object({ bridgeAsOf: z.string() }),
  /** FRAME-10 (#1724): stories closed against a target; null when the hub's closes were not read. */
  pace: FramePaceSchema.nullable(),
  /** FRAME-9 (#1723): what the owner must fix or decide, most urgent kind first. Refs, kinds and minutes only. */
  problems: z.array(FrameProblemSchema),
  /** FRAME-11 (#1725): the autostart queue and runway; null while the hub's `/api/frame/supply` has not answered. */
  supply: FrameSupplySchema.extend(FrameTokensSchema.shape).nullable(),
  /** FRAME-16 (#1730): the pause state the page's Pause and Resume controls read; null hides them. */
  autostart: FrameAutostartSchema.nullable(),
  /** #3322: the home summaries; null while the hub's `/api/env` has not answered. */
  home: FrameHomeSchema.nullable(),
  /** #3326: the token headroom sparklines' data; null while the hub's `/api/runway` has not answered. */
  runway: FrameRunwaySchema.nullable(),
  /** reqts/frame-summary-screen.md: the picker home's cards for the page to paint; null while the hub's `/api/env` has not answered. */
  board: FrameBoardSchema.nullable(),
  /** The served bundle's id (a hash of index.html), set by `docketship frame`; an open page reloads when it changes, so a rebuilt or restarted frame server reaches the wall. */
  bundle: z.string().optional(),
})

export type Frame = z.infer<typeof FrameSchema>
export type FramePace = z.infer<typeof FramePaceSchema>
export type FrameProblem = z.infer<typeof FrameProblemSchema>
export type FrameSupply = z.infer<typeof FrameSupplySchema>
export type FrameTokens = z.infer<typeof FrameTokensSchema>
export type FrameHome = z.infer<typeof FrameHomeSchema>
export type FrameRunway = z.infer<typeof FrameRunwaySchema>
export type FrameBoard = z.infer<typeof FrameBoardSchema>
