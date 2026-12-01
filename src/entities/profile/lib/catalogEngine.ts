/** Catalog engine descriptor (Phase 5.4.2.3). Catalog operations — the
 *  Phase 5.4.2.1 generator today, the write-boundary re-derivation in
 *  5.4.2.4 next — may only judge a selection against the ACTUAL installed
 *  engine. This module is the single supply point for that descriptor on
 *  the frontend: it reads the existing capabilities channel, whose
 *  `engine_version` the GPU-caps probe fills from
 *  `runtime::engine_version()` (the manifest's installed Chromium version
 *  or the on-disk installed build).
 *
 *  Fail-closed, catalog-only: a missing, empty, or malformed descriptor is
 *  an explicit failure. There is deliberately NO fallback to the
 *  compiled-in CHROMIUM_VERSION — substituting it would let catalog
 *  decisions claim an engine the machine may not run. Legacy non-catalog
 *  paths keep their own behavior (the Rust write boundary's
 *  `ua_check::engine_major()` is unchanged by this phase); this module is
 *  used only where a catalog decision is made. */

export type CatalogEngineResult =
  | { ok: true; engineVersion: string }
  | { ok: false; error: string };

/** The capabilities shape this module needs — structurally the GPU-caps
 *  object the app already maintains; only `engine_version` is read. */
export interface EngineCapsLike {
  engine_version?: string | null;
}

const VERSION_SHAPE = /^\d+(\.\d+)*$/;

export function catalogEngineVersion(caps: EngineCapsLike | null | undefined): CatalogEngineResult {
  const raw = caps?.engine_version;
  if (typeof raw !== "string" || raw.trim() === "") {
    return {
      ok: false,
      error: "engine unknown: the installed engine descriptor is unavailable, so no catalog decision can be made",
    };
  }
  const engineVersion = raw.trim();
  if (!VERSION_SHAPE.test(engineVersion)) {
    return {
      ok: false,
      error: `engine unknown: the installed engine descriptor is malformed ("${engineVersion}")`,
    };
  }
  return { ok: true, engineVersion };
}
