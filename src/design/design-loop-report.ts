// docketship#2972 (epic #2389): the page `docketship design loop` writes beside `loop.json`, so the owner reads the run round by round. Pure: it turns a `LoopRecord` and the PNG names each round's directory holds into HTML. reqts/design-loop.md.
import type { LoopRecord, RoundRecord } from './design-loop.ts'

/** The PNG file names a round's screenshots directory holds, keyed by round number. */
type RoundShots = ReadonlyMap<number, { dir: string; files: readonly string[] }>

const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const figures = (shots: { dir: string; files: readonly string[] } | undefined): string =>
  shots === undefined || shots.files.length === 0
    ? '<p class="none">no screenshots</p>'
    : shots.files.map((file) => `<figure><img src="${escapeHtml(`${encodeURIComponent(shots.dir)}/${encodeURIComponent(file)}`)}" alt="${escapeHtml(file)}" loading="lazy"><figcaption>${escapeHtml(file)}</figcaption></figure>`).join('')

const scoresOf = (round: RoundRecord): string =>
  round.panel === null
    ? '<p class="scores">no scores</p>'
    : `<p class="scores">mean ${round.panel.mean} (${Object.entries(round.panel.scores).map(([id, score]) => `${escapeHtml(id)} ${score}`).join(', ')})</p>`

/** Each round's "before" is the screen as of the last kept round (the baseline until one is kept), so a reverted round is compared with what the loop still holds. */
export function renderLoopReport(record: LoopRecord, shots: RoundShots): string {
  let kept = 0
  const sections = record.rounds.map((round) => {
    const before = round.round === 0 ? '' : `<div class="before"><h3>Before (round ${kept})</h3>${figures(shots.get(kept))}</div>`
    const after = `<div class="after"><h3>${round.round === 0 ? 'Baseline' : 'After'}</h3>${figures(shots.get(round.round))}</div>`
    if (round.outcome === 'kept') kept = round.round
    return `<section id="round-${round.round}" class="round ${round.outcome}"><h2>Round ${round.round}: ${round.outcome}</h2><p class="reason">${escapeHtml(round.reason)}</p>${scoresOf(round)}${before}${after}</section>`
  })
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Design loop: ${escapeHtml(record.target)}</title>
<style>
:root { color-scheme: light dark; --kept: #1a7f37; --reverted: #b42318; --base: #57606a; }
body { font: 16px/1.5 system-ui, sans-serif; max-width: 80rem; margin: 0 auto; padding: 1rem; }
section.round { border-top: 4px solid var(--base); margin: 2rem 0; padding-top: .5rem; }
section.kept { border-color: var(--kept); } section.reverted { border-color: var(--reverted); }
.before, .after { display: inline-block; vertical-align: top; width: 48%; min-width: 18rem; }
figure { margin: 0 0 1rem; } img { max-width: 100%; border: 1px solid #8884; } figcaption { font-size: .875rem; }
</style></head><body>
<h1>Design loop: ${escapeHtml(record.target)}</h1>
<p>Stopped on ${record.stop === 'bar' ? `the bar (${record.bar})` : `the round limit (${record.maxRounds})`}. Best round ${record.bestRound}, mean ${record.best.mean}.</p>
${sections.join('\n')}
</body></html>
`
}
