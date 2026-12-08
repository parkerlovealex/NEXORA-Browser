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
import { firstBulkProblem, parseQuantity } from "../model/bulkCreate";
import {
  addBulkTagName, bulkProblemsOf, bulkRightsProblem, closeBulkCreate, isBulkDirty, patchBulkInput,
  plannedNames, submitBulkCreate, useBulkCreate,
} from "../model/useBulkCreate";

/// Bulk create (Stage 4A): the Profiles toolbar's second create door,
/// one dialog holding one batch's values — the single profile form's
/// own fields, in its own arrangement, writing nothing while it is
/// open. Its structure and validation are this stage; the engine that
/// runs a valid batch is Stage 4B, and until it lands the confirm
/// stays disabled with the reason in the footer, as the kit requires
/// (never a grey button alone). Mounted once in the app shell, like
/// the profile form.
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
  const problems = bulkProblemsOf(input);
  const names = plannedNames(input);
  const quantity = parseQuantity(input.quantity);
  const refusal = bulkRightsProblem(input);
  const dirty = isBulkDirty();
  const note = firstBulkProblem(problems) ?? refusal ?? t("bulkCreate.notReady");
  const confirmLabel = quantity !== null && quantity >= 1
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
      // Stage 4A: no engine yet (see the model's submitBulkCreate).
      // Disabled, with the reason under it; Stage 4B enables it.
      isDisabled
      confirmLabel={confirmLabel}
      onConfirm={submitBulkCreate}
      footerNote={note}
    >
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
        {names.length > 0 && (
          <div className="flex flex-col gap-0.5">
            <h3 className="m-0 text-section-label text-text-soft-400">{t("bulkCreate.namesLabel")}</h3>
            <p className="m-0 text-secondary text-text-sub-600">
              {names.slice(0, 3).join(", ")}
              {names.length > 3 ? `, ${t("bulkCreate.namesMore", { n: names.length - 3 })}` : ""}
            </p>
          </div>
        )}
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
    </DialogModal>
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
