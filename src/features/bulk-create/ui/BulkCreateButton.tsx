import { Button } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { BulkCreateIcon } from "../../../shared/icons";
import { openBulkCreate } from "../model/useBulkCreate";

/// Opens the bulk create dialog: the Profiles toolbar's quiet second
/// create door, beside New profile's filled one. Nothing is created
/// from the button: the dialog holds the batch, as the form holds a
/// profile, until its own confirm runs (Stage 4B's engine).
export function BulkCreateButton() {
  const t = useT();
  return (
    <Button
      variant="neutral" mode="stroke" size="xsmall"
      leftIcon={<BulkCreateIcon className="size-3.5" />}
      onClick={openBulkCreate}
    >
      {t("bulkCreate.open")}
    </Button>
  );
}
