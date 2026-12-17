import { t } from "../../../shared/i18n";
import { confirmModal } from "../../../shared/model/confirm";
import { teamSessions, useSpace, type OpenSession } from "../../../entities/space";
import { isSaving, useProfile } from "../../../entities/profile";
import { quitClosure } from "./quitItems";

/// What becomes of a team/synced profile a quit closes, by name.
function sessionNote(s: OpenSession): string {
  const teams = useSpace.getState().state?.teams ?? [];
  // A synced profile's team is the sync server's, not a team joined here.
  if (s.mine) return isSaving(s.profile_id) ? t("quitSessions.savingSynced") : t("quitSessions.synced");
  const team = teams.find((x) => x.id === s.team_id)?.name;
  // Closed already, its session still on its way: quitting waits for it.
  if (isSaving(s.profile_id)) return team ? t("quitSessions.saving", { team }) : t("quitSessions.savingUnnamed");
  return team ? t("quitSessions.team", { team }) : t("quitSessions.teamUnnamed");
}

/// The update install's question: it saves and closes the team and synced
/// profiles open here (the Restart confirmation already named the running
/// ones). True: go on.
export async function confirmOpenSessions(): Promise<boolean> {
  const open = await teamSessions();
  if (open.length === 0) return true;
  const ok = await confirmModal({
    title: t("quitSessions.title"),
    message: open.length === 1 ? t("quitSessions.messageOne") : t("quitSessions.messageMany"),
    items: open.map((s) => ({ label: s.name, note: sessionNote(s) })),
    confirmLabel: t("quitSessions.confirm"),
  });
  return ok === true;
}

/// An ordinary quit's question (Stage 6F C2): it closes every profile open
/// here — local ones too, named, not just team/synced — gracefully, and
/// the quit aborts if one cannot close (lib.rs `exit_app`), so the
/// question names each one and what becomes of it. True: go on and quit.
export async function confirmQuitClosure(): Promise<boolean> {
  const open = await teamSessions();
  const s = useProfile.getState();
  const local = s.profiles.filter((p) => s.running[p.id]).map((p) => ({ id: p.id, name: p.name }));
  const { localOnly, kind } = quitClosure(open, local);
  if (kind === "none") return true;
  const message =
    kind === "teamOne" ? t("quitSessions.messageOne")
    : kind === "teamMany" ? t("quitSessions.messageMany")
    : kind === "localOne" ? t("quitSessions.messageLocalOne")
    : kind === "localMany" ? t("quitSessions.messageLocalMany")
    : t("quitSessions.messageMixed");
  const ok = await confirmModal({
    title: t("quitSessions.title"),
    message,
    items: [
      ...open.map((x) => ({ label: x.name, note: sessionNote(x) })),
      ...localOnly.map((p) => ({ label: p.name, note: t("quitSessions.local") })),
    ],
    confirmLabel:
      kind === "localOne" || kind === "localMany" ? t("quitSessions.confirmLocal") : t("quitSessions.confirm"),
  });
  return ok === true;
}
