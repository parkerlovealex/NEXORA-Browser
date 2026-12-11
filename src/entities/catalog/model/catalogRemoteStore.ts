import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  nativeDiscoveryFetcher,
  type DiscoveryFetcher,
  type DiscoveryInvokeReply,
} from "./catalogDiscovery.ts";
import type { GroupedIndexAttestation } from "./catalogLoader.ts";

/** The TypeScript side of the Rust catalog store (Phase 5.4.8.3).
 *  The store is a narrow, catalog-only surface: callers name a
 *  release, a fixed catalog file and an area — never a path — and
 *  the Rust side confines everything to the app's catalog-store
 *  directory, validates release IDs itself, and performs the durable
 *  operations (per-hop validated downloads, promotion, the ordered
 *  pointer swap). This interface exists so the staging pipeline can
 *  run against an in-memory store in tests. */

export type CatalogStoreArea = "staging" | "snapshots";

export interface CatalogStore {
  /** Download one asset into staging under a streamed byte cap;
   *  resolves with the received byte count. */
  download(releaseId: string, fileName: string, url: string, maxBytes: number): Promise<number>;
  /** Stream the grouped device index into staging, natively
   *  (v2.3.0 Stage 1): the native side prechecks free disk space
   *  for the COMPLETE staging operation (totalStagingBytes),
   *  streams to a .part file with exact-size enforcement and an
   *  incremental SHA-256, and promotes atomically only on an exact
   *  size match. The index bytes never cross IPC. Resolves with
   *  the received byte count. */
  downloadGroupedIndex(releaseId: string, url: string, totalStagingBytes: number): Promise<number>;
  /** Natively re-validate a stored grouped index (v2.3.0 Stage 1):
   *  one streaming pass computing the SHA-256 and running the
   *  COMPLETE structural validation of the whole document against
   *  the signed manifest's expectations. Resolves with the
   *  attestation (measured size/hash + device count), or null on
   *  any mismatch or structural failure. Stored artifacts are
   *  revalidated through this before being trusted again. */
  validateGroupedIndex(
    area: CatalogStoreArea,
    releaseId: string,
    expected: { sizeBytes: number; sha256: string; schemaVersion: number },
  ): Promise<GroupedIndexAttestation | null>;
  readFile(area: CatalogStoreArea, releaseId: string, fileName: string): Promise<Uint8Array>;
  /** Move a fully verified staging directory into snapshots.
   *  Refuses when the snapshot already exists. */
  promote(releaseId: string): Promise<void>;
  /** Atomically replace the active pointer, preserving the current
   *  one as the last-known-good backup first. */
  /** Phase 5.4.8.4 (Amendment A): atomically write the authoritative
   *  bundled-state marker as the current pointer and remove the
   *  backup pointer, under the store's commit lock. */
  restoreBundled(): Promise<void>;
  /** preserveCurrent is the pipeline's verified judgment (Finding B):
   *  true only when the current pointer parses and its snapshot fully
   *  re-verifies — otherwise the store leaves the existing backup
   *  pointer exactly as it stands. expectedCurrentSha256 is the
   *  optimistic-concurrency guard: the SHA-256 (lowercase hex) of the
   *  exact current-pointer bytes the judgment was made against, or
   *  null when no pointer existed; the store refuses the commit,
   *  writing nothing, if the on-disk pointer no longer matches. */
  commitPointer(
    pointerBytes: Uint8Array,
    preserveCurrent: boolean,
    expectedCurrentSha256: string | null,
  ): Promise<void>;
  readPointer(which: "current" | "previous"): Promise<Uint8Array | null>;
  discard(area: CatalogStoreArea, releaseId: string): Promise<void>;
  listSnapshots(): Promise<string[]>;
}

const toBytes = (v: number[] | Uint8Array): Uint8Array =>
  v instanceof Uint8Array ? v : Uint8Array.from(v);

/** The native check-history record's transport (v2.3.0 Stage 1):
 *  raw bytes in and out; the record's shape and vocabulary are
 *  catalogCheckHistory's business, never the store's. */
export interface CatalogCheckHistoryStore {
  readCheckHistory(): Promise<Uint8Array | null>;
  writeCheckHistory(bytes: Uint8Array): Promise<void>;
}

/** The durable staged-update record's transport (v2.3.0 Stage
 *  6C): raw bytes in and out, exactly like the check history —
 *  the record's shape is catalogStagedRecord's business, and the
 *  record is bookkeeping only; commit re-verifies every staged
 *  byte before the pointer can move. */
export interface CatalogStagedStore {
  readStagedRecord(): Promise<Uint8Array | null>;
  writeStagedRecord(bytes: Uint8Array): Promise<void>;
  clearStagedRecord(): Promise<void>;
}

