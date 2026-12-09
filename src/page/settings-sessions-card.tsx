import { formatAge } from './rows-model.js'



/** `5m ago`, `3d ago`, or `just now`. */
export const ago = (iso: string, now: string): string => {
  const age = formatAge(iso, now)
  return age === 'just now' ? age : `${age} ago`
}

