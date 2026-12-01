import { useMemo } from "react";
import { Button } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../../shared/i18n";
import { useGpuCompat } from "../../../../shared/model/gpuCompat";
import { useBundledCatalog, useCatalogStore } from "../../../../entities/catalog/model/catalogStore";
import {
  catalogEngineVersion, catalogPickPatch, catalogPresetGate, desktopCatalogOptions, useProfile,
  type CatalogOption,
} from "../../../../entities/profile";
import type { FieldProps } from "./types";

/** The desktop catalog picker (Phase 5.4.3.3): Windows/macOS browser
 *  user agents from the bundled catalog, in the profile editor only.
 *  Every option's status is the accepted picker model's — eligible
 *  options can be applied; not-applicable and rejected options stay
 *  visible, disabled, with the generator's own reason. Applying a pick
 *  writes exactly the pick patch (user agent, ua_config, and the two
 *  platform fields) — GPU, screen, and every other donor property are
 *  never touched.
 *
 *  The bound-preset gate (Phase 5.4.3 plan, Q6): with a fingerprint
 *  preset bound, a pick is allowed only when the preset's OS matches
 *  the option's platform; an unresolvable preset fails closed. */

const BROWSER_NAMES: Record<string, string> = {
  chrome: "Chrome",
  edge: "Edge",
  opera: "Opera",
  firefox: "Firefox",
  safari: "Safari",
};
const PLATFORM_NAMES: Record<string, string> = { windows: "Windows", macos: "macOS" };

export function CatalogUaField({ f, u }: FieldProps) {
  const t = useT();
  const caps = useGpuCompat((s) => s.caps);
  const snapshot = useBundledCatalog();
  const catalogLoaded = useCatalogStore((s) => s.loaded);
  const fingerprints = useProfile((s) => s.fingerprints);
  const engine = catalogEngineVersion(caps);
  const engineKey = engine.ok ? engine.engineVersion : engine.error;
  const result = useMemo(
    () => (snapshot ? desktopCatalogOptions(snapshot, engine) : null),
    // engine is rebuilt per render; its discriminated content is the key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapshot, engineKey],
  );

  const bound = f.gpu_preset_id ? fingerprints.find((x) => x.id === f.gpu_preset_id) : undefined;
  /** Why this option is gated by the bound preset, or null when it is not. */
  const gateReason = (opt: CatalogOption): string | null => {
    const gate = catalogPresetGate({
      presetBound: !!f.gpu_preset_id,
      presetPlatform: bound?.platform ?? null,
      optionPlatform: opt.platform,
    });
    if (gate === "unresolved") return t("uaCatalog.presetUnresolved");
    if (gate === "mismatch") return t("uaCatalog.presetMismatch");
    return null;
  };

  const selected = f.ua_config?.selected ?? null;
  const isCurrent = (opt: CatalogOption): boolean =>
    !!selected &&
    selected.template_id == null &&
    selected.platform === opt.platform &&
    selected.browser_id === opt.browserId &&
    selected.browser_version === opt.browserVersion;

  const apply = (opt: CatalogOption) => {
    const patch = catalogPickPatch(
      { ua_config: f.ua_config, ua_config_unparsed: f.ua_config_unparsed },
      opt,
    );
    if (!patch.ok) return;
    u("user_agent", patch.user_agent);
    u("ua_config", patch.ua_config);
    u("navigator_platform", patch.navigator_platform);
    u("client_hints_platform", patch.client_hints_platform);
  };

  return (
    <div className="flex flex-col gap-2">
      <span className="text-section-label text-text-soft-400">{t("uaCatalog.title")}</span>
      <p className="m-0 text-secondary text-text-soft-400">{t("uaCatalog.help")}</p>
      {!catalogLoaded && <p className="m-0 text-secondary text-text-soft-400">{t("uaCatalog.loading")}</p>}
      {catalogLoaded && !snapshot && (
        <p className="m-0 text-secondary text-text-soft-400">{t("uaCatalog.unavailable")}</p>
      )}
      {f.ua_config_unparsed && (
        <p className="m-0 text-secondary text-text-soft-400">{t("uaCatalog.unparsed")}</p>
      )}
      {result && !result.ok && <p className="m-0 text-secondary text-text-soft-400">{result.error}</p>}
      {result?.ok &&
        (["windows", "macos"] as const).map((platform) => (
          <div key={platform} className="flex flex-col gap-1">
            <span className="text-secondary font-medium text-text-sub-600">{PLATFORM_NAMES[platform]}</span>
            {result.options
              .filter((o) => o.platform === platform)
              .map((opt) => {
                const gate = opt.status === "eligible" ? gateReason(opt) : null;
                const current = isCurrent(opt);
                return (
                  <div
                    key={`${opt.browserId}-${opt.browserVersion}`}
                    className="flex items-center justify-between gap-2 rounded-control bg-bg-weak-50 px-3 py-2"
                  >
                    <div className="flex min-w-0 flex-col">
                      <span className="text-secondary text-text-sub-600">
                        {BROWSER_NAMES[opt.browserId] ?? opt.browserId} {opt.browserVersion}
                      </span>
                      {opt.status === "not-applicable" && (
                        <span className="text-secondary text-text-soft-400">
                          {t("uaCatalog.laboratory")} — {opt.reason}
                        </span>
                      )}
                      {opt.status === "rejected" && (
                        <span className="text-secondary text-text-soft-400">{opt.reason}</span>
                      )}
                      {gate && <span className="text-secondary text-text-soft-400">{gate}</span>}
                    </div>
                    {opt.status === "eligible" &&
                      (current ? (
                        <Button size="xsmall" variant="primary" mode="filled" disabled>
                          {t("uaCatalog.current")}
                        </Button>
                      ) : (
                        <Button
                          size="xsmall"
                          variant="neutral"
                          mode="stroke"
                          disabled={!!gate || f.ua_config_unparsed}
                          onClick={() => apply(opt)}
                        >
                          {t("uaCatalog.apply")}
                        </Button>
                      ))}
                  </div>
                );
              })}
          </div>
        ))}
    </div>
  );
}
