import {
  commitStagedCatalogStep,
  downloadAndVerifyCatalogStep,
  stageCatalogUpdate,
  type CatalogBaseline,
  type CatalogStepOffer,
  type StageDeps,
  type StagedCatalogStep,
} from "./catalogStaging.ts";
import type { CatalogBreakingChanges } from "./catalogVerify.ts";

/** v2.3.0 Stage 1 — verified catch-up chains.
 *
 *  A check can find the active catalog several releases behind.
 *  This runner applies the discovered chain one verified step at a
 *  time through the unchanged staging pipeline: every step's
 *  manifest is signature-verified, its sequence judged by the
 *  sequence rule against the RUNNING baseline (the verified
 *  manifest's releaseType decides what may follow — a numerical
 *  gap is never read as a missing release), and the stored pointer
 *  advances per applied step. The running session's snapshot is
 *  never touched: activation takes effect at the next launch, per
 *  step.
 *
 *  Failure semantics:
 *   - A step that fails verification (signature, hashes, manifest
 *     disagreement) stops the chain as FAILED; steps already
 *     applied stay applied — an interrupted catch-up preserves the
 *     last applied snapshot.
 *   - An undeclared (archival) step rejected by the sequence rule
 *     means the update path could not be established from the
 *     available history: PATH-UNAVAILABLE, the ruled fail-closed
 *     state — never a silent skip and never a partial guess.
 *   - A removal-bearing step stops the chain for its OWN
 *     authenticated confirmation; earlier steps stay applied, and
 *     confirming resumes the chain from exactly that step. */

export type CatchUpResult =
  | {
      status: "activated";
      releaseId: string;
      releaseSequence: number;
      appliedSteps: number;
    }
  | {
      status: "confirmation-required";
      /** Index into the steps array passed to this run. */
      stepIndex: number;
      releaseId: string;
      releaseSequence: number;
      breakingChanges: CatalogBreakingChanges;
      /** The baseline after the steps this run already applied —
       *  resume the chain from stepIndex with this baseline. */
      appliedBaseline: CatalogBaseline;
    }
  | { status: "path-unavailable"; appliedBaseline: CatalogBaseline }
  | { status: "failed"; reason: string; appliedBaseline: CatalogBaseline };

export interface CatchUpDeps extends StageDeps {
  /** The authenticated removal lists the user confirmed for the
   *  FIRST step of this run (the step that asked). Later steps
   *  needing confirmation stop the run again for their own. */
  confirmedBreakingChanges?: CatalogBreakingChanges | null;
}

export async function runCatalogCatchUp(
  steps: readonly CatalogStepOffer[],
  baseline: CatalogBaseline,
  deps: CatchUpDeps,
): Promise<CatchUpResult> {
  let running = baseline;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const result = await stageCatalogUpdate(step, running, {
      store: deps.store,
      slots: deps.slots,
      onPhase: deps.onPhase,
      confirmedBreakingChanges: i === 0 ? (deps.confirmedBreakingChanges ?? null) : null,
    });
    if (result.status === "activated") {
      running = {
        releaseId: result.releaseId,
        releaseSequence: result.releaseSequence,
        source: "remote",
      };
      continue;
    }
    if (result.status === "confirmation-required") {
      return {
        status: "confirmation-required",
        stepIndex: i,
        releaseId: result.releaseId,
        releaseSequence: result.releaseSequence,
        breakingChanges: result.breakingChanges,
        appliedBaseline: running,
      };
    }
    // Rejected. The sequence rule rejecting an UNDECLARED step
    // means the archival history did not connect: the path is
    // unavailable. Every other rejection is a verification-class
    // failure of that step.
    if (result.code === "sequence" && step.declaredSequence === null) {
      return { status: "path-unavailable", appliedBaseline: running };
    }
    return { status: "failed", reason: result.reason, appliedBaseline: running };
  }
  if (steps.length === 0) {
    return { status: "failed", reason: "no update steps were provided", appliedBaseline: baseline };
  }
  return {
    status: "activated",
    releaseId: running.releaseId,
    releaseSequence: running.releaseSequence,
    appliedSteps: steps.length,
  };
}

