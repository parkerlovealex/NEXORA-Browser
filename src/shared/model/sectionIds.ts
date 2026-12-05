import { SECTIONS, type Section } from "../types/index.ts";

/** Section ids retired by a rename, mapped to their successors.
 *  A saved link, a stored onboarding record, or a reload carrying
 *  an old id resolves to the section that replaced it, never to a
 *  fallback. Kept pure and separate so the migration is testable
 *  without the navigation store (which reads the live URL). */
export const LEGACY_SECTIONS: Record<string, Section> = { proxyshard: "nodemaven" };

export function resolveSectionId(value: string | null | undefined): Section | null {
    if (!value) return null;
    if (value in LEGACY_SECTIONS) return LEGACY_SECTIONS[value];
    return (SECTIONS as readonly string[]).includes(value) ? (value as Section) : null;
}

/** The onboarding record's seen-pages list, migrated: a legacy id
 *  becomes its successor in place, a current id wins over its own
 *  legacy twin, duplicates collapse, unknown ids drop out. Pure
 *  and idempotent: migrating an already-migrated list changes
 *  nothing. */
export function migrateSeenPages(pages: readonly string[]): string[] {
    const out: string[] = [];
    for (const page of pages) {
        const resolved = resolveSectionId(page);
        if (resolved && !out.includes(resolved)) out.push(resolved);
    }
    return out;
}
