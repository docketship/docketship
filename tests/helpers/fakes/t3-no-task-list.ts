// #4375: a loopback stand-in for a T3 with no `scheduledTasks.list` (0.1.11-nightly), and the database that still names each task's thread.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { WebSocketServer } from 'ws'
import { tmpDir } from '../tmp.js'

interface Frame {
  _tag: string
  id?: string
  tag?: string
  payload?: { id?: string }
}

/** The path of a T3 database whose `scheduled_tasks` table holds `rows`. */
export function taskDb(rows: ReadonlyArray<{ id: string; title: string; threadId: string | null }>): string {
  const path = join(tmpDir('dk-no-list-'), 'statev2.sqlite')
  const db = new DatabaseSync(path)
  db.exec('create table scheduled_tasks (task_id text primary key, title text not null, thread_id text, enabled integer not null, created_by text, schedule_json text)')
  // docketship#4458: a stop deletes only a check-back, so every fixture row is an agent-created non-webhook task.
  for (const row of rows) db.prepare('insert into scheduled_tasks values (?, ?, ?, 1, ?, ?)').run(row.id, row.title, row.threadId, 'agent', '{"type":"once"}')
  db.close()
  return path
}

/** Answers the websocket ticket and the RPC socket as that T3 does: the list call is an unknown tag, the delete call answers. `deleted` holds each task id it was told to delete. */
export async function t3WithoutTaskList(): Promise<{ url: string; deleted: string[]; close(): Promise<void> }> {
  const deleted: string[] = []
  const server = createServer((req, res) => {
    if (req.url === '/api/auth/websocket-ticket') return void res.end(JSON.stringify({ ticket: 'ticket' }))
    res.writeHead(404).end('{}')
  })
  const sockets = new WebSocketServer({ server })
  sockets.on('connection', (socket) => {
    socket.on('message', (data) => {
      const parsed = JSON.parse(String(data)) as Frame | Frame[]
      for (const frame of Array.isArray(parsed) ? parsed : [parsed]) {
        if (frame._tag === 'Ping') socket.send(JSON.stringify({ _tag: 'Pong' }))
        if (frame._tag !== 'Request') continue
        const exit =
          frame.tag === 'scheduledTasks.delete'
            ? { _tag: 'Success', value: { id: frame.payload?.id } }
            : { _tag: 'Failure', cause: [{ _tag: 'Die', defect: `Unknown request tag: ${frame.tag}` }] }
        if (frame.tag === 'scheduledTasks.delete') deleted.push(String(frame.payload?.id))
        socket.send(JSON.stringify({ _tag: 'Exit', requestId: frame.id, exit }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    deleted,
    close: async () => {
      for (const socket of sockets.clients) socket.terminate()
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    },
  }
}
