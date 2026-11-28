/** Pure `_meta` merge for `toStored` (Phase 4.3c.1a). Kept in a leaf module
 *  so the unit runner can test it directly. */

/// Merge the profile's existing `_meta` under the freshly built one: the
/// built fields win, the conditional flags (real_gpu / color /
/// android_media / screen_custom) are removed again when the built meta
/// omits them, and every other key the stored profile carries — known or
/// unknown, e.g. created_at, pinned, future fields — survives the edit.
/// This holds whether or not the edit kept the same fingerprint template:
/// `_meta` belongs to the profile, not to the template.
export function mergeProfileMeta(prevMeta: any, built: any): any {
  const prev = prevMeta && typeof prevMeta === "object" && !Array.isArray(prevMeta) ? prevMeta : {};
  const out: any = { ...prev, ...built };
  for (const flag of ["real_gpu", "color", "android_media", "screen_custom"]) {
    if (!(flag in built)) delete out[flag];
  }
  return out;
}
