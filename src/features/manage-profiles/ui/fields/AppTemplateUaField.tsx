import { useMemo } from "react";
import { Button } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../../shared/i18n";
import { useGpuCompat } from "../../../../shared/model/gpuCompat";
import { useBundledCatalog, useCatalogStore } from "../../../../entities/catalog/model/catalogStore";
import {
  appTemplateOptionIsCurrent, appTemplateOptions, appTemplatePickPatch, catalogEngineVersion,
  catalogPresetGate, useProfile, type AppTemplateOption,
} from "../../../../entities/profile";
import type { FieldProps } from "./types";

/** The verified application template picker (Phase 5.4.5.2): application
 *  user agents from the bundled catalog's template records, in the
 *  profile editor only. It consumes the accepted appTemplateOptions
 *  model as-is — every status and reason is the authoritative
 *  generator's, never a second compatibility system. Only ELIGIBLE
 *  verified templates can be applied; candidate records are visible
 *  with their not-verified explanation and never receive an Apply
 *  action. Applying a pick writes exactly the pick patch (user agent,
 *  ua_config, and the two platform fields); the assigned fingerprint
 *  preset gates picks to the template's platform, exactly as the
 *  browser pickers gate to their own OS. */

const APP_NAMES: Record<string, string> = {
  facebook: "Facebook",
  instagram: "Instagram",
  messenger: "Messenger",
};

const PLATFORM_NAMES: Record<string, string> = {
  android: "Android",
  ios: "iOS",
  windows: "Windows",
  macos: "macOS",
};

export function AppTemplateUaField({ f, u }: FieldProps) {
  const t = useT();
  const caps = useGpuCompat((s) => s.caps);
  const snapshot = useBundledCatalog();
  const catalogLoaded = useCatalogStore((s) => s.loaded);
  const fingerprints = useProfile((s) => s.fingerprints);
  const engine = catalogEngineVersion(caps);
  const engineKey = engine.ok ? engine.engineVersion : engine.error;
  const result = useMemo(
    () => (snapshot ? appTemplateOptions(snapshot, engine) : null),
    // engine is rebuilt per render; its discriminated content is the key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapshot, engineKey],
  );

  const selected = f.ua_config?.selected ?? null;
  const bound = f.gpu_preset_id ? fingerprints.find((x) => x.id === f.gpu_preset_id) : undefined;
  const gateReason = (opt: AppTemplateOption): string | null => {
    const gate = catalogPresetGate({
      presetBound: !!f.gpu_preset_id,
      presetPlatform: bound?.platform ?? null,
      optionPlatform: opt.platform,
    });
    if (gate === "unresolved") return t("uaCatalog.presetUnresolved");
    if (gate === "mismatch") return t("uaCatalog.presetMismatch");
    return null;
  };

  const apply = (opt: AppTemplateOption) => {
    const patch = appTemplatePickPatch(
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
      <span className="text-section-label text-text-soft-400">{t("uaCatalog.appTitle")}</span>
      <p className="m-0 text-secondary text-text-soft-400">{t("uaCatalog.appHelp")}</p>
      {!catalogLoaded && <p className="m-0 text-secondary text-text-soft-400">{t("uaCatalog.loading")}</p>}
      {catalogLoaded && !snapshot && (
        <p className="m-0 text-secondary text-text-soft-400">{t("uaCatalog.unavailable")}</p>
      )}
      {f.ua_config_unparsed && (
        <p className="m-0 text-secondary text-text-soft-400">{t("uaCatalog.unparsed")}</p>
      )}
      {result && !result.ok && <p className="m-0 text-secondary text-text-soft-400">{result.error}</p>}
      {result?.ok && (
        <div className="flex flex-col gap-1">
          {result.options.map((opt) => {
            const gate = opt.status === "eligible" ? gateReason(opt) : null;
            const current = appTemplateOptionIsCurrent(selected, opt);
            return (
              <div
                key={opt.templateId}
                className="flex items-center justify-between gap-2 rounded-control bg-bg-weak-50 px-3 py-2"
              >
                <div className="flex min-w-0 flex-col">
                  <span className="text-secondary text-text-sub-600">
                    {APP_NAMES[opt.app] ?? opt.app} ({PLATFORM_NAMES[opt.platform] ?? opt.platform})
                  </span>
                  <span className="text-secondary text-text-soft-400">{opt.templateId}</span>
                  {opt.status === "eligible" && (
                    <span className="text-secondary text-text-soft-400">{t("uaCatalog.verified")}</span>
                  )}
                  {opt.status === "rejected" && (
                    <>
                      <span className="text-secondary text-text-soft-400">{t("uaCatalog.verifiedUnavailable")}</span>
                      <span className="text-secondary text-text-soft-400">{opt.reason}</span>
                    </>
                  )}
                  {opt.status === "not-applicable" && (
                    <span className="text-secondary text-text-soft-400">
                      {t("uaCatalog.notVerified")} — {opt.reason}
                    </span>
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
      )}
    </div>
  );
}
