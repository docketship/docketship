import { useEffect, useState } from 'react'

// docketship#5086: the four width bands of the /v2 home. `home-v2.css` steps down with `@media (max-width: <start - 1>px)`; a test keeps the two in step.
//   wide    >= 1440  the approved 1440 grid
//   desktop 1024-1439  the 1024 mockup
//   tablet  720-1023   the 768 mockup
//   phone   < 720      the 390 mockup
export type V2Band = 'wide' | 'desktop' | 'tablet' | 'phone'

export const V2_BAND_STARTS = { wide: 1440, desktop: 1024, tablet: 720 } as const

export function bandOf(width: number): V2Band {
  if (width >= V2_BAND_STARTS.wide) return 'wide'
  if (width >= V2_BAND_STARTS.desktop) return 'desktop'
  if (width >= V2_BAND_STARTS.tablet) return 'tablet'
  return 'phone'
}

const widthNow = (): number => (typeof window === 'undefined' ? V2_BAND_STARTS.wide : window.innerWidth)

/** The band of the window, for the markup CSS alone cannot change (the By repo rows). Starts at the first paint's band. */
export function useV2Band(): V2Band {
  const [band, setBand] = useState<V2Band>(() => bandOf(widthNow()))
  useEffect(() => {
    const on = (): void => setBand(bandOf(widthNow()))
    on()
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  return band
}
