import { create } from "zustand";
import { t } from "../../../shared/i18n";
import { HOST_OS } from "../../../shared/lib/utils";
import { useProfile, useProfileUi } from "../../../entities/profile";
import { defaultTemplate, useTemplates } from "../../../entities/template";
import { useExtensions } from "../../../entities/extension";
import { clean, useTags } from "../../../entities/tag";
import { inFolder, teamRefusal } from "../../../entities/space";
import {
  bulkProblems, firstBulkProblem, parseQuantity, planNames, prefixStemOf,
  type BulkCreateContext, type BulkCreateInput, type BulkCreateProblems,
} from "./bulkCreate";
import { runBulkCreate, type BulkProgress, type BulkRunOutcome } from "./bulkEngine";

/// The bulk create dialog's state (Stage 4A): one dialog, opened from
/// the Profiles toolbar, holding one batch's values until it closes.
/// Nothing is written while it is open, exactly as the profile form
/// writes nothing until Create profile: the batch exists only once the
/// engine (Stage 4B) runs it. Each open starts from the defaults the
/// single form starts a new profile from.

type BulkCreateState = {
  open: boolean;
  input: BulkCreateInput;
  /** What the dialog opened with: the input differs from it when
   *  something changed (the dialog's unsaved-changes guard reads it). */
  opened: BulkCreateInput;
  /** Create was pressed (or would be): every invalid field says why. */
  tried: boolean;
  /** Each open is a session: a later open starts over. */
  session: number;
  /** A batch is being created now (Stage 4B): the dialog shows its
   *  running state, and closing the dialog stops it between profiles. */
  running: boolean;
  /** Where the running batch stands (Stage 4C), reported by the
   *  engine as it moves; null while no batch runs. */
  progress: BulkProgress | null;
  /** Stop was asked for (Stage 4C): the batch finishes the profile
   *  in flight and starts no other; the dialog's control says so
   *  while it lands. */
  stopping: boolean;
  /** The last run's account, shown by the dialog once it lands; null
   *  until a run finishes. */
  run: BulkRunOutcome | null;
};

const blank: BulkCreateInput = {
  quantity: "10", prefix: "", folder: "", os: HOST_OS, templateId: null,
  color: "", tagIds: [], newTags: [], proxyId: null, newProxyLine: "", extensions: [], notes: "",
};

export const useBulkCreate = create<BulkCreateState>(() => ({
  open: false, input: blank, opened: blank, tried: false, session: 0,
  running: false, progress: null, stopping: false, run: null,
}));

/** The running batch's stop signal: raised by stopBulkCreate (and by
 *  closing the dialog), read by the engine between profiles — a save
 *  in flight always finishes. */
let cancelRequested = false;

/** Asks the running batch to stop before its next profile. Nothing
 *  when no batch runs. */
export function requestBulkCancel(): void {
  cancelRequested = true;
}

/** The dialog's Stop control (Stage 4C): asks the running batch to
 *  stop before its next profile — the one being saved lands, the
 *  rest are never attempted — and says so in the store while it
 *  lands. Asking again changes nothing; nothing when no batch runs. */
export function stopBulkCreate(): void {
  if (!get().running) return;
  cancelRequested = true;
  set({ stopping: true });
}

const get = () => useBulkCreate.getState();
const set = (s: Partial<BulkCreateState>) => useBulkCreate.setState(s);

/** A new batch's values, as a new profile's form starts (freshDraft):
 *  the list's Folder (none from All profiles), the space's default
 *  starting point, this computer's OS, the instant name's stem. */
function defaults(): BulkCreateInput {
  const folder = useProfileUi.getState().folder;
  return {
    ...blank,
    prefix: prefixStemOf(t("useProfile.instantName", { n: 0 })),
    folder: folder !== "all" ? folder : "",
    templateId: defaultTemplate()?.id ?? null,
  };
}

export function openBulkCreate(): void {
  const input = defaults();
  cancelRequested = false;
  set({
    open: true, input, opened: input, tried: false, session: get().session + 1,
    running: false, progress: null, stopping: false, run: null,
  });
}

/** True when the open batch differs from what the dialog opened with. */
export function isBulkDirty(s: Pick<BulkCreateState, "input" | "opened"> = get()): boolean {
  return JSON.stringify(s.input) !== JSON.stringify(s.opened);
}

