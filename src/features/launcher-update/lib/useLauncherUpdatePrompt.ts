import { useEffect } from "react";
import { useTour } from "../../tour";
import { useWhatsNew } from "../../../shared/model/whatsNew";
import { useNav } from "../../../shared/model/navigation";
import { fetchLauncherOffer, offerLauncherUpdate } from "../model/launcherUpdate";

/** The first check, a little after the start: the page and its rows come first. */
const FIRST_CHECK_MS = 8_000;
/** Then again while the launcher stays open, as a release may come out meanwhile. */
const RECHECK_MS = 6 * 60 * 60 * 1000;
/** How often a found update looks for a free moment to ask. */
const WAIT_MS = 3_000;

/** Nothing else is asking: no dialog (What's new, the welcome, a question) and no tour. */
function free(): boolean {
  // Stage 6D: on the Update Center itself the card is the surface;
  // the prompt waits instead of asking the same decision twice.
  const nav = useNav.getState();
  if (nav.section === "settings" && nav.settingsTab === "updates") return false;
  const whatsNew = useWhatsNew.getState();
  if (!whatsNew.decided || whatsNew.open) return false;
  if (useTour.getState().run) return false;
  return !document.querySelector('[role="dialog"], [role="alertdialog"]');
}

/** Mount once, in the shell: when a newer launcher is out, its package is
 *  downloaded silently in the background and the "Update?" question is
 *  asked at a free moment once the package is ready (Stage 6B). */
export function useLauncherUpdatePrompt() {
  useEffect(() => {
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = (ms: number, run: () => void) => { timer = setTimeout(run, ms); };
    const sleep = (ms: number) => new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
    const check = async () => {
      const offer = await fetchLauncherOffer();
      if (gone) return;
      if (!offer) { later(RECHECK_MS, () => void check()); return; }
      // The download happens first (silently); the question waits for a
      // free moment only after the package is ready.
      const waitFree = async () => { while (!gone && !free()) await sleep(WAIT_MS); };
      void offerLauncherUpdate(offer, false, waitFree).finally(() => { if (!gone) later(RECHECK_MS, () => void check()); });
    };
    later(FIRST_CHECK_MS, () => void check());
    return () => { gone = true; clearTimeout(timer); };
  }, []);
}
