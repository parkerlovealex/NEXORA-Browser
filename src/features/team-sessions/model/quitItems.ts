/** What an ordinary quit would close (Stage 6F C2): the team/synced
 *  sessions open here, plus the locally running profiles — a quit asks
 *  about all of them by name, then the native closure closes them
 *  gracefully and aborts the quit if one cannot close. Pure, so the
 *  composition is unit-tested without the store or the backend. */

export type QuitSession = { profile_id: string; name: string };
export type QuitLocal = { id: string; name: string };

/** Which wording the quit question uses: team/synced profiles are saved
 *  and closed, local ones are only closed, and a mixed list says both. */
export type QuitMessageKind = "none" | "teamOne" | "teamMany" | "localOne" | "localMany" | "mixed";

export function quitClosure(
  open: readonly QuitSession[],
  local: readonly QuitLocal[],
): { localOnly: QuitLocal[]; kind: QuitMessageKind } {
  const named = new Set(open.map((s) => s.profile_id));
  // A team/synced profile running here is already named by its session.
  const localOnly = local.filter((p) => !named.has(p.id));
  const kind: QuitMessageKind =
    open.length === 0 && localOnly.length === 0 ? "none"
    : open.length > 0 && localOnly.length > 0 ? "mixed"
    : open.length === 1 ? "teamOne"
    : open.length > 1 ? "teamMany"
    : localOnly.length === 1 ? "localOne"
    : "localMany";
  return { localOnly, kind };
}
