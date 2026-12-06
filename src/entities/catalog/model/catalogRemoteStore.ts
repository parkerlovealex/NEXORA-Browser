import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  nativeDiscoveryFetcher,
  type DiscoveryFetcher,
  type DiscoveryInvokeReply,
} from "./catalogDiscovery.ts";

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
