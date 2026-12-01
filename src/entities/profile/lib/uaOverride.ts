import { parseUserAgent } from "./uaConsistency.ts";
import type { UaConfig, UaOverrideBaseSource } from "../model/types.ts";

/** Edit-time manual-override logic (Phase 4.3c.6, Commit 2). Pure and
 *  leaf-local so the repo's unit runner can test it; the UA field in the
 *  profile editor is the only caller.
 *
 *  The override is created by the EDIT, not reconstructed at save time:
 *  the first hand edit captures the UA in effect immediately before it as
 *  `override_base` (with its provenance source, tracked from form state —
 *  never inferred from the UA string). Later edits preserve the captured
 *  baseline untouched. `blocked` is the malformed-stored-config case: the
 *  stored block could not be parsed, so no config is created and the
 *  original block survives the save verbatim (Phase 4.3c.1a). */

export function uaEditConfig(
  cfg: UaConfig | null,
  currentUa: string,
  source: UaOverrideBaseSource,
  blocked: boolean,
): UaConfig | null {
  if (blocked) return cfg;
  if (cfg?.custom_override) return cfg;
  const base: UaConfig =
    cfg ?? { schema_version: 1, mode: "browser", selected: null, custom_override: false };
  return {
    ...base,
    custom_override: true,
    override_base: { user_agent: currentUa, source },
  };
}

/** The provenance of the UA in effect when the first hand edit lands
 *  (Phase 5.4.3.2 priority, GPT's ruling): a verified catalog-derived
 *  UA outranks a bound donor — a GPU-only pick never replaced the UA,
 *  so a catalog UA under a bound preset is still catalog-derived. The
 *  catalog verification itself (regenerate + byte-compare) lives in
 *  catalogPicker.catalogDerivedBaseline; this helper only orders the
 *  already-established facts. */
export function uaBaseSource(input: {
  catalogDerived: boolean;
  donorBound: boolean;
  existingProfile: boolean;
}): UaOverrideBaseSource {
  if (input.catalogDerived) return "catalog";
  if (input.donorBound) return "donor";
  if (input.existingProfile) return "stored";
  return "engine-default";
}

/** The UA a Clear override restores: the captured baseline, with its
 *  Chrome token aligned to the current installed engine major when the
 *  baseline is a Chromium UA from a different engine (GPT's rule: clear
 *  after an engine update restores a current-compatible baseline). The
 *  result is shown in the field before saving — nothing is transformed
 *  invisibly. Non-Chromium baselines restore verbatim. */
export function uaRestoredBaseline(cfg: UaConfig | null, engineMajor: number | null): string | null {
  const base = cfg?.override_base;
  if (!cfg?.custom_override || !base || typeof base.user_agent !== "string" || base.user_agent === "") {
    return null;
  }
  const parsed = parseUserAgent(base.user_agent);
  if (parsed.family !== "chromium" || parsed.major == null || engineMajor == null || parsed.major === engineMajor) {
    return base.user_agent;
  }
  return base.user_agent.replace(
    /(Chrome|Chromium|CriOS)\/\d+(?:\.\d+){3}/,
    (_m, token: string) => `${token}/${engineMajor}.0.0.0`,
  );
}

/** Clear override as a form patch, or null when clearing is not safe:
 *  no active override, or the baseline is missing/malformed — the caller
 *  shows a diagnostic instead of offering the action. The catalog
 *  selection and every other field are preserved. */
export function uaClearOverride(
  cfg: UaConfig | null,
  engineMajor: number | null,
): { user_agent: string; ua_config: UaConfig } | null {
  const restored = uaRestoredBaseline(cfg, engineMajor);
  if (!cfg || restored == null) return null;
  const { override_base: _dropped, ...rest } = cfg;
  return {
    user_agent: restored,
    ua_config: { ...rest, custom_override: false },
  };
}

/** Complete-preset confirmation (Phase 4.3c.6, Commit 4): applying a
 *  complete fingerprint preset replaces the effective UA with the
 *  preset's, so an active manual override ends — the flag clears and the
 *  captured baseline is removed. The catalog selection and origin are
 *  preserved; the preset UA becomes the effective baseline implicitly:
 *  the next hand edit captures IT as the new override_base. Identity
 *  when no override is active — a preset confirmation never fabricates
 *  override state. */
export function uaConfigAfterPreset(cfg: UaConfig | null): UaConfig | null {
  if (!cfg?.custom_override) return cfg;
  const { override_base: _dropped, ...rest } = cfg;
  return { ...rest, custom_override: false };
}

/** Materialization (Commit 2 correction): a donor payload — a fingerprint
 *  library entry or template — is NOT a live profile, so neither a
 *  manual-override privilege nor a legacy classification recorded in it
 *  may carry into a profile created from it: the override would exempt an
 *  unexamined donor UA from the engine-major check (H2), and a legacy
 *  origin would put the new profile under the legacy H1-only policy —
 *  both bypass the donor-materialization rule. The materialized profile
 *  is a normal donor profile: origin "donor" unconditionally,
 *  custom_override false, no override_base; the catalog selection and
 *  the remaining fields are preserved. The donor payload itself is never
 *  modified — a hand override made later, directly in the live profile,
 *  is the only way a profile earns the exemption. A null config stays
 *  null (first-save provenance writing is Commit 3's). */
export function uaMaterializedConfig(cfg: UaConfig | null): UaConfig | null {
  if (!cfg) return cfg;
  const { override_base: _dropped, ...rest } = cfg;
  return { ...rest, custom_override: false, origin: "donor" };
}
