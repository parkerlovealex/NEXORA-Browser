import { useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button } from "@proxyshard/shardx-ui-kit";
import { GH_REPO_URL } from "../../../shared/lib/utils";
import { useWhatsNew } from "../../../shared/model/whatsNew";
import { toast } from "../../../shared/model/toast";
import { useOnboarding } from "../../../features/onboarding";
import { takeTheTour } from "../../../features/tour";
import { useT } from "../../../shared/i18n";
import { DetailRow, DetailsCard } from "../../../shared/ui/DetailsCard";

export function AboutSection() {
  const t = useT();
  const openWhatsNew = useWhatsNew((s) => s.setOpen);
  const tipsOff = useOnboarding((s) => s.tipsOff);
  const replayRef = useRef<HTMLButtonElement>(null);
  // Stage 6D: update status and actions live in the Update Center
  // (Settings → Updates) alone; About keeps the version itself.
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    getVersion().then(setVersion).catch(() => {});
  }, []);

  // Page tips back on. This page counts as seen, so the press does not start
  // a tip over you; the toast says what happened, and the keyboard moves to
  // the button beside, as this one leaves.
  const tipsOn = () => {
    const onboarding = useOnboarding.getState();
    onboarding.markPageSeen("settings");
    onboarding.setTipsOff(false);
    toast.ok(t("settings.aboutTipsOn"));
    replayRef.current?.focus();
  };

  // The details card (owner, "more air"): the version, which a person may
  // copy for a bug report, and the update status; the actions under it.
  return (
    <div className="flex flex-col gap-[10px]">
      <DetailsCard id="about" title="NEXORA Browser">
        <DetailRow id="version" label={t("settings.aboutVersionLabel")} copy={version ? { value: version } : undefined}>
          {version ?? "…"}
        </DetailRow>
      </DetailsCard>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => openWhatsNew(true)}>
          {t("whatsNew.title")}
        </Button>
        {/* Replay goes to Profiles first, through the unsaved-changes guard (Settings has its own Save bar). */}
        <Button ref={replayRef} variant="neutral" mode="stroke" size="xsmall" onClick={() => void takeTheTour()}>
          {t("settings.aboutReplayTour")}
        </Button>
        {tipsOff && (
          <Button variant="neutral" mode="ghost" size="xsmall" onClick={tipsOn}>
            {t("settings.aboutTipsAgain")}
          </Button>
        )}
        <Button variant="neutral" mode="ghost" size="xsmall" onClick={() => void openUrl(GH_REPO_URL).catch(() => {})}>
          GitHub
        </Button>
      </div>
    </div>
  );
}
