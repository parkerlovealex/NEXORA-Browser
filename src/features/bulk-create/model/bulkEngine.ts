import { t } from "../../../shared/i18n";
import { storeBus } from "../../../shared/lib/storeBus";
import { useProfile } from "../../../entities/profile";
import { useTemplates, type ProfileTemplate } from "../../../entities/template";
import { proxyBulkParse, proxySave } from "../../../entities/proxy";
import { drawNewProfileDraft } from "../../profile-form/model/useProfileForm";
import { parseQuantity, planNames, type BulkCreateInput } from "./bulkCreate";

/// Bulk profile creation, Stage 4B: the engine that runs a validated
/// batch. Nothing here is a second creation system: each profile is
/// drawn through the single create's own draw (drawNewProfileDraft —
/// a fresh fingerprint per profile, from the existing generation and
/// randomization) and saved through the profile store's own
/// createProfile, with its native validation and save boundary. The
/// batch only orchestrates: one profile at a time, in the planned
/// order, each outcome reported as it landed.
///
/// Failure isolation is the pipeline's own shape, kept: a profile that
/// fails — its draw, its save, a name taken since the batch was
/// confirmed — is reported and the batch goes on with the next one.
/// A name is rechecked against the profiles there are now before each
/// save, and a taken name fails that profile with the reason: a batch
/// never silently renames what the person confirmed, and never
/// overwrites an existing profile.

/** One profile's outcome, as it landed. `id` is set when a profile
 *  exists — also on a creation whose later step did not land (the
 *  single pipeline's "created partly": the profile is there, the batch
 *  does not claim it as a success). */
export type BulkProfileResult = {
  name: string;
  ok: boolean;
  id?: string;
  /** Why it failed, as the pipeline reported it. */
  error?: unknown;
};

/** A run's whole account: one result per profile tried, and whether
 *  the cancellation signal stopped it before the plan was finished. */
export type BulkRunOutcome = {
  results: BulkProfileResult[];
  cancelled: boolean;
};

/** Runs one batch to its end (or to the cancellation signal). The
 *  caller validated the input (bulkProblems) before calling; the plan
 *  is still made here, over the profiles there are now. */
export async function runBulkCreate(
  input: BulkCreateInput,
  opts: { shouldStop?: () => boolean } = {},
): Promise<BulkRunOutcome> {
  const quantity = parseQuantity(input.quantity);
  const names = quantity === null
    ? []
    : planNames(input.prefix, quantity, useProfile.getState().profiles.map((p) => p.name));
  if (names.length === 0) return { results: [], cancelled: false };

  // The starting point the batch shares, read once.
  const tpl = input.templateId
    ? useTemplates.getState().templates.find((x) => x.id === input.templateId) ?? null
    : null;

  // A new Folder is made once for the whole batch and its name is the
  // Folder every profile is filed under (the form's own rule for a
  // typed new Folder: it is registered when the batch is saved, here
  // once — never once per profile).
  const store = useProfile.getState();
  if (input.folder && !store.folderRegistry.includes(input.folder)) store.rememberFolder(input.folder);

  // A pasted proxy line is added once, as the single form adds it on
  // save, and every profile takes the proxy it made. When the line
  // cannot be added, no profile can be made as the batch was
  // confirmed: every planned profile is reported failed with that
  // reason, and nothing is created.
  let proxyId = input.proxyId;
  if (input.newProxyLine) {
    try {
      const [entry] = await proxyBulkParse(input.newProxyLine, "socks5");
      if (!entry) throw t("proxySelect.parseFailed");
      const proxy = await proxySave(entry);
      // The Proxies page keeps its own copy; the profile store reads its own.
      storeBus.emit("proxies", "profiles");
      await useProfile.getState().reload();
      proxyId = proxy.id;
    } catch (e) {
      return { results: names.map((name) => ({ name, ok: false, error: e })), cancelled: false };
    }
  }

  const results: BulkProfileResult[] = [];
  let cancelled = false;
  for (const name of names) {
    // The cancellation signal is read between profiles: a save in
    // flight always finishes, the next profile simply never starts
    // (Stage 4C puts the control that raises it in the person's hand).
    if (opts.shouldStop?.()) { cancelled = true; break; }
    results.push(await createOne(input, tpl, name, proxyId));
  }
  return { results, cancelled };
}

/** One profile of the batch: recheck its name, draw its own fresh
 *  fingerprint, lay the batch's shared settings over the draw, and
 *  save it through the single creation pipeline. */
async function createOne(
  input: BulkCreateInput,
  tpl: ProfileTemplate | null,
  name: string,
  proxyId: string | null,
): Promise<BulkProfileResult> {
  // The name was free when the batch was planned; it is checked again
  // now, against the profiles there are (the batch's own included).
  // Taken meanwhile means this profile fails with the reason — the
  // batch does not rename what was confirmed, and does not overwrite.
  if (useProfile.getState().profiles.some((p) => p.name === name)) {
    return { name, ok: false, error: t("bulkCreate.nameTaken") };
  }
  // A fresh fingerprint for this profile alone, drawn for the batch's
  // OS through the single create's draw. No draw, no save: a profile
  // whose generation failed is never partly written.
  const draft = await drawNewProfileDraft({ tpl, name, proxyId, os: input.os });
  if (!draft) return { name, ok: false, error: t("useProfile.noFingerprints") };
  // The batch's shared settings over the draw, each as this profile's
  // own copy: the draw is already this profile's alone, and the shared
  // lists are copied per profile, so no two profiles of the batch ever
  // hold the same mutable object. Cookies and a password stay out, by
  // the form's own design (one profile's own import, one profile's own
  // secret).
  draft.form = {
    ...draft.form,
    color: input.color,
    notes: input.notes,
    extensions: [...input.extensions],
    proxy_id: proxyId,
  };
  draft.folder = input.folder;
  draft.tagIds = [...input.tagIds];
  draft.newTags = [...input.newTags];
  try {
    const made = await useProfile.getState().createProfile({
      form: draft.form, folder: draft.folder, tagIds: draft.tagIds, newTags: draft.newTags,
    });
    if (!made.meta) return { name, ok: false, error: made.error };
    // The profile exists, but one of the pipeline's own later steps
    // did not land (its Folder, its proxy, the form's values over the
    // backend's enrichment): reported as this profile's failure, with
    // the profile's id — the batch claims no success it did not earn.
    if (made.failed) return { name, ok: false, id: made.meta.id, error: made.failed.error };
    return { name, ok: true, id: made.meta.id };
  } catch (e) {
    return { name, ok: false, error: e };
  }
}
