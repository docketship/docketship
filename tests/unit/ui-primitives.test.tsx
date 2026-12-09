// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Button } from '../../src/page/components/ui/button.js'

// #1857 step 1: the shared primitive the page's buttons compose.
describe('Button', () => {
  it.each(['ghost', 'ghost-muted', 'link'] as const)('the %s variant sets a transparent background so a <button> does not render the browser grey fill', (variant) => {
    render(<Button variant={variant}>Go</Button>)
    expect(screen.getByRole('button', { name: 'Go' }).className).toContain('bg-transparent')
  })
})
