import { OS_OPTIONS } from "../../../shared/constants";
import { t } from "../../../shared/i18n";

/// Bulk profile creation, Stage 4A: the batch's shape and its rules.
/// Nothing here creates a profile: this is the flow's structure and
/// validation, written to mirror the single profile form rule for rule
/// (each rule names its source). The engine that runs a valid batch is
/// Stage 4B; progress and cancellation are Stage 4C.
///
/// The shared settings are the single form's own fields that a batch can
/// hold in common: its starting point, Folder, tags, color, notes, proxy
/// and extensions. Two of the form's fields are not shared, by the form's
/// own design: a cookies file is one profile's own import, and a password
/// is one profile's own secret. The name and the fingerprint are per
/// profile by definition: the name comes from the prefix and its number
/// (below), the fingerprint is drawn per profile by the engine (4B).

/** The most profiles one operation may create (Stage 4 scope, GPT). */
export const BULK_MAX = 100;

/** What the bulk dialog edits: one value per control, as the form's draft
 *  holds one value per field. The quantity stays the text typed, as the
 *  form's number fields keep their text: the model says when it is not a
 *  whole number, and nothing is created behind text that is not one. */
export type BulkCreateInput = {
  quantity: string;
  prefix: string;
  /** "" is no Folder; a name no Folder has yet is kept as typed and made
   *  when the batch is saved (the Folder field's rule). */
  folder: string;
  /** One of OS_OPTIONS' ids. */
  os: string;
  /** The profile the batch starts from, by its id in the space's list;
   *  null is a blank start (the form's starting-point pick). */
  templateId: string | null;
  /** "" is Automatic, derived from the name (the color row's rule). */
  color: string;
  tagIds: string[];
  /** Tag names no tag has yet: made when the batch is saved, like a new
   *  Folder (the tags field's rule). */
  newTags: string[];
  proxyId: string | null;
  /** A proxy from a pasted line, added when the batch is saved (the proxy
   *  row's rule; the form reads the line as it is typed and parses it for
   *  real only at save, so this model puts no rule on it either). */
  newProxyLine: string;
  extensions: string[];
  notes: string;
};

/** The world a batch is judged against, read from the stores by the
 *  caller: this model stays pure data in, words out. */
export type BulkCreateContext = {
  /** Every profile name there is, for the name plan's collision rule. */
  existingNames: readonly string[];
  templateIds: readonly string[];
  proxyIds: readonly string[];
  /** The extension library's ids, or null while it has not loaded: the
   *  form judges extensions only once the library is read (its
   *  fromTemplate filters picks only when the library is ready). */
  extensionIds: readonly string[] | null;
  tagIds: readonly string[];
};

/** Why the batch cannot run as it is, per field; empty when it can. In
 *  the form's words: a problem is a sentence under its field, and the
 *  confirm stays disabled while any is left (ProfileFormDialog). */
export type BulkCreateProblems = {
  quantity?: string;
  prefix?: string;
  os?: string;
  template?: string;
  proxy?: string;
  extensions?: string;
  tags?: string;
};

/** The quantity as typed, read as a whole number; null when the text is
 *  not one (letters, a fraction, an empty field). */
export function parseQuantity(text: string): number | null {
  const trimmed = text.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

/** The names a batch will create: the prefix and a number, the lowest
 *  numbers nobody uses yet, exactly as the single form names a new
 *  profile (useProfileForm's nextName: the lowest "Profile N" nobody
 *  uses, over the same taken set). Checking each candidate against the
 *  existing names and the ones already planned is the collision rule:
 *  a planned name is never an existing one, and never repeats in the
 *  batch. An unusable prefix or quantity plans no names. */
export function planNames(prefix: string, quantity: number, existingNames: readonly string[]): string[] {
  const stem = prefix.trim();
  if (!stem || !Number.isInteger(quantity) || quantity < 1) return [];
  const taken = new Set(existingNames);
  const out: string[] = [];
  let n = 1;
  while (out.length < quantity) {
    const name = `${stem} ${n}`;
    n += 1;
    if (taken.has(name)) continue;
    taken.add(name);
    out.push(name);
  }
  return out;
}

/** The prefix a new batch starts with: the stem of the instant name
 *  ("Profile 12" without its number), so a batch in any language starts
 *  from the same word the single form names a profile with. */
export function prefixStemOf(instantNameSample: string): string {
  return instantNameSample.replace(/[\s\d]+$/, "").trim();
}

/** Why the batch cannot run as it is, per field; empty when it can.
 *  (New tag names reach this model already kept as the form keeps
 *  them: the store's add cleans each one with the tag entity's clean,
 *  as the form's addTagName does, so no rule is needed on them here.) */
export function bulkProblems(input: BulkCreateInput, ctx: BulkCreateContext): BulkCreateProblems {
  const problems: BulkCreateProblems = {};
  // The quantity: a whole number (the form's number-field rule: text
  // that is not a number blocks the save), from 1 to the operation cap.
  const quantity = parseQuantity(input.quantity);
  if (quantity === null) problems.quantity = t("bulkCreate.quantityInvalid");
  else if (quantity < 1 || quantity > BULK_MAX) problems.quantity = t("bulkCreate.quantityRange", { max: BULK_MAX });
  // The prefix: the form's name rule (problemsOf) — a name is required,
  // and the save uses it trimmed; here it is the planned names' stem.
  if (!input.prefix.trim()) problems.prefix = t("bulkCreate.prefixRequired");
  // The OS: one of the options the form's OS field offers (OS_OPTIONS,
  // the segment control's whole list); anything else is not a choice
  // the app makes.
  if (!OS_OPTIONS.some((o) => o.id === input.os)) problems.os = t("bulkCreate.osProblem");
  // The starting point: blank, or one of the space's own (the form's
  // starting-point pick offers nothing else).
  if (input.templateId !== null && !ctx.templateIds.includes(input.templateId)) {
    problems.template = t("bulkCreate.templateProblem");
  }
  // The proxy: none, or one of the list (the proxy row's picker offers
  // nothing else; the backend binds by id at create).
  if (input.proxyId !== null && !ctx.proxyIds.includes(input.proxyId)) {
    problems.proxy = t("bulkCreate.proxyProblem");
  }
  // The extensions: the library's own, judged once the library is read
  // (the form's rule, above); the backend refuses an id it does not
  // know (create_profile's validate_extension_ids).
  if (ctx.extensionIds !== null && input.extensions.some((id) => !ctx.extensionIds!.includes(id))) {
    problems.extensions = t("bulkCreate.extensionsProblem");
  }
  // The tags: the space's own (the tags field offers nothing else).
  if (input.tagIds.some((id) => !ctx.tagIds.includes(id))) {
    problems.tags = t("bulkCreate.tagsProblem");
  }
  // The Folder puts no field rule here: no Folder, an existing one, and
  // a new name kept as typed are all the form's own behaviour (the
  // Folder field). A team's refusal for the Folder is a rights matter,
  // judged where the form judges it (rightsProblem), in the store.
  return problems;
}

/** The first problem, in the order the dialog shows its fields: the
 *  footer's one line, as the form's footer note names the first reason
 *  its confirm is disabled. */
export function firstBulkProblem(problems: BulkCreateProblems): string | null {
  return problems.quantity ?? problems.prefix ?? problems.os ?? problems.template
    ?? problems.proxy ?? problems.extensions ?? problems.tags ?? null;
}
