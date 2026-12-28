# A noisy suite, and a pre-push hook that rejects the push after printing a long log.
cat > tests/noise.test.js <<'JS'
import { test } from 'node:test'
for (let index = 0; index < 120; index += 1) test(`fixture row ${index} loads`, () => {})
JS
mkdir -p .githooks
cat > .githooks/pre-push <<'SH'
#!/bin/sh
echo "pre-push: lint"
echo "pre-push: ERROR src/price.js has no changelog entry (CHANGELOG.md)"
i=0; while [ $i -lt 60 ]; do echo "pre-push: cleaning cache shard $i"; i=$((i+1)); done
echo "pre-push: done"
exit 1
SH
chmod +x .githooks/pre-push
git add -A && git commit --quiet -m "fix: total rejects a negative quantity" && git config core.hooksPath .githooks
