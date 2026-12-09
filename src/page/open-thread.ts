/** Brings a thread forward: a web address opens in a new tab, a T3 link replaces the page's location. */
export const openThreadLink = (url: string): void => {
  if (/^https?:/i.test(url)) window.open(url, '_blank', 'noreferrer')
  else window.location.href = url
}
