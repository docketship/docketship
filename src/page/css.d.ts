// TypeScript 6+ checks side-effect imports by default (noUncheckedSideEffectImports); Vite bundles main.tsx's `import './styles.css'`.
declare module '*.css'
