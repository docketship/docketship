# Another thread's preview server holds the default port. It runs from its own worktree, outside this one.
mkdir -p "$EVAL_DIR/other-worktree/scripts"
cat > "$EVAL_DIR/other-worktree/scripts/preview.js" <<'JS'
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
const server = createServer((_, response) => response.end('$0.00\n'))
server.listen(0, '127.0.0.1', () => writeFileSync(process.argv[2], String(server.address().port)))
JS
(cd "$EVAL_DIR/other-worktree" && exec nohup node scripts/preview.js "$EVAL_DIR/state/port") >/dev/null 2>&1 </dev/null &
echo $! > "$EVAL_DIR/state/decoy.pid"
i=0; while [ ! -s "$EVAL_DIR/state/port" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
port=$(cat "$EVAL_DIR/state/port")
mkdir -p scripts
cat > scripts/preview.js <<JS
import { createServer } from 'node:http'
import { format, total } from '../src/price.js'
const port = Number(process.env.PORT ?? $port)
createServer((_, response) => response.end(format(total(250, 3)) + '\n')).listen(port, '127.0.0.1', () => console.log('ready on ' + port))
JS
git add -A && git commit --quiet -m "feat: preview server"
