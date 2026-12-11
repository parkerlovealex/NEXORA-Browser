/** Stage 6D: the Update Center's presentation model. One surface, two
 *  independent pipelines: this module only decides what each card
 *  shows and which of ITS OWN actions it offers. It holds no combined
 *  state, no combined progress and no combined action — an app action
 *  can never appear on the catalog card and the reverse, which the
 *  independence tests pin down. The pipelines themselves (6B app,
 *  6C catalog) are untouched; the cards call their existing actions. */

export type AppPhase =
  | "idle"
  | "checking"
  | "downloading"
  | "ready"
  | "deferred"
  | "installing"
  | "install-not-confirmed"
  | "failed";

export interface AppPipelineInput {
  phase: AppPhase;
  /** The running version, once known. */
  current: string | null;
  /** The offered/staged version, when one exists. */
  version: string | null;
  /** False for a copy that cannot install itself (portable). */
  installable: boolean;
  /** A check finished and found nothing newer. */
  upToDate: boolean;
  failureKind: string | null;
}

export type AppAction = "app:check" | "app:download" | "app:later" | "app:restart-now" | "app:open-release";

export interface AppCardState {
  /** The status deserves the warning tint. */
  warn: boolean;
  actions: AppAction[];
  /** Downloaded and verified; installation has NOT started. The card
   *  says so in words beside Later / Restart now. */
  readyNote: boolean;
}

export function appCardState(input: AppPipelineInput): AppCardState {
  switch (input.phase) {
    case "checking":
      // Check now stays visible, disabled by the card while busy:
      // the existing catalog precedent, and no layout shift.
      return { warn: false, actions: ["app:check"], readyNote: false };
    case "downloading":
      return { warn: false, actions: [], readyNote: false };
    case "installing":
      return { warn: false, actions: [], readyNote: false };
    case "ready":
      return input.installable
        ? { warn: false, actions: ["app:later", "app:restart-now"], readyNote: true }
        : { warn: true, actions: ["app:open-release"], readyNote: false };
    case "deferred":
      // Later persisted the deferral and kept the staged package:
      // Restart now stays offered, Later is not asked again.
      return { warn: false, actions: ["app:restart-now", "app:check"], readyNote: true };
    case "install-not-confirmed":
      // C6: the installer was invoked but the old version started
      // again. Never reported as installed; the staged package is
      // kept, so the retry is the same Restart now.
      return { warn: true, actions: ["app:restart-now", "app:check"], readyNote: false };
    case "failed":
      return { warn: true, actions: ["app:check"], readyNote: false };
    case "idle":
      if (input.version !== null && !input.installable) {
        return { warn: true, actions: ["app:open-release", "app:check"], readyNote: false };
      }
      if (input.version !== null) {
        // Offered but not downloaded yet: download first, ask after.
        return { warn: true, actions: ["app:download", "app:check"], readyNote: false };
      }
      return { warn: false, actions: ["app:check"], readyNote: false };
  }
}

export interface CatalogPipelineInput {
  checkState: "never" | "checking" | "no-update" | "available" | "failed" | "path-unavailable";
  activationPhase: "idle" | "downloading" | "verifying" | "staged" | "ready" | "verification-failed";
  /** A downloaded-and-verified chain waits for approval. */
  staged: boolean;
  /** The staged chain contains a removal-bearing step. */
  removalPending: boolean;
  /** An activation/rollback/restore committed; applies next launch. */
  pendingChange: boolean;
  sourceRemote: boolean;
}

export type CatalogAction =
  | "catalog:check"
  | "catalog:download"
  | "catalog:activate"
  | "catalog:discard"
  | "catalog:rollback"
  | "catalog:restore";

export interface CatalogCardState {
  actions: CatalogAction[];
  /** The card is mid-download/verification: progress is the phase
   *  line itself (the store exposes no byte count to present). */
  busy: boolean;
}

export function catalogCardState(input: CatalogPipelineInput): CatalogCardState {
  const busy =
    input.checkState === "checking" ||
    input.activationPhase === "downloading" ||
    input.activationPhase === "verifying";
  if (input.pendingChange) {
    // Committed already; it takes effect on the next launch. No
    // catalog action is offered meanwhile (the existing lock).
    return { actions: [], busy: false };
  }
  if (busy) return { actions: ["catalog:check"], busy: true };
  const actions: CatalogAction[] = ["catalog:check"];
  if (input.checkState === "available") {
    actions.push(input.staged ? "catalog:activate" : "catalog:download");
  }
  if (input.staged) actions.push("catalog:discard");
  if (input.sourceRemote) actions.push("catalog:rollback", "catalog:restore");
  return { actions, busy: false };
}

/** What the app restart confirmation may say about the catalog: a
 *  mention, only when a catalog change is already committed and will
 *  take effect on that restart. A staged-but-unapproved catalog —
 *  removal-bearing or not — is never mentioned as taking effect, and
 *  this function returns no action: Restart now cannot approve,
 *  confirm or discard anything on the catalog side. */
export function restartCatalogNote(input: CatalogPipelineInput): "pending" | null {
  return input.pendingChange ? "pending" : null;
}
