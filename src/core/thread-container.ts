import type { Program, RunResult } from '../ports/types.ts'

/** docketship#4108: the label every thread container carries, valued with the thread's id. A removal acts on the containers that carry its own thread's id and no other. */
export const THREAD_CONTAINER_LABEL = 'docketship-thread'

/** The image a thread container starts from. Node 24 is the version CI and `.nvmrc` name. */
const THREAD_CONTAINER_IMAGE = 'node:24-bookworm-slim'

/** The `docker` program the container steps run through: `ports().env.run('docker', ...)` in production, a scripted fake in a test. */
export type DockerRunner = Pick<Program, 'run'>

export type Sandbox = 'none' | 'container'

/** The sandbox a stored launch argument or a policy value names; anything but `container` reads `none`, so a record written before the key existed launches as it did. */
export function sandboxOf(value: unknown): Sandbox {
  return value === 'container' ? 'container' : 'none'
}

/** The launch kinds a `sandbox: container` repo runs in a container: start and fix threads, which run dev servers, installs and tests. Answer, review and define threads run none (`reqts/thread-sandbox.md`, Won't). */
export const sandboxApplies = (kind: string): boolean => kind === 'start' || kind === 'fix'

/** docketship#4220: the host ports a thread's container publishes. The range sits in 20000 to 23999, 10 ports per thread, and each port is published to the same number inside the container. */
export interface PortRange {
  first: number
  last: number
}

const PORT_BASE = 20000
const PORTS_PER_THREAD = 10
const PORT_SLOTS = 400
/** Ranges tried for one thread when other containers hold its first picks. */
const PORT_ATTEMPTS = 20

/** The thread's own range (`attempt` 0) or the nth range after it, wrapping inside 20000 to 23999. The start is an FNV-1a hash of the thread id, so a Retry of a launch names the same range. */
export function threadPortRange(threadId: string, attempt = 0): PortRange {
  let hash = 0x811c9dc5
  for (const char of threadId) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0
  const first = PORT_BASE + ((hash + attempt) % PORT_SLOTS) * PORTS_PER_THREAD
  return { first, last: first + PORTS_PER_THREAD - 1 }
}

const publishFlags = (range: PortRange): string[] => Array.from({ length: range.last - range.first + 1 }, (_, i) => ['-p', `${range.first + i}:${range.first + i}`]).flat()

const portInUse = (error: unknown): boolean => /port is already allocated|address already in use/i.test(message(error))

/** A thread's container and the ports it publishes; `ports` is null when an existing container's ports cannot be read. */
export interface ThreadContainer {
  id: string
  ports: PortRange | null
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const idsOf = (result: RunResult): string[] =>
  result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')

/** The ids of every container, running or stopped, that carries the thread's label. */
async function containersOf(docker: DockerRunner, threadId: string): Promise<string[]> {
  return idsOf(await docker.run(['ps', '-a', '-q', '--filter', `label=${THREAD_CONTAINER_LABEL}=${threadId}`]))
}

/** The range a running container publishes, read from `docker port`; null when it publishes nothing or the call fails. */
async function portsOf(docker: DockerRunner, id: string): Promise<PortRange | null> {
  try {
    const hostPorts = (await docker.run(['port', id])).stdout.split('\n').flatMap((line) => {
      const port = /:(\d+)\s*$/.exec(line.trim())?.[1]
      return port === undefined ? [] : [Number(port)]
    })
    return hostPorts.length === 0 ? null : { first: Math.min(...hostPorts), last: Math.max(...hostPorts) }
  } catch {
    return null
  }
}

/**
 * Starts the thread's container, or returns the one it already has. The worktree mounts at its own host path, so a path the thread
 * prints on the host names the same files inside the container. The container publishes the thread's port range; a range another
 * container holds moves the thread to the next range. A repeated launch step (a retry) finds the first container by its label and reads its ports back.
 */
export async function createThreadContainer(docker: DockerRunner, input: { threadId: string; worktreeDir: string }): Promise<ThreadContainer> {
  const existing = (await containersOf(docker, input.threadId))[0]
  if (existing !== undefined) return { id: existing, ports: await portsOf(docker, existing) }
  for (let attempt = 0; ; attempt++) {
    const ports = threadPortRange(input.threadId, attempt)
    try {
      const started = await docker.run(['run', '-d', '--label', `${THREAD_CONTAINER_LABEL}=${input.threadId}`, ...publishFlags(ports), '-v', `${input.worktreeDir}:${input.worktreeDir}`, '-w', input.worktreeDir, THREAD_CONTAINER_IMAGE, 'sleep', 'infinity'])
      const id = idsOf(started)[0]
      if (id === undefined) throw new Error(`docker run printed no container id for thread ${input.threadId}`)
      return { id, ports }
    } catch (error) {
      if (!portInUse(error) || attempt + 1 >= PORT_ATTEMPTS) throw error
    }
  }
}

/**
 * Removes each container the thread's label names, by id, with its volumes (`-fv`: a plain `-f` keeps the data volume). A thread with
 * none removes nothing, so a second call is a no-op. A failure is named in the returned notes and never thrown: the settle that calls
 * this has already gone out.
 */
export async function removeThreadContainers(docker: DockerRunner, threadId: string): Promise<string[]> {
  let ids: string[]
  try {
    ids = await containersOf(docker, threadId)
  } catch (error) {
    return [`containers not listed: ${message(error)}`]
  }
  const notes: string[] = []
  for (const id of ids) {
    try {
      await docker.run(['rm', '-fv', id])
      notes.push(`removed container ${id}`)
    } catch (error) {
      notes.push(`container ${id} not removed: ${message(error)}`)
    }
  }
  return notes
}

/** The lines a sandboxed thread's brief ends with, so the thread runs its dev servers, installs and tests in the container, on the ports the container publishes. */
export function sandboxBriefNote(containerId: string, worktreeDir: string, ports: PortRange | null): string {
  const portLine = ports === null ? '' : ` The container publishes host ports ${ports.first} to ${ports.last} to the same ports inside: start a dev server on one of ports ${ports.first} to ${ports.last} (bind 0.0.0.0), and report its tailnet URL, made with \`~/.claude/hooks/tailnet-url.sh ${ports.first}\`.`
  return `Sandbox: this repo runs threads in containers. Run dev servers, installs and tests inside container ${containerId} with \`docker exec -w ${worktreeDir} ${containerId} <command>\`; the worktree is mounted at ${worktreeDir}.${portLine} Docketship removes the container when this thread settles.`
}
