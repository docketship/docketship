// The docketship mark (logo variant B, the owner, 2026-12-01): a square-ish lowercase d with a 45-degree arrow cut
// through its bowl, slants on the bowl's top-left, the stem top and the bottom-right. Outside corners round at 3 of
// 100 grid units, the arrow's at 2. The same path is committed as reqts/mockups/logo-header-shots/docketship-mark.svg; the fill is
// currentColor so the mark takes the header's text colour in Light and Dark.
import type { CSSProperties, JSX } from 'react'
import { MARK_PATH } from './logo-mark-path.js'

/** The mark, sized by the caller; 52 x 76 grid units, so its height is the d's ascender-to-baseline height. */
export function LogoMark({ style, title }: { style?: CSSProperties; title?: string }): JSX.Element {
  return (
    <svg viewBox="24 10 52 76" fill="currentColor" role={title === undefined ? undefined : 'img'} aria-hidden={title === undefined ? true : undefined} aria-label={title} style={style}>
      <path d={MARK_PATH} />
    </svg>
  )
}
