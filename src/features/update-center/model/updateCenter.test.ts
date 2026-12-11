import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appCardState,
  catalogCardState,
  restartCatalogNote,
  type AppPipelineInput,
  type CatalogPipelineInput,
} from "./updateCenter.ts";

/** Stage 6D.5 independence: each card offers only its own pipeline's
 *  actions, in every state, including both ready at once. */

const app = (over: Partial<AppPipelineInput>): AppPipelineInput => ({
  phase: "idle",
  current: "2.2.0",
  version: null,
  installable: true,
  upToDate: false,
  failureKind: null,
  ...over,
});

const catalog = (over: Partial<CatalogPipelineInput>): CatalogPipelineInput => ({
  checkState: "never",
  activationPhase: "idle",
  staged: false,
  removalPending: false,
  pendingChange: false,
  sourceRemote: false,
  ...over,
});

const APP_PHASES = [
  "idle", "checking", "downloading", "ready", "deferred",
  "installing", "install-not-confirmed", "failed",
] as const;

test("app card offers only app actions in every phase", () => {
  for (const phase of APP_PHASES) {
    for (const installable of [true, false]) {
      const state = appCardState(app({ phase, version: "2.3.0", installable }));
      assert.ok(state.actions.every((a) => a.startsWith("app:")), `${phase}/${installable}`);
    }
  }
});

test("catalog card offers only catalog actions in every state", () => {
  const checkStates = ["never", "checking", "no-update", "available", "failed", "path-unavailable"] as const;
  const phases = ["idle", "downloading", "verifying", "staged", "ready", "verification-failed"] as const;
  for (const checkState of checkStates) {
    for (const activationPhase of phases) {
      for (const staged of [true, false]) {
        const state = catalogCardState(catalog({ checkState, activationPhase, staged, sourceRemote: true }));
        assert.ok(state.actions.every((a) => a.startsWith("catalog:")), `${checkState}/${activationPhase}/${staged}`);
      }
    }
  }
});

test("app ready: Later and Restart now, installation not started", () => {
  const state = appCardState(app({ phase: "ready", version: "2.3.0" }));
  assert.deepEqual(state.actions, ["app:later", "app:restart-now"]);
  assert.equal(state.readyNote, true);
});

test("catalog ready: Activate and Discard, no app action", () => {
  const state = catalogCardState(catalog({ checkState: "available", activationPhase: "staged", staged: true }));
  assert.ok(state.actions.includes("catalog:activate"));
  assert.ok(state.actions.includes("catalog:discard"));
});

test("both ready at once: both independently actionable", () => {
  const a = appCardState(app({ phase: "ready", version: "2.3.0" }));
  const c = catalogCardState(catalog({ checkState: "available", activationPhase: "staged", staged: true }));
  assert.ok(a.actions.includes("app:restart-now"));
  assert.ok(c.actions.includes("catalog:activate"));
  // Later defers only the app: the catalog input is untouched by it,
  // and the deferred app card still offers its own Restart now.
  const deferred = appCardState(app({ phase: "deferred", version: "2.3.0" }));
  assert.ok(!deferred.actions.includes("app:later"));
  assert.ok(deferred.actions.includes("app:restart-now"));
  const cAfter = catalogCardState(catalog({ checkState: "available", activationPhase: "staged", staged: true }));
  assert.deepEqual(cAfter.actions, c.actions);
});

test("app failure leaves the catalog card fully actionable, and the reverse", () => {
  const failedApp = appCardState(app({ phase: "failed", version: "2.3.0", failureKind: "network" }));
  assert.deepEqual(failedApp.actions, ["app:check"]);
  const readyCatalog = catalogCardState(catalog({ checkState: "available", activationPhase: "staged", staged: true }));
  assert.ok(readyCatalog.actions.includes("catalog:activate"));

  const failedCatalog = catalogCardState(catalog({ checkState: "failed" }));
  assert.ok(failedCatalog.actions.includes("catalog:check"));
  const readyApp = appCardState(app({ phase: "ready", version: "2.3.0" }));
  assert.ok(readyApp.actions.includes("app:restart-now"));
});

test("install-not-confirmed is never success and keeps the retry", () => {
  const state = appCardState(app({ phase: "install-not-confirmed", version: "2.3.0" }));
  assert.equal(state.warn, true);
  assert.ok(state.actions.includes("app:restart-now"));
});

test("restart confirmation may mention a committed catalog change only", () => {
  // Committed and pending next launch: mentioned, as information.
  assert.equal(restartCatalogNote(catalog({ pendingChange: true })), "pending");
  // Staged but unapproved — plain or removal-bearing — is never
  // presented as taking effect on the app restart.
  assert.equal(restartCatalogNote(catalog({ checkState: "available", activationPhase: "staged", staged: true })), null);
  assert.equal(
    restartCatalogNote(catalog({ checkState: "available", activationPhase: "staged", staged: true, removalPending: true })),
    null,
  );
  assert.equal(restartCatalogNote(catalog({})), null);
});

test("pending catalog change locks catalog actions until next launch", () => {
  const state = catalogCardState(catalog({ pendingChange: true, sourceRemote: true }));
  assert.deepEqual(state.actions, []);
});

test("offered but not downloaded: download first, no Restart now yet", () => {
  const state = appCardState(app({ phase: "idle", version: "2.3.0" }));
  assert.ok(state.actions.includes("app:download"));
  assert.ok(!state.actions.includes("app:restart-now"));
});
