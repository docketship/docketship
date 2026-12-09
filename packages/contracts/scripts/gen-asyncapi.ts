// Writes packages/contracts/asyncapi.yaml from the zod schemas:
// node --experimental-strip-types packages/contracts/scripts/gen-asyncapi.ts
import { writeFileSync } from 'node:fs'
import { z } from 'zod'
import { AgentToHubSchema, HubToAgentSchema } from '../src/index.ts'

const indent = (text: string, n: number): string =>
  text
    .split('\n')
    .map((line) => ' '.repeat(n) + line)
    .join('\n')

// JSON is valid YAML, so the generated schemas go in as indented JSON.
const schemaOf = (schema: z.ZodType): string => {
  const { $schema: _draft, ...rest } = z.toJSONSchema(schema, { target: 'draft-7' })
  return indent(JSON.stringify(rest, null, 2), 6)
}

/** The full asyncapi.yaml text, built from the zod schemas. */
export const generateAsyncApi = (): string => `asyncapi: 3.1.0
info:
  title: Docketship hub-agent link
  version: 1.0.0
  description: One WebSocket per machine. Every message is a JSON text frame with "v" (schema version, 1) and "kind". Generated from packages/contracts/src/index.ts by packages/contracts/scripts/gen-asyncapi.ts.
servers:
  hub:
    host: hub.example.invalid
    protocol: wss
channels:
  agentToHub:
    address: /agent-link
    description: Frames the agent sends to the hub.
    messages:
      agentToHub:
        $ref: '#/components/messages/AgentToHub'
  hubToAgent:
    address: /agent-link
    description: Frames the hub sends to the agent.
    messages:
      hubToAgent:
        $ref: '#/components/messages/HubToAgent'
operations:
  agentSends:
    action: send
    channel:
      $ref: '#/channels/agentToHub'
  hubReceives:
    action: receive
    channel:
      $ref: '#/channels/agentToHub'
  hubSends:
    action: send
    channel:
      $ref: '#/channels/hubToAgent'
  agentReceives:
    action: receive
    channel:
      $ref: '#/channels/hubToAgent'
components:
  messages:
    AgentToHub:
      name: AgentToHub
      contentType: application/json
      payload:
        $ref: '#/components/schemas/AgentToHub'
    HubToAgent:
      name: HubToAgent
      contentType: application/json
      payload:
        $ref: '#/components/schemas/HubToAgent'
  schemas:
    AgentToHub:
${schemaOf(AgentToHubSchema)}
    HubToAgent:
${schemaOf(HubToAgentSchema)}
`

if (import.meta.main) writeFileSync(new URL('../asyncapi.yaml', import.meta.url), generateAsyncApi())
