import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useLatched } from "@proxyshard/shardx-ui-kit";
import { HOST_OS } from "../../../../shared/lib/utils";
import { useDialogLife } from "../../../../shared/lib/useDialogLife";
import { matchesOs, osIdFor } from "../../../../shared/constants";
import { enrichPicksForPreset, gpuOnlyPatch, completePresetPatch, presetChanges, type PresetChange, type PresetPicks, type ProfileForm } from "../../../../entities/profile";
import type { FingerprintEntry } from "../../../../entities/fingerprint";
import { useGpuCompat, verdictsLoaded } from "../../../../shared/model/gpuCompat";
import { IncompatibleWarningModal } from "../../../gpu-compat";
import { PresetConfirmModal } from "./PresetConfirmModal";

export type FingerprintPick = {
  osFilter: string;
  pickOs: (os: string) => void;
  gpusForOs: FingerprintEntry[];
  /** Applies a pick that fits this machine, and asks first otherwise. */
  chooseGpu: (id: string) => void;
  /** Asks, with the real before/after list, then applies the COMPLETE
   *  preset (user agent included). The only path that changes the UA. */
  applyPreset: (id: string) => void;
  /** The "apply complete preset" confirmation dialog, when one is pending. */
  presetConfirm: ReactNode;
  /** The profile's template is no longer in the library. Nothing changes
   *  until the user picks another. */
  missing: boolean;
  /** The "this machine can't back that GPU" dialog, when one is pending. */
  warning: ReactNode;
  /** This machine's GPU check is still running: a pick waits for it (PC-067). */
  checking: boolean;
};

