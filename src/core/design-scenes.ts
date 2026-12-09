/**
 * docketship#2758 (epic #2389): the pure half of `docketship design render`. A scene file in `tests/fixtures/design/` is the data one screen draws;
 * `planShots` says which PNG files a set of scenes produces and at what size. No I/O: the adapter reads the files and drives the browser.
 * docketship#3323: a `frame-layout` scene is one mockup of the frame's new layout (src/core/frame-layout-mockup.ts), shot once at the wall size.
 */
import { z } from 'zod'
import type { Frame } from '@docketship/contracts'
import type { PageRowsPayload } from './page-rows-types.js'

interface Size {
  width: number
  height: number
}

const PHONE: Size = { width: 390, height: 844 }
const DESKTOP: Size = { width: 1440, height: 900 }
/** The wall frame's page is 1280 wide (`<meta name="viewport" content="width=1280">`); #1470's DOM test runs at 1280x800. */
const WALL: Size = { width: 1280, height: 800 }

/** A press the stubbed hub answers with `status` and `message`: the page draws its failed-press banner. */
interface Press {
  row: string
  op: string
  status: number
  message: string
}

interface SceneBase {
  name: string
  /** The browser's clock for the whole shot, an ISO instant. */
  now: string
}

/** docketship#5416: how one of the picker's two reads answers: never (`'pending'`) or with an HTTP error status. */
type SourceAnswer = 'pending' | number

export interface PickerScene extends SceneBase {
  kind: 'picker'
  payload: PageRowsPayload
  press?: Press
  /** docketship#2919: the viewer's saved column order (`picker.columnOrder`) the page starts with; absent draws the default order. */
  columnOrder?: string[]
  /** docketship#5416: absent, both reads answer from `payload`. `rows` is the `/api/rows` call, `health` the `/api/system/health` call. */
  sources?: { rows?: SourceAnswer; health?: SourceAnswer }
}

export interface FrameScene extends SceneBase {
  kind: 'frame'
  frame: Frame
}

/** docketship#3323: the data of one frame layout mockup: a `/frame.json` body, and 24 hourly token numbers (percent of the 5 h headroom spent) for the runway sparkline. */
export interface FrameLayoutScene extends SceneBase {
  kind: 'frame-layout'
  frame: Frame
  tokenSeries: number[]
}

type Scene = PickerScene | FrameScene | FrameLayoutScene

/** Which state of a frame scene a shot draws: the first poll's frame, or the page after a second poll failed. */
type FrameState = 'live' | 'stale'

export interface Shot {
  /** The PNG's file name in the output directory. */
  file: string
  scene: Scene
  width: number
  height: number
  /** Set for a frame shot. */
  frameState?: FrameState
}

const Instant = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'an ISO instant')
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const SourceFile = z.union([z.literal('pending'), z.number().int().min(400).max(599)])

// The checks are shallow on purpose: a row or a frame is the producer's type, which the producer's own tests hold. They stop a file that is not a scene at all.
const PickerFile = z.object({
  kind: z.literal('picker'),
  now: Instant,
  payload: z.custom<PageRowsPayload>((v) => isRecord(v) && Array.isArray(v.rows) && isRecord(v.health) && typeof v.health.asOf === 'string', 'rows (an array) and health (with asOf)'),
  press: z.object({ row: z.string(), op: z.string(), status: z.number().int(), message: z.string() }).optional(),
  columnOrder: z.array(z.string()).optional(),
  sources: z.strictObject({ rows: SourceFile.optional(), health: SourceFile.optional() }).optional(),
}).refine((scene) => scene.press === undefined || scene.sources === undefined, { path: ['press'], message: 'a press needs rows to draw, so a scene with sources cannot hold one' })
const FrameFile = z.object({
  kind: z.literal('frame'),
  now: Instant,
  frame: z.custom<Frame>((v) => isRecord(v) && typeof v.asOf === 'string' && Array.isArray(v.environments) && Array.isArray(v.incidents) && isRecord(v.health), 'a frame (asOf, environments, incidents, health)'),
})

const FrameLayoutFile = z.object({
  kind: z.literal('frame-layout'),
  now: Instant,
  frame: FrameFile.shape.frame,
  tokenSeries: z.array(z.number()).length(24),
})

/** Reads one scene file. The error names the scene and the first field that is wrong. */
export function parseScene(name: string, text: string): Scene {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`${name}: not JSON`)
  }
  const kind = typeof json === 'object' && json !== null && 'kind' in json ? json.kind : undefined
  if (kind !== 'picker' && kind !== 'frame' && kind !== 'frame-layout') throw new Error(`${name}: kind must be "picker", "frame" or "frame-layout"`)
  const failure = (issues: readonly { path: PropertyKey[]; message: string }[]): Error => {
    const issue = issues[0]
    return new Error(`${name}: ${issue?.path.join('.') || 'file'}: ${issue?.message ?? 'invalid'}`)
  }
  if (kind === 'picker') {
    const parsed = PickerFile.safeParse(json)
    if (!parsed.success) throw failure(parsed.error.issues)
    return { name, ...parsed.data }
  }
  if (kind === 'frame-layout') {
    const parsed = FrameLayoutFile.safeParse(json)
    if (!parsed.success) throw failure(parsed.error.issues)
    return { name, ...parsed.data }
  }
  const parsed = FrameFile.safeParse(json)
  if (!parsed.success) throw failure(parsed.error.issues)
  return { name, ...parsed.data }
}

/** One shot per size for a picker scene, one per state for a frame scene, one at the wall size for a frame-layout scene, in scene order (the caller sorts scenes by name). */
export function planShots(scenes: readonly Scene[]): Shot[] {
  return scenes.flatMap((scene): Shot[] => {
    if (scene.kind === 'picker') return [PHONE, DESKTOP].map((size) => ({ file: `${scene.name}-${size.width}x${size.height}.png`, scene, ...size }))
    if (scene.kind === 'frame-layout') return [{ file: `${scene.name}-${WALL.width}x${WALL.height}.png`, scene, ...WALL }]
    return (['live', 'stale'] as const).map((frameState) => ({ file: `${scene.name}-${frameState}-${WALL.width}x${WALL.height}.png`, scene, ...WALL, frameState }))
  })
}

/** The render could not start: a missing build (`exitCode` 2) or a missing browser (`exitCode` 1). The message is what the command prints. */
export class RenderSetupError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2,
  ) {
    super(message)
  }
}
