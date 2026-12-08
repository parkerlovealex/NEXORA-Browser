import { useState } from "react";
import { DialogModal, Input, SegmentControl } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { OS_OPTIONS } from "../../../shared/constants";
import { BulkCreateIcon } from "../../../shared/icons";
import { useDialogLife } from "../../../shared/lib/useDialogLife";
import { FieldGroup } from "../../../shared/ui/FieldGroup";
import { PropertySheet } from "../../../shared/ui/peek";
import { SelectField } from "../../../shared/ui/SelectField";
import { useTemplates } from "../../../entities/template";
import { teamRefusal } from "../../../entities/space";
import { ExtensionPicker } from "../../manage-profiles";
import { FolderField } from "../../profile-form/ui/FolderField";
import { TagsField } from "../../profile-form/ui/TagsField";
import { ColorRow, NotesRow, ProxyRow } from "../../profile-form/ui/fields";
import { explainError } from "../../../shared/lib/errors";
import { firstBulkProblem, parseQuantity } from "../model/bulkCreate";
import type { BulkRunOutcome } from "../model/bulkEngine";
import {
  addBulkTagName, bulkProblemsOf, bulkRightsProblem, closeBulkCreate, isBulkDirty, patchBulkInput,
  plannedNames, submitBulkCreate, useBulkCreate,
} from "../model/useBulkCreate";

/// Bulk create: the Profiles toolbar's second create door, one dialog
/// holding one batch's values — the single profile form's own fields,
/// in its own arrangement, writing nothing while it is open. Confirm
/// runs the batch through the engine (Stage 4B), one profile at a
/// time; while it runs the dialog shows the batch as confirmed, and
/// when it lands, the run's account — what was created, and what was
/// not, with the reason. Progress and a cancel control over the run
/// are Stage 4C. Mounted once in the app shell, like the profile form.
export function BulkCreateDialog() {
  const open = useBulkCreate((s) => s.open);
  const life = useDialogLife(open);
  if (!life.mounted) return null;
  // Keyed so each opening starts fresh, as the folder dialog's body does.
  return <BulkCreateDialogBody key={life.session} open={open} />;
}

function BulkCreateDialogBody({ open }: { open: boolean }) {
  const t = useT();
  const input = useBulkCreate((s) => s.input);
  const tried = useBulkCreate((s) => s.tried);
  // Said under the field once it was left, or Create was pressed: never
  // while typing the first letter (the form name field's rule).
  const [left, setLeft] = useState({ prefix: false, quantity: false });
  const running = useBulkCreate((s) => s.running);
  const run = useBulkCreate((s) => s.run);
  const problems = bulkProblemsOf(input);
  const names = plannedNames(input);
  const quantity = parseQuantity(input.quantity);
  const refusal = bulkRightsProblem(input);
  // A batch already running, or already written, is not unsaved work:
  // the unsaved-changes guard has nothing to ask about either way.
  const dirty = running || run ? false : isBulkDirty();
  const note = firstBulkProblem(problems) ?? refusal ?? undefined;
  const confirmLabel = run
    ? t("common.close")
    : running
      ? t("bulkCreate.creating")
      : quantity !== null && quantity >= 1
        ? t("bulkCreate.createCount", { n: quantity })
        : t("bulkCreate.create");

  return (
    <DialogModal
      open={open}
      onOpenChange={(o) => { if (!o) closeBulkCreate(); }}
      title={t("bulkCreate.title")}
      icon={<BulkCreateIcon className="size-3.5" />}
      size="lg"
      // At most 85% of the window; the body scrolls, the footer stays.
      className="max-h-[calc(var(--viewport-h)*0.85)]!"
      dirty={dirty}
      isLoading={running}
      isDisabled={run ? false : running || !!note}
      confirmLabel={confirmLabel}
      onConfirm={run ? closeBulkCreate : submitBulkCreate}
      hideCancel={!!run}
      footerNote={run ? undefined : note}
    >
      {run ? (
        <RunResults run={run} />
      ) : running ? (
        <div className="flex flex-col gap-4 py-4">
          <NamesPreview names={names} />
          <p className="m-0 text-secondary text-text-sub-600">{t("bulkCreate.creating")}</p>
        </div>
      ) : (
      <div className="flex flex-col gap-4 py-4">
        <TemplatePicker />
        <Input
          label={t("bulkCreate.prefix")}
          inputSize="xsmall"
          wrapperClassName="gap-[6px]"
          required
          autoFocus
          aria-invalid={!!problems.prefix || undefined}
          value={input.prefix}
          error={problems.prefix && (left.prefix || tried) ? problems.prefix : undefined}
          onChange={(e) => patchBulkInput({ prefix: e.target.value })}
          onBlur={() => setLeft((l) => ({ ...l, prefix: true }))}
        />
        <div className="flex flex-col gap-1">
          <Input
            label={t("bulkCreate.quantity")}
            inputSize="xsmall"
            wrapperClassName="gap-[6px]"
            required
            inputMode="numeric"
            aria-invalid={!!problems.quantity || undefined}
            value={input.quantity}
            error={problems.quantity && (left.quantity || tried) ? problems.quantity : undefined}
            onChange={(e) => patchBulkInput({ quantity: e.target.value })}
            onBlur={() => setLeft((l) => ({ ...l, quantity: true }))}
          />
          <p className="m-0 text-help text-text-sub-600">{t("bulkCreate.quantityHelp")}</p>
        </div>
        <NamesPreview names={names} />
        <FieldGroup label={t("inlineEditor.osLabel")}>
          {(labelId) => (
            <SegmentControl
              aria-labelledby={labelId}
              size="xsmall"
              className="w-full *:flex-1"
              value={input.os}
              items={OS_OPTIONS.map((o) => ({ value: o.id, label: o.label }))}
              onChange={(os) => patchBulkInput({ os })}
            />
          )}
        </FieldGroup>
        <PropertySheet>
          {/* 2 px between 32 px rows, as the form's Basics sheet. */}
          <div className="flex flex-col gap-[2px]">
            <FolderField value={input.folder} onChange={(folder) => patchBulkInput({ folder })} />
            <TagsField
              value={input.tagIds}
              newNames={input.newTags}
              onChange={(tagIds) => patchBulkInput({ tagIds })}
              onNewNamesChange={(newTags) => patchBulkInput({ newTags })}
              onCreate={teamRefusal("create") ? undefined : addBulkTagName}
            />
            <ColorRow value={input.color} onChange={(color) => patchBulkInput({ color })} />
            <NotesRow value={input.notes} onChange={(notes) => patchBulkInput({ notes })} />
          </div>
        </PropertySheet>
        <PropertySheet>
          <ProxyRow
            value={input.proxyId}
            // A pick of a proxy that exists drops the line not added yet (the form's proxy tab).
            onChange={(proxyId) => patchBulkInput({ proxyId, newProxyLine: "" })}
            newLine={input.newProxyLine}
            onNewLine={(newProxyLine) => patchBulkInput({ newProxyLine })}
          />
        </PropertySheet>
        <ExtensionPicker listOnly value={input.extensions} onChange={(extensions) => patchBulkInput({ extensions })} />
      </div>
      )}
    </DialogModal>
  );
}