export function tauriStagedStore(): CatalogStagedStore | null {
  if (!isTauri()) return null;
  return {
    async readStagedRecord() {
      const v = await invoke<number[] | null>("catalog_store_read_staged");
      return v === null ? null : toBytes(v);
    },
    async writeStagedRecord(bytes) {
      await invoke("catalog_store_write_staged", { bytes: Array.from(bytes) });
    },
    async clearStagedRecord() {
      await invoke("catalog_store_clear_staged");
    },
  };
}

export function tauriCheckHistoryStore(): CatalogCheckHistoryStore | null {
  if (!isTauri()) return null;
  return {
    async readCheckHistory() {
      const v = await invoke<number[] | null>("catalog_store_read_check_history");
      return v === null ? null : toBytes(v);
    },
    async writeCheckHistory(bytes) {
      await invoke("catalog_store_write_check_history", { bytes: Array.from(bytes) });
    },
  };
}

/** The production store, backed by the Rust catalog-store commands.
 *  Returns null outside the Tauri app (browser dev, unit tests),
 *  where remote catalogs simply do not exist and the bundled catalog
 *  is the only source. */
export function tauriCatalogStore(): CatalogStore | null {
  if (!isTauri()) return null;
  return {
    async download(releaseId, fileName, url, maxBytes) {
      return invoke<number>("catalog_store_download", { releaseId, fileName, url, maxBytes });
    },
    async downloadGroupedIndex(releaseId, url, totalStagingBytes) {
      return invoke<number>("catalog_store_download_streamed", { releaseId, url, totalStagingBytes });
    },
    async validateGroupedIndex(area, releaseId, expected) {
      return invoke<GroupedIndexAttestation | null>("catalog_store_validate_grouped", {
        area,
        releaseId,
        expectedSize: expected.sizeBytes,
        expectedSha256: expected.sha256,
        expectedSchemaVersion: expected.schemaVersion,
      });
    },
    async readFile(area, releaseId, fileName) {
      return toBytes(await invoke<number[]>("catalog_store_read_file", { area, releaseId, fileName }));
    },
    async promote(releaseId) {
      await invoke("catalog_store_promote", { releaseId });
    },
    async commitPointer(pointerBytes, preserveCurrent, expectedCurrentSha256) {
      await invoke("catalog_store_commit_pointer", {
        pointer: Array.from(pointerBytes),
        preserveCurrent,
        expectedCurrentSha256,
      });
    },
    async readPointer(which) {
      const v = await invoke<number[] | null>("catalog_store_read_pointer", { which });
      return v === null ? null : toBytes(v);
    },
    async discard(area, releaseId) {
      await invoke("catalog_store_discard", { area, releaseId });
    },
    async listSnapshots() {
      return invoke<string[]>("catalog_store_list_snapshots");
    },
    async restoreBundled() {
      await invoke("catalog_store_restore_bundled");
    },
  };
}

/** The production discovery fetcher, backed by the Rust
 *  `catalog_discover_latest` command (Phase 5.4.8.6 fix): the
 *  webview fetch it replaces is blocked by the production CSP
 *  before it can leave the app. Returns null outside the Tauri
 *  app, mirroring tauriCatalogStore — and the one production
 *  caller (the catalog store's checkNow) only runs when a Tauri
 *  store exists, so discovery in the installed app always takes
 *  this native path. */
export function tauriDiscoveryFetcher(): DiscoveryFetcher | null {
  if (!isTauri()) return null;
  return nativeDiscoveryFetcher(async (command) => invoke<DiscoveryInvokeReply>(command));
}

/** The production pointer fetcher (v2.3.0 Stage 1), backed by the
 *  Rust `catalog_fetch_pointer` command: the caller names the
 *  source, the URL is a Rust-side constant. Returns null outside
 *  the Tauri app, mirroring tauriDiscoveryFetcher. */
export function tauriPointerFetcher():
  | ((source: "pages" | "raw") => Promise<DiscoveryInvokeReply>)
  | null {
  if (!isTauri()) return null;
  return async (source) => invoke<DiscoveryInvokeReply>("catalog_fetch_pointer", { source });
}

/** The production release-list fetcher for bounded archival
 *  recovery (v2.3.0 Stage 1), backed by the Rust
 *  `catalog_discover_release_list` command. */
export function tauriReleaseListFetcher(): (() => Promise<DiscoveryInvokeReply>) | null {
  if (!isTauri()) return null;
  return async () => invoke<DiscoveryInvokeReply>("catalog_discover_release_list");
}
