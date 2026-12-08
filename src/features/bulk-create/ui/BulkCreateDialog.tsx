import { useState } from "react";
import { DialogModal, Input, ProgressBar, SegmentControl } from "@proxyshard/shardx-ui-kit";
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
import { summarizeBulkRun, type BulkProfileResult, type BulkRunOutcome } from "../model/bulkEngine";
import {
  addBulkTagName, bulkProblemsOf, bulkRightsProblem, closeBulkCreate, isBulkDirty, patchBulkInput,
  plannedNames, stopBulkCreate, submitBulkCreate, useBulkCreate,
} from "../model/useBulkCreate";

/// Bulk create: the Profiles toolbar's second create door, one dialog
/// holding one batch's values — the single profile form's own fields,
/// in its own arrangement, writing nothing while it is open. Confirm
/// runs the batch through the engine (Stage 4B), one profile at a
/// time; while it runs the dialog shows the run's progress, with a
/// Stop control that lets the profile in flight land and starts no
/// other (Stage 4C), and when it lands, the run's account — what was
/// created, and what was not, with the reason. Mounted once in the
/// app shell, like the profile form.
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
  const stopping = useBulkCreate((s) => s.stopping);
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
      // While the batch runs, the footer's other button is its Stop
      // control (the import dialog's shape): it asks the batch to
      // stop and the dialog stays to show the account. Otherwise the
      // button is the plain Cancel it has always been.
      cancelLabel={running ? (stopping ? t("bulkCreate.stopping") : t("bulkCreate.stop")) : undefined}
      onCancel={running ? stopBulkCreate : undefined}
      footerNote={run ? undefined : note}
    >
      {run ? (
        <RunResults run={run} />
      ) : running ? (
        <div className="flex flex-col gap-4 py-4">
          <RunProgress />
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

/// A running batch's progress (Stage 4C): where it stands, as the
/// engine reports it — the profile being made, how far the batch has
/// come, and how the outcomes so far split. The import dialog's
/// progress shape: a line, the kit's bar, the counts under it.
function RunProgress() {
  const t = useT();
  const progress = useBulkCreate((s) => s.progress);
  if (!progress) {
    return <p className="m-0 text-secondary text-text-sub-600">{t("bulkCreate.creating")}</p>;
  }
  // The profile in flight counts toward the bar: it is the one the
  // line names — profile 7 of 10 stands at 70%.
  const position = progress.done + (progress.current ? 1 : 0);
  return (
    <div className="flex flex-col gap-1.5" data-bulk-progress>
      <span className="text-secondary text-text-sub-600">
        {progress.current
          ? t("bulkCreate.progressOf", { n: position, total: progress.total })
          : t("bulkCreate.creating")}
      </span>
      <ProgressBar aria-label={t("bulkCreate.title")} value={position} max={progress.total} showValue />
      <div className="flex gap-4">
        <span className="text-secondary text-text-sub-600">{t("bulkCreate.createdCount", { n: progress.created })}</span>
        <span className="text-secondary text-text-sub-600">{t("bulkCreate.failedCount", { n: progress.failed })}</span>
        <span className="text-secondary text-text-sub-600">{t("bulkCreate.remainingCount", { n: progress.total - progress.done })}</span>
      </div>
      {progress.current && (
        <span className="text-secondary text-text-sub-600">{t("bulkCreate.creatingProfile", { name: progress.current })}</span>
      )}
    </div>
  );
}

/// A finished run's account: how many profiles were created, how
/// many of the plan were never attempted, and — named, with the
/// reason — every one that was not fully made. A profile that was
/// created but whose later step failed is named apart: it exists,
/// and the account does not say otherwise. Nothing here claims a
/// profile the engine did not save, and a stopped batch is never
/// reported as a finished one.
function RunResults({ run }: { run: BulkRunOutcome }) {
  const t = useT();
  const { created, partly, failed, notAttempted } = summarizeBulkRun(run);
  const total = run.planned;
  const summary = created.length === 0
    ? t("bulkCreate.createdNone")
    : created.length === total
      ? total === 1
        ? t("bulkCreate.createdOne")
        : t("bulkCreate.createdMany", { n: total })
      : t("bulkCreate.createdSome", { ok: created.length, total });
  return (
    <div className="flex flex-col gap-4 py-4">
      <div className="flex flex-col gap-0.5">
        <p className="m-0 text-secondary">{summary}</p>
        {run.cancelled && (
          <p className="m-0 text-secondary text-text-sub-600">{t("bulkCreate.runStopped")}</p>
        )}
        {notAttempted > 0 && (
          <p className="m-0 text-secondary text-text-sub-600">
            {notAttempted === 1
              ? t("bulkCreate.notAttemptedOne")
              : t("bulkCreate.notAttemptedMany", { n: notAttempted })}
          </p>
        )}
      </div>
      {failed.length > 0 && <ResultList label={t("bulkCreate.failedLabel")} results={failed} />}
      {partly.length > 0 && (
        <div className="flex flex-col gap-1">
          <ResultList label={t("bulkCreate.partlyLabel")} results={partly} />
          <p className="m-0 text-help text-text-sub-600">{t("bulkCreate.partlyNote")}</p>
        </div>
      )}
    </div>
  );
}

/// One named group of a run's outcomes: each profile, with the
/// reason it did not fully land where the pipeline gave one.
function ResultList({ label, results }: { label: string; results: BulkProfileResult[] }) {
  return (
    <div className="flex flex-col gap-0.5">
      <h3 className="m-0 text-section-label text-text-soft-400">{label}</h3>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {results.map((r) => (
          <li key={r.name} className="text-secondary">
            <span>{r.name}</span>
            {explainError(r.error) ? (
              <span className="text-error-text">{` — ${explainError(r.error)}`}</span>
            ) : null}
          </li>
        ))}
      </ul>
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