/* ---- v2.3.0 Stage 6C: the download-first chain runners ----
 * Downloading is not activation. The download runner stages and
 * verifies EVERY step of the chain (removal-bearing steps
 * included — their authenticated lists travel with the staged
 * step) while the active catalog stays untouched. The commit
 * runner is the only activation path and runs only on explicit
 * approval; a removal-bearing step additionally needs its own
 * confirmation, exactly as before. */

export type DownloadChainResult =
  | { status: "staged"; steps: StagedCatalogStep[]; latestReleaseId: string }
  | { status: "path-unavailable" }
  | { status: "failed"; reason: string };

export async function runCatalogDownloadChain(
  steps: readonly CatalogStepOffer[],
  baseline: CatalogBaseline,
  deps: StageDeps,
): Promise<DownloadChainResult> {
  const staged: StagedCatalogStep[] = [];
  let running = baseline;
  const discardStaged = async () => {
    for (const s of staged) {
      try {
        await deps.store.discard("staging", s.releaseId);
      } catch {
        // Best-effort; leftover staging is never read.
      }
    }
  };
  for (const step of steps) {
    const result = await downloadAndVerifyCatalogStep(step, running, deps);
    if (result.status === "staged") {
      staged.push(result.step);
      running = {
        releaseId: result.step.releaseId,
        releaseSequence: result.step.releaseSequence,
        source: "remote",
      };
      continue;
    }
    // A failed step voids the whole staged chain: a partial chain
    // is never presented as ready, and the previous active state
    // is exactly preserved.
    await discardStaged();
    if (result.code === "sequence" && step.declaredSequence === null) {
      return { status: "path-unavailable" };
    }
    return { status: "failed", reason: result.reason };
  }
  if (staged.length === 0) return { status: "failed", reason: "no update steps were provided" };
  return { status: "staged", steps: staged, latestReleaseId: staged[staged.length - 1].releaseId };
}

export type CommitChainResult =
  | { status: "activated"; releaseId: string; releaseSequence: number; appliedSteps: number }
  | {
      status: "confirmation-required";
      stepIndex: number;
      releaseId: string;
      releaseSequence: number;
      breakingChanges: CatalogBreakingChanges;
      appliedBaseline: CatalogBaseline;
    }
  | { status: "failed"; reason: string; appliedBaseline: CatalogBaseline };

export async function runCatalogCommitChain(
  steps: readonly StagedCatalogStep[],
  baseline: CatalogBaseline,
  deps: CatchUpDeps,
): Promise<CommitChainResult> {
  let running = baseline;
  for (let i = 0; i < steps.length; i++) {
    const result = await commitStagedCatalogStep(steps[i], running, {
      store: deps.store,
      slots: deps.slots,
      onPhase: deps.onPhase,
      confirmedBreakingChanges: i === 0 ? (deps.confirmedBreakingChanges ?? null) : null,
    });
    if (result.status === "activated") {
      running = {
        releaseId: result.releaseId,
        releaseSequence: result.releaseSequence,
        source: "remote",
      };
      continue;
    }
    if (result.status === "confirmation-required") {
      return {
        status: "confirmation-required",
        stepIndex: i,
        releaseId: result.releaseId,
        releaseSequence: result.releaseSequence,
        breakingChanges: result.breakingChanges,
        appliedBaseline: running,
      };
    }
    return { status: "failed", reason: result.reason, appliedBaseline: running };
  }
  if (steps.length === 0) {
    return { status: "failed", reason: "no staged steps were provided", appliedBaseline: baseline };
  }
  return {
    status: "activated",
    releaseId: running.releaseId,
    releaseSequence: running.releaseSequence,
    appliedSteps: steps.length,
  };
}
