import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@proxyshard/shardx-ui-kit";
import { Field } from "../../../../shared/ui/Field";
import { SelectField, optionsOf } from "../../../../shared/ui/SelectField";
import { CPU_OPTIONS, MEMORY_OPTIONS, REFRESH_RATE_OPTIONS } from "../../../../shared/constants";
import { useT } from "../../../../shared/i18n";
import { useGpuCompat } from "../../../../shared/model/gpuCompat";
import { useBundledCatalog } from "../../../../entities/catalog/model/catalogStore";
import { CatalogUaField } from "./CatalogUaField";
import { AndroidCatalogUaField } from "./AndroidCatalogUaField";
import { AppTemplateUaField } from "./AppTemplateUaField";
import {
  catalogClearOverride, catalogEngineVersion, uaEditBaseSource,
  engineMajorFromVersion, uaEditConfig, uaClearOverride, uaRestoredBaseline,
  type UaOverrideBaseSource,
} from "../../../../entities/profile";
import type { FieldProps } from "./types";

type HostHardware = { os: string; cores: number; memory_gb: number };

/** What this computer really has. Null while it is being asked. */
function useHostHardware(): HostHardware | null {
  const [hw, setHw] = useState<HostHardware | null>(null);
  useEffect(() => {
    invoke<HostHardware>("host_hardware").then(setHw).catch(() => setHw(null));
  }, []);
  return hw;
}

export function HardwareFields({ f, u, os, template }: FieldProps & { os?: string; template?: boolean }) {
  const t = useT();
  const host = useHostHardware();
  const caps = useGpuCompat((s) => s.caps);
  const engineMajor = engineMajorFromVersion(caps?.engine_version);
  const snapshot = useBundledCatalog();
  const engine = catalogEngineVersion(caps);
  // Manual UA override (Phase 4.3c.6): the first hand edit captures the UA
  // in effect before it as the baseline. Its provenance is the three-way
  // catalog decision (Phase 5.4.3.2): a selection that regenerates and
  // byte-matches is catalog (outranking a bound GPU preset, which never
  // replaced the UA); a selection that regenerates differently was
  // superseded and the ordinary donor/stored/engine-default priority
  // applies; a selection whose derivation cannot be established right
  // now (catalog still loading, engine unknown, stale release) retains
  // a guarded catalog baseline, so Clear can never fall through to the
  // generic restore for it. Later edits preserve the captured baseline.
  const baseSource: UaOverrideBaseSource = template
    ? "engine-default"
    : uaEditBaseSource({
        snapshot,
        engine,
        cfg: f.ua_config,
        currentUa: f.user_agent,
        donorBound: !!f.gpu_preset_id,
        existingProfile: !!f.id,
      });
  const onUaChange = (v: string) => {
    u("user_agent", v);
    // A template/donor editing session changes the donor UA only: it must
    // never create live-profile override privileges (Commit 2 correction).
    if (template) return;
    const next = uaEditConfig(f.ua_config, f.user_agent, baseSource, f.ua_config_unparsed);
    if (next !== f.ua_config) u("ua_config", next);
  };
  const override = !template && f.ua_config?.custom_override === true;
  // A catalog baseline clears ONLY by re-derivation (Phase 5.4.3.2): the
  // selection must regenerate eligible under the installed engine and
  // byte-match the captured baseline. The token-alignment restore below
  // serves every non-catalog baseline and is never used for catalog ones.
  const isCatalogBase = override && f.ua_config?.override_base?.source === "catalog";
  const catalogClear = isCatalogBase ? catalogClearOverride(f.ua_config, snapshot, engine) : null;
  const clearable =
    override && (isCatalogBase ? catalogClear?.ok === true : uaRestoredBaseline(f.ua_config, engineMajor) != null);
  const onClearOverride = () => {
    if (isCatalogBase) {
      if (!catalogClear?.ok) return;
      u("user_agent", catalogClear.user_agent);
      u("ua_config", catalogClear.ua_config);
      return;
    }
    const cleared = uaClearOverride(f.ua_config, engineMajor);
    if (!cleared) return;
    u("user_agent", cleared.user_agent);
    u("ua_config", cleared.ua_config);
  };
  // Offered only on a profile that claims this very operating system. A
  // Windows profile reporting a Mac's core count, or a Mac one reporting a
  // number no Mac ships, is a worse tell than the rounded guess it replaces.
  const canUseReal = !!host && !!os && os === host.os;
  // An entry of its own, named for what it is, so picking the number this
  // computer really has is something the operator does on purpose — the
  // plain numbers beside it stay what they were. Worth saying out loud
  // because every profile that takes it answers alike, which ties them to
  // each other; that is the trade and it should be visible.
  const withReal = (values: number[], real: number, badge: string) =>
    canUseReal && real > 0
      ? [
          { value: real, label: `${real}`, badge: { label: badge, color: "information" as const } },
          ...optionsOf(values.filter((v) => v !== real)),
        ]
      : optionsOf(values);
  return (
    <>
      <Field label={t("inlineEditor.userAgentLabel")} value={f.user_agent} onChange={onUaChange} mono />
      {override && (
        <div className="flex flex-col items-start gap-2 -mt-2">
          <p className="m-0 text-secondary text-text-soft-400">{t("uaOverride.note")}</p>
          {clearable ? (
            <Button size="xsmall" variant="neutral" mode="stroke" onClick={onClearOverride}>
              {t("uaOverride.clear")}
            </Button>
          ) : isCatalogBase && catalogClear && !catalogClear.ok ? (
            <p className="m-0 text-secondary text-text-soft-400">{catalogClear.error}</p>
          ) : (
            <p className="m-0 text-secondary text-text-soft-400">{t("uaOverride.baseMissing")}</p>
          )}
        </div>
      )}

      {!template && <CatalogUaField f={f} u={u} />}
      {!template && <AndroidCatalogUaField f={f} u={u} />}
      {!template && <AppTemplateUaField f={f} u={u} />}

      <div className="grid grid-cols-2 gap-[12px]">
        <SelectField
          label={t("inlineEditor.cpuLabel")}
          value={f.hardware_concurrency}
          onChange={(v) => u("hardware_concurrency", v)}
          options={withReal(CPU_OPTIONS, host?.cores ?? 0, t("profileForm.realHardware"))}
        />
        <SelectField
          label={t("inlineEditor.memoryLabel")}
          value={f.device_memory}
          onChange={(v) => u("device_memory", v)}
          options={withReal(MEMORY_OPTIONS, host?.memory_gb ?? 0, t("profileForm.realHardware"))}
        />
      </div>

      <SelectField
        label={t("inlineEditor.refreshRateLabel")}
        value={f.refresh_rate}
        onChange={(v) => u("refresh_rate", v)}
        options={optionsOf(REFRESH_RATE_OPTIONS, (v) => `${v} Hz`)}
      />
      <p className="m-0 -mt-2 text-secondary text-text-soft-400">
        {t("inlineEditor.refreshRateHelp")}
      </p>
    </>
  );
}