/// The batch's names, as confirmed: the first few, and how many more.
/// Shown over the form, and again while the batch runs — the run's
/// input is fixed at confirm, so what is listed is what is created.
function NamesPreview({ names }: { names: string[] }) {
  const t = useT();
  if (names.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <h3 className="m-0 text-section-label text-text-soft-400">{t("bulkCreate.namesLabel")}</h3>
      <p className="m-0 text-secondary text-text-sub-600">
        {names.slice(0, 3).join(", ")}
        {names.length > 3 ? `, ${t("bulkCreate.namesMore", { n: names.length - 3 })}` : ""}
      </p>
    </div>
  );
}

/// A finished run's account: how many profiles were created, and —
/// named, with the reason — every one that was not. Nothing here
/// claims a profile the engine did not save.
function RunResults({ run }: { run: BulkRunOutcome }) {
  const t = useT();
  const created = run.results.filter((r) => r.ok).length;
  const failed = run.results.filter((r) => !r.ok);
  const total = run.results.length;
  const summary = created === 0
    ? t("bulkCreate.createdNone")
    : created === total
      ? total === 1
        ? t("bulkCreate.createdOne")
        : t("bulkCreate.createdMany", { n: total })
      : t("bulkCreate.createdSome", { ok: created, total });
  return (
    <div className="flex flex-col gap-4 py-4">
      <div className="flex flex-col gap-0.5">
        <p className="m-0 text-secondary">{summary}</p>
        {run.cancelled && (
          <p className="m-0 text-secondary text-text-sub-600">{t("bulkCreate.runStopped")}</p>
        )}
      </div>
      {failed.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <h3 className="m-0 text-section-label text-text-soft-400">{t("bulkCreate.failedLabel")}</h3>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {failed.map((r) => (
              <li key={r.name} className="text-secondary">
                <span>{r.name}</span>
                {explainError(r.error) ? (
                  <span className="text-error-text">{` — ${explainError(r.error)}`}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/// The starting point a batch's profiles share: the space's default
/// one, another, or a blank start — the form Basics tab's own pick,
/// shown once the space has one to pick.
function TemplatePicker() {
  const t = useT();
  const templates = useTemplates((s) => s.templates);
  const current = useBulkCreate((s) => s.input.templateId);
  if (templates.length === 0) return null;
  const BLANK = "blank:";
  return (
    <div data-template-picker>
      <SelectField<string>
        label={t("templates.startFrom")}
        value={current ?? BLANK}
        onChange={(v) => patchBulkInput({ templateId: v === BLANK ? null : v })}
        isSearchable={templates.length > 8}
        options={[
          { value: BLANK, label: t("templates.blank") },
          ...templates.map((x) => ({ value: x.id, label: x.name, ...(x.is_default ? { hint: t("templates.defaultMark") } : {}) })),
        ]}
      />
    </div>
  );
}