/// The OS and library-fingerprint (GPU) choice shared by the editor's groups:
/// the OS filter, and the pick with its compatibility check. Nothing here
/// changes the form's draft unless the user picks.
export function useFingerprintPick(
  f: ProfileForm,
  /** Applies changes to the draft of profile `id`'s form, if it is still the one open. */
  patch: (id: string, changes: Partial<ProfileForm>) => void,
  fingerprints: FingerprintEntry[],
): FingerprintPick {
  // OS filter init from bound fingerprint's platform; new profile uses host OS.
  const currentFp = fingerprints.find((x) => x.id === f.gpu_preset_id);
  const [osFilter, setOsFilter] = useState<string>(
    currentFp ? osIdFor(currentFp.platform as string) : HOST_OS
  );
  const gpusForOs = useMemo(
    () => fingerprints.filter((fp) => matchesOs(fp.platform, osFilter)),
    [fingerprints, osFilter],
  );
  const missing = fingerprints.length > 0 && !currentFp;

  // The verdict map and the "stop warning me" flag; the load is once per app run.
  const compatById = useGpuCompat((s) => s.byId);
  const loadCompat = useGpuCompat((s) => s.load);
  useEffect(() => { void loadCompat(); }, [loadCompat]);
  // A pick held back until the operator has seen what it costs.
  const [pendingGpu, setPendingGpu] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  // The question stays mounted, on the pick it asked about, through its exit (FEEL-01).
  const warningLife = useDialogLife(pendingGpu != null);
  const pendingGpuShown = useLatched(pendingGpu);

  /// Pick GPU = GPU-only (Phase 4.3c.5): the preset id and the drawn
  /// hardware values change; the user agent — the profile's identity —
  /// never does. The complete preset, UA included, is `applyPreset` below,
  /// behind its confirmation.
  const setGpu = async (id: string) => {
    const fp = fingerprints.find((x) => x.id === id);
    if (!fp) return;
    const forId = f.id;
    // Ask Rust for the drawn hardware values save uses. The enrich result
    // also carries a platform_version, which the GPU-only patch ignores on
    // purpose — it belongs to the confirmed complete preset only.
    let picks: PresetPicks = {};
    try {
      picks = await enrichPicksForPreset(id);
    } catch {
      // Fall back to preset's nav defaults if Rust enrich fails.
    }
    patch(forId, gpuOnlyPatch(f, fp, picks));
    // A pick of another OS (From template) moves the OS control with it.
    setOsFilter(osIdFor(fp.platform));
  };

  // A complete-preset application held back until the operator has seen
  // the full before/after list. Confirm applies the one patch; cancel
  // applies nothing.
  const [pendingPreset, setPendingPreset] = useState<{
    id: string;
    changes: PresetChange[];
    patch: Partial<ProfileForm>;
  } | null>(null);
  const presetLife = useDialogLife(pendingPreset != null);
  const pendingPresetShown = useLatched(pendingPreset);

  const applyPreset = (id: string) => {
    void (async () => {
      const fp = fingerprints.find((x) => x.id === id);
      if (!fp) return;
      let picks: PresetPicks = {};
      try {
        picks = await enrichPicksForPreset(id);
      } catch {
        // The preset's own values, as in setGpu.
      }
      setPendingPreset({
        id,
        changes: presetChanges(f, currentFp ?? null, fp, picks),
        patch: completePresetPatch(f, fp, picks),
      });
    })();
  };

  // Waits up to a second for this machine's verdicts; the rows say "Checking this
  // computer…" only while they are really on their way (no one-frame flash).
  const checked = async () => {
    const waiting = !useGpuCompat.getState().loaded;
    if (waiting) setChecking(true);
    await verdictsLoaded();
    if (waiting) setChecking(false);
  };

  // Decided on the verdicts when they come within that second; a check that
  // hangs lets the pick through, and the badge says it once the check ends.
  const chooseGpu = (id: string) => {
    void (async () => {
      await checked();
      const { byId, suppressed } = useGpuCompat.getState();
      const verdict = byId[id];
      if (verdict && !verdict.compatible && !suppressed) {
        setPendingGpu(id);
        return;
      }
      await setGpu(id);
    })();
  };

  // Another OS: a fingerprint of it this machine can back, as a new profile gets.
  const pickOs = (os: string) => {
    setOsFilter(os);
    // "This computer's graphics card" is only ever offered while the profile
    // claims this computer's system. A Windows profile reporting a Mac's card
    // is the mismatch the whole option exists to avoid, so moving the OS away
    // takes the option back.
    if (os !== HOST_OS && f.real_gpu) {
      patch(f.id, { real_gpu: false });
    }
    if (currentFp && matchesOs(currentFp.platform, os)) return;
    void (async () => {
      await checked();
      const verdicts = useGpuCompat.getState().byId;
      const sameOs = fingerprints.filter((g) => matchesOs(g.platform, os));
      const fitting = sameOs.filter((g) => verdicts[g.id]?.compatible !== false);
      const pool = fitting.length > 0 ? fitting : sameOs;
      const pick = pool[Math.floor(Math.random() * pool.length)];
      if (pick) await setGpu(pick.id);
    })();
  };

  const warning = warningLife.mounted && pendingGpuShown && compatById[pendingGpuShown] ? (
    <IncompatibleWarningModal
      key={warningLife.session}
      open={pendingGpu != null}
      compat={compatById[pendingGpuShown]}
      onKeep={() => {
        const id = pendingGpuShown;
        setPendingGpu(null);
        void setGpu(id);
      }}
      onCancel={() => setPendingGpu(null)}
    />
  ) : null;

  const presetConfirm = presetLife.mounted && pendingPresetShown ? (
    <PresetConfirmModal
      key={presetLife.session}
      open={pendingPreset != null}
      changes={pendingPresetShown.changes}
      onConfirm={() => {
        const p = pendingPresetShown;
        setPendingPreset(null);
        patch(f.id, p.patch);
        const fp = fingerprints.find((x) => x.id === p.id);
        if (fp) setOsFilter(osIdFor(fp.platform));
      }}
      onCancel={() => setPendingPreset(null)}
    />
  ) : null;

  return { osFilter, pickOs, gpusForOs, chooseGpu, applyPreset, presetConfirm, missing, warning, checking };
}
