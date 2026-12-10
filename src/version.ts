/** Replaced by tsup's `define` (`tsup.config.ts`) with the release tag the built commit carries (`gitTagVersion`); undeclared in tests and under tsx. */
declare const __PICKER_BUILD_ID__: string | undefined;

/** Replaced by tsup's `define` (`tsup.config.ts`) with pipecraft's tag for the built commit (`gitTagVersion`); undeclared in tests and under tsx. */
declare const __PICKER_VERSION__: string | undefined;

/**
 * Which release this bridge runs. The build stamps it from the git tag, so nothing in the
 * source names a version the tag on GitHub does not; `dev` when nothing stamped one.
 */
export const PICKER_VERSION: string = typeof __PICKER_VERSION__ === "string" ? __PICKER_VERSION__ : "dev";

/** LIVE-RELOAD (#79): which build this bridge runs. `dev` when nothing stamped one. */
export const BUILD_ID: string = typeof __PICKER_BUILD_ID__ === "string" ? __PICKER_BUILD_ID__ : "dev";

/** Replaced by tsup's `define` (`tsup.config.ts`) with `package.json`'s version; undeclared in tests and under tsx. */
declare const __DOCKETSHIP_PKG_VERSION__: string | undefined;

/** The public release version from `package.json`. `docketship --version` and the page footer show it; the git tag above is the build stamp beside it. */
export const ALPHA_VERSION: string = typeof __DOCKETSHIP_PKG_VERSION__ === 'string' ? __DOCKETSHIP_PKG_VERSION__ : '0.1.4'
