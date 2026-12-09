import { fireEvent, screen, within } from '@testing-library/react'
import { expect } from 'vitest'

/**
 * Opens the frame's MORE menu and checks that the page's links sit in the frame's own menu panel, beside the theme
 * switch at its foot. A page that wraps its links in a second positioned panel covers the frame's panel, and the
 * theme switch disappears behind it (the owner, 2026-12-03, on /priority).
 */
export function expectMoreMenuHoldsTheme(link: string): void {
  fireEvent.click(screen.getByRole('button', { name: /^MORE/ }))
  const theme = screen.getByRole('group', { name: 'Theme' })
  const panel = theme.parentElement?.parentElement
  expect(panel).toBeTruthy()
  expect(within(panel as HTMLElement).getByRole('link', { name: link }).parentElement).toBe(panel)
}
