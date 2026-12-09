// docketship#4256: the errors the agent link throws for a hub-to-agent command carry the machine, the command's `kind` and (for a timeout) the wait, as fields of their own.
// A failed `delivery.<rule>` journal event copies them into its `output`, so a reader sees which agent and which command did not answer. The fields are not on Feathers' `data`, so the HTTP error body is unchanged.
import { Timeout, Unavailable } from '@feathersjs/errors'

/** What an agent command failure names: the machine, the hub-to-agent message `kind`, and the wait in ms when the agent did not reply in time. */
export interface AgentCommandFailure {
  machineId: string
  command: string
  timeoutMs?: number
}

/** The agent did not reply to `command` within `timeoutMs`. */
export class AgentCommandTimeout extends Timeout implements AgentCommandFailure {
  readonly machineId: string
  readonly command: string
  readonly timeoutMs: number
  constructor(machineId: string, command: string, timeoutMs: number) {
    super(`The agent did not reply within ${timeoutMs} ms`)
    this.machineId = machineId
    this.command = command
    this.timeoutMs = timeoutMs
  }
}

/** `command` could not go to `machineId`'s agent: it is not connected, or the socket refused the send. */
export class AgentCommandUnavailable extends Unavailable implements AgentCommandFailure {
  readonly machineId: string
  readonly command: string
  constructor(message: string, machineId: string, command: string) {
    super(message)
    this.machineId = machineId
    this.command = command
  }
}

/** The agent's connection closed while a command waited for its reply. */
export class AgentDisconnected extends Unavailable {
  constructor() {
    super('The agent disconnected before it replied')
  }
}

/** docketship#5006: the machine's agent is not connected (a sleeping or unreachable machine, or one the heartbeat dropped), as against a connected agent that failed the command. */
export class AgentNotConnected extends AgentCommandUnavailable {}

/** docketship#5006: true when `error` says the command's machine is offline: it was not connected, or its connection closed while the command waited. A delivery holds such a command for the machine's return instead of counting it as a failed attempt. */
export const isMachineOffline = (error: unknown): boolean => error instanceof AgentNotConnected || error instanceof AgentDisconnected

/** True when the hub got no answer because the command or its reply was lost on the way (not sent, or the connection closed), as against the agent answering with an error. */
export const lostOnTheLink = (error: unknown): boolean => error instanceof AgentCommandUnavailable || error instanceof AgentDisconnected

/** docketship#4467: true when the agent answered that T3 may have run the command (its call timed out or its socket dropped), so the hub knows nothing of the thread it launched. */
export const unknownOutcome = (error: unknown): boolean => typeof error === 'object' && error !== null && 'data' in error && (error as { data?: { outcome?: unknown } }).data?.outcome === 'unknown'

/** The agent command fields `error` carries, or undefined for any other error. */
export function agentCommandFailure(error: unknown): AgentCommandFailure | undefined {
  if (error instanceof AgentCommandTimeout) return { machineId: error.machineId, command: error.command, timeoutMs: error.timeoutMs }
  if (error instanceof AgentCommandUnavailable) return { machineId: error.machineId, command: error.command }
  return undefined
}

/** The error a command to a machine whose agent is not connected rejects with. */
export const agentNotConnected = (machineId: string, command: string): AgentCommandUnavailable =>
  new AgentNotConnected(`The agent of machine ${machineId} is not connected`, machineId, command)
