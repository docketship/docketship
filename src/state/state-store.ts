// docketship#961: the interfaces and constants live in src/ports/state-store.ts so packages/core can import them; this re-export keeps the existing callers.
export * from '../ports/state-store.ts'