export function closeBulkCreate(): void {
  // Closing mid-run stops the batch between profiles: the profile
  // being saved lands, the rest are never started.
  cancelRequested = true;
  set({ open: false, session: get().session + 1, progress: null, stopping: false });
}

/** Changes some of the batch's values; several calls in a row all land. */
export function patchBulkInput(changes: Partial<BulkCreateInput>): void {
  set({ input: { ...get().input, ...changes } });
}

/** The batch's tags with a name typed in: the tag of that name if there
 *  is one (any case), else a new name kept until the batch is saved —
 *  the form's own rule (its addTagName), over the same stores. */
export function addBulkTagName(name: string): void {
  const n = clean(name);
  if (!n) return;
  const lower = n.toLocaleLowerCase();
  const existing = useTags.getState().tags.find((tag) => tag.name.toLocaleLowerCase() === lower);
  const input = get().input;
  if (existing) {
    if (!input.tagIds.includes(existing.id)) patchBulkInput({ tagIds: [...input.tagIds, existing.id] });
    return;
  }
  if (!input.newTags.some((x) => x.toLocaleLowerCase() === lower)) patchBulkInput({ newTags: [...input.newTags, n] });
}

/** The world the open batch is judged against, from the stores the form
 *  judges against. */
export function bulkContext(): BulkCreateContext {
  const ext = useExtensions.getState();
  return {
    existingNames: useProfile.getState().profiles.map((p) => p.name),
    templateIds: useTemplates.getState().templates.map((x) => x.id),
    proxyIds: useProfile.getState().proxies.map((p) => p.id),
    extensionIds: ext.status === "ready" ? ext.items.map((x) => x.id) : null,
    tagIds: useTags.getState().tags.map((x) => x.id),
  };
}

/** Why the open batch cannot run, per field; empty when it can. */
export function bulkProblemsOf(input: BulkCreateInput = get().input): BulkCreateProblems {
  return bulkProblems(input, bulkContext());
}

/** The names the open batch will create, planned over the profiles
 *  there are now; none while the quantity or prefix is unusable. */
export function plannedNames(input: BulkCreateInput = get().input): string[] {
  const quantity = parseQuantity(input.quantity);
  return quantity === null ? [] : planNames(input.prefix, quantity, bulkContext().existingNames);
}

/** Why a team does not take the batch as it is: Create where the
 *  profiles go, or for a new tag — the form's rightsProblem, for a
 *  create. Null in a personal space. */
export function bulkRightsProblem(input: BulkCreateInput = get().input): string | null {
  const where = teamRefusal("create", inFolder(input.folder));
  if (where) return where;
  return input.newTags.length > 0 ? teamRefusal("create") : null;
}

/// The creation engine's door: the dialog's confirm calls this. The
/// batch is judged first, by the same rules the dialog shows (4A):
/// an invalid batch, or one a team refuses, never starts. A valid one
/// runs through the engine (bulkEngine), one profile at a time; the
/// run's account lands in the store for the dialog to show. A second
/// press while one runs is ignored, as the form's save ignores it.
export function submitBulkCreate(): void {
  const s = get();
  if (!s.open || s.running) return;
  set({ tried: true });
  if (firstBulkProblem(bulkProblemsOf(s.input)) || bulkRightsProblem(s.input)) return;
  cancelRequested = false;
  const session = s.session;
  const input = s.input;
  set({ running: true, run: null, progress: null, stopping: false });
  void (async () => {
    let outcome: BulkRunOutcome;
    try {
      outcome = await runBulkCreate(input, {
        shouldStop: () => cancelRequested,
        // The batch's progress, as the engine reports it — this
        // session's run only (a dialog closed mid-run has moved on).
        onProgress: (p) => { if (get().session === session) set({ progress: p }); },
      });
    } catch (e) {
      // The engine accounts for every profile itself; this is only
      // for a failure outside any one profile (none is expected) —
      // the batch is then reported failed whole, never half-claimed.
      const names = plannedNames(input);
      outcome = {
        results: names.map((name) => ({ name, ok: false, error: e })),
        cancelled: false,
        planned: names.length,
      };
    }
    if (get().session !== session) { set({ running: false, progress: null, stopping: false }); return; }
    // The batch is written: nothing of it is left unsaved, so the
    // dialog's unsaved-changes guard has nothing to ask about.
    set({ running: false, run: outcome, progress: null, stopping: false, opened: get().input });
  })();
}
