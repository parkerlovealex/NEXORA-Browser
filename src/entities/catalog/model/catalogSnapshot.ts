/** Pinned expectations for the bundled catalog snapshot (Phase 5.4.1).
 *
 *  These values are the build-time anchor for the snapshot bundled under
 *  `public/catalog/`: release 2026.11.28.3 of the published NEXORA catalog.
 *  The loader checks the manifest and every artifact against them, so a
 *  swapped or partially updated snapshot is rejected whole. The published
 *  manifest is UNSIGNED (signing.status "unsigned") — these pins provide
 *  integrity checking only, never publisher authentication; signed remote
 *  updates remain a Phase 4.4 / 5.4.8 concern. */

export const CATALOG_RELEASE_ID = "2026.11.28.3";

export interface PinnedCatalogFile {
  sizeBytes: number;
  sha256: string;
}

export const PINNED_CATALOG_FILES: Record<
  "manifest" | "desktop" | "devices" | "uaTemplates",
  PinnedCatalogFile
> = {
  manifest: {
    sizeBytes: 1120,
    sha256: "5a0a3af04fb95731756f1e075dacc8e51663f96022f86edb40c85792a2e11489",
  },
  desktop: {
    sizeBytes: 37975,
    sha256: "ddda4e8828c994172020886c00336310097edeb44c17ecefb1b9e490b1ab4a1e",
  },
  devices: {
    sizeBytes: 140758,
    sha256: "5dc5b4fc0d4c24e54e5be26e7ff6efc6b2559f8fce274cc5d57bb72281e46a5c",
  },
  uaTemplates: {
    sizeBytes: 24956,
    sha256: "33a3d05d4c50adb1bcc43e2493f2884cfb49ce7e6184792257177abb41c360d8",
  },
};

/** Same-origin paths of the bundled snapshot (Vite copies `public/` into the
 *  packaged frontend distribution, so these ship inside the app). */
export const CATALOG_FILE_PATHS = {
  manifest: "catalog/catalog-manifest.json",
  desktop: "catalog/desktop-catalog.json",
  devices: "catalog/devices.json",
  uaTemplates: "catalog/ua_templates.json",
} as const;
