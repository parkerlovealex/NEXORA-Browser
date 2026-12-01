import { Button, Modal } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../../shared/i18n";
import type { PresetChange } from "../../../../entities/profile";

/// The complete-preset confirmation (Phase 4.3c.5): every field the preset
/// will change, with its real before/after values. Confirm applies all of
/// them in one patch; cancel applies none. Nothing outside this list is
/// touched — that is the promise the dialog makes.
/// The confirmation's field labels, one literal key per field so the
/// translation checker sees every call.
function fieldLabel(t: ReturnType<typeof useT>, field: string): string {
  switch (field) {
    case "gpu": return t("presetConfirm.field.gpu");
    case "platform": return t("presetConfirm.field.platform");
    case "userAgent": return t("presetConfirm.field.userAgent");
    case "platformVersion": return t("presetConfirm.field.platformVersion");
    case "navigatorPlatform": return t("presetConfirm.field.navigatorPlatform");
    case "clientHintsPlatform": return t("presetConfirm.field.clientHintsPlatform");
    case "cores": return t("presetConfirm.field.cores");
    case "memory": return t("presetConfirm.field.memory");
    case "display": return t("presetConfirm.field.display");
    default: return field;
  }
}

export function PresetConfirmModal({
  open,
  changes,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  changes: PresetChange[];
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={t("presetConfirm.title")}
      footer={
        <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2">
          <Button size="xsmall" variant="neutral" mode="stroke" onClick={onCancel}>
            {t("presetConfirm.cancel")}
          </Button>
          <Button size="xsmall" variant="primary" mode="filled" onClick={onConfirm}>
            {t("presetConfirm.apply")}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3 text-body text-text-sub-600">
        <p className="m-0">{t("presetConfirm.body")}</p>
        <div className="overflow-hidden rounded-control bg-bg-weak-50">
          {changes.map((c) => (
            <div
              key={c.field}
              className="grid grid-cols-[110px_1fr_1fr] gap-2 border-b border-stroke-soft-200 px-3 py-2 text-secondary last:border-b-0"
            >
              <span className="text-text-soft-400">{fieldLabel(t, c.field)}</span>
              <span className="min-w-0 break-words text-text-sub-600">{c.current}</span>
              <span className="min-w-0 break-words text-text-strong-950">{c.proposed}</span>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}
