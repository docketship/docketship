/**
 * Ported from t3code `apps/web/src/lib/utils.ts` (the `cn` export only).
 * T3's version imports `cx` from `class-variance-authority` rather than `clsx` directly; `cva`
 * re-exports `clsx` under that name, and `class-variance-authority` is already a picker
 * dependency (select.tsx/button.tsx both use its `cva()`), so this keeps that import instead of
 * adding a separate `clsx` dependency for the same function.
 */
import { type CxOptions, cx } from 'class-variance-authority'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: CxOptions): string {
  return twMerge(cx(inputs))
}
