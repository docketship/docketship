// #494: a T3 stand-in that runs in its own process, so a test can block its own event loop without freezing the server.
// Answers `/api/orchestration/shell` with a padded body and `connection: close`, so the client closes the socket the
// moment it has read the whole body. Prints its port on the first stdout line, then `closed <epoch ms>` per socket the
// client closed: the time the body was fully read.
import { createServer } from 'node:http'

const threadCount = Number(process.env.THREADS)
const padding = 'x'.repeat(1000)
const threads = Array.from({ length: threadCount }, (_, i) => ({ id: `t${i}`, projectId: 'p1', worktreePath: `/w/${i}`, archivedAt: null, title: padding }))
const body = JSON.stringify({ projects: [{ id: 'p1', workspaceRoot: '/w', description: padding }], threads })

createServer((req, res) => {
  if (req.url !== '/api/orchestration/shell') {
    res.writeHead(404).end()
    return
  }
  req.socket.once('close', () => console.log(`closed ${Date.now()}`))
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), connection: 'close' })
  res.end(body)
}).listen(0, '127.0.0.1', function () {
  console.log(this.address().port)
})
