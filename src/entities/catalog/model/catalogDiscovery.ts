import { parseStrictJson } from "./catalogVerify.ts";

/** Phase 5.4.8.2 — remote catalog discovery.
 *
 *  Discovery answers one question: does the data repository currently
 *  offer a catalog release, and where are its files? Discovery is NOT
 *  trust. An "offer" from this module is an untrusted pointer: nothing
 *  here downloads a catalog asset, verifies a signature, compares
 *  versions, writes storage, or changes application state. Phase
 *  5.4.8.3 must re-validate everything (including the asset URLs this
 *  module already validated) before any byte is downloaded, and the
 *  5.4.8.1 verifier alone decides authenticity.
 *
 *  Every failure — network, HTTP, malformed metadata, wrong shape —
 *  returns { status: "none" }. There is no third outcome. */

export const CATALOG_RELEASES_ENDPOINT =
  "https://api.github.com/repos/parkerlovealex/NEXORA/releases/latest";

export const MAX_METADATA_BYTES = 256 * 1024;

/** The exact asset set of a catalog release, with size caps in bytes. */
export const CATALOG_ASSET_CAPS = {
  manifest: { name: "catalog-manifest.json", maxBytes: 64 * 1024 },
  signature: { name: "catalog-manifest.sig", maxBytes: 1024 },
  desktop: { name: "desktop-catalog.json", maxBytes: 1024 * 1024 },
  devices: { name: "devices.json", maxBytes: 2 * 1024 * 1024 },
  uaTemplates: { name: "ua_templates.json", maxBytes: 1024 * 1024 },
} as const;

export type CatalogAssetRole = keyof typeof CATALOG_ASSET_CAPS;

export interface CatalogAssetOffer {
  name: string;
  sizeBytes: number;
  downloadUrl: string;
  /** GitHub-reported digest ("sha256:<hex>") when supplied. Metadata
   *  only — never a substitute for the signed manifest's own hashes. */
  digest: string | null;
}

export type CatalogDiscoveryResult =
  | {
      status: "offer";
      releaseTag: string;
      catalogReleaseId: string;
      assets: Record<CatalogAssetRole, CatalogAssetOffer>;
    }
  | { status: "none"; reason: string };

/** The minimal response shape discovery needs. The real fetch Response
 *  satisfies it structurally; tests inject stubs, so the suite never
 *  touches the network. The body is consumed as a byte stream so the
 *  size cap can be enforced on bytes actually received, before any
 *  decoding happens. */
export interface DiscoveryResponse {
  readonly status: number;
  readonly url?: string;
  readonly body: ReadableStream<Uint8Array> | null;
}

/** Reads a response body incrementally, enforcing the byte cap on
 *  actual received bytes. The moment the cap is exceeded the stream
 *  is cancelled and null is returned — an oversized body is never
 *  fully buffered. */
async function readBoundedBody(response: DiscoveryResponse): Promise<Uint8Array | null> {
  if (response.body === null) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value !== undefined && value.byteLength > 0) {
      total += value.byteLength;
      if (total > MAX_METADATA_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // A failed cancel changes nothing: the body is rejected.
        }
        return null;
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export interface DiscoveryRequestInit {
  redirect: "error";
  credentials: "omit";
  referrerPolicy: "no-referrer";
  headers: Record<string, string>;
}

export type DiscoveryFetcher = (
  url: string,
  init: DiscoveryRequestInit,
) => Promise<DiscoveryResponse>;

const defaultFetcher: DiscoveryFetcher = (url, init) =>
  globalThis.fetch(url, init) as Promise<DiscoveryResponse>;

/** The native discovery transport's reply (Rust
 *  `catalog_discover_latest`): an HTTP status and the raw body
 *  bytes. Tauri serializes the byte vector as a number array. */
export interface DiscoveryInvokeReply {
  status: number;
  body: number[] | Uint8Array;
}

export type DiscoveryInvoke = (command: string) => Promise<DiscoveryInvokeReply>;

/** Production discovery transport (Phase 5.4.8.6 fix). The HTTP
 *  request itself runs in the Rust catalog store — the production
 *  CSP (`connect-src 'self' ipc: http://ipc.localhost`) forbids
 *  the webview from reaching api.github.com, so the fetch-based
 *  transport could never complete in the installed app. The Rust
 *  command takes no input: the endpoint is fixed there, redirects
 *  are refused there, and the byte cap is enforced there. This
 *  adapter only reshapes its reply into the DiscoveryResponse the
 *  unchanged validation pipeline consumes; the reported URL is
 *  the endpoint itself, which is necessarily where a
 *  redirect-refusing transport's answer came from. A transport
 *  failure rejects, and discoverCatalogRelease maps that to
 *  { status: "none", reason: "discovery request failed" } exactly
 *  as it did for a failed fetch. */
export function nativeDiscoveryFetcher(invokeNative: DiscoveryInvoke): DiscoveryFetcher {
  return async () => {
    const reply = await invokeNative("catalog_discover_latest");
    const bytes = reply.body instanceof Uint8Array ? reply.body : Uint8Array.from(reply.body);
    return {
      status: reply.status,
      url: CATALOG_RELEASES_ENDPOINT,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          if (bytes.byteLength > 0) controller.enqueue(bytes);
          controller.close();
        },
      }),
    };
  };
}

const none = (reason: string): CatalogDiscoveryResult => ({ status: "none", reason });

const TAG_PATTERN = /^catalog-(\d{4}\.\d{2}\.\d{2}\.\d+)$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** Hosts an asset download URL may point at. The API returns github.com
 *  URLs, which redirect at download time to
 *  release-assets.githubusercontent.com (verified against a real
 *  NEXORA-Browser v2.1.8 release asset, 2026-12-02, during the
 *  5.4.8.3 correction round); objects.githubusercontent.com is the
 *  legacy asset host. These three exact hosts, nothing else — never a
 *  wildcard. 5.4.8.3 must repeat this validation independently before
 *  downloading, and the Rust transport re-validates every hop. */
const ASSET_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

export function isValidCatalogAssetUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw === "") return false;
  // The WHATWG parser normalizes the default port away — an explicitly
  // written ":443" comes back as port "" — so the raw authority is
  // checked as well as the parsed properties: any colon in the
  // authority means a port (or userinfo, rejected below too) was
  // written explicitly, and every explicit port is refused.
  const schemeEnd = raw.indexOf("://");
  if (schemeEnd === -1) return false;
  const afterScheme = raw.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (authority.includes(":")) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.port !== "") return false;
  return ASSET_HOSTS.has(url.hostname);
}

export async function discoverCatalogRelease(
  fetcher: DiscoveryFetcher = defaultFetcher,
): Promise<CatalogDiscoveryResult> {
  let response: DiscoveryResponse;
  try {
    response = await fetcher(CATALOG_RELEASES_ENDPOINT, {
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { Accept: "application/vnd.github+json" },
    });
  } catch {
    return none("discovery request failed");
  }
  if (response.status !== 200) return none(`unexpected HTTP status ${response.status}`);
  // Amendment A: with redirect:"error" a real fetch never lands on a
  // different origin; if a response nevertheless reports a final URL,
  // it must be the endpoint's own origin.
  if (typeof response.url === "string" && response.url !== "") {
    let finalOrigin: string | null = null;
    try {
      finalOrigin = new URL(response.url).origin;
    } catch {
      finalOrigin = null;
    }
    if (finalOrigin !== "https://api.github.com") {
      return none("discovery response arrived from an unexpected origin");
    }
  }

  let bodyBytes: Uint8Array | null;
  try {
    bodyBytes = await readBoundedBody(response);
  } catch {
    return none("discovery response body could not be read");
  }
  if (bodyBytes === null) return none("discovery metadata is oversized");
  let bodyText: string;
  try {
    bodyText = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes);
  } catch {
    return none("discovery metadata is not valid UTF-8");
  }

  let release: any;
  try {
    release = parseStrictJson(bodyText);
  } catch {
    return none("discovery metadata is not valid strict JSON");
  }
  if (!release || typeof release !== "object" || Array.isArray(release)) {
    return none("discovery metadata is not an object");
  }
  // Amendment D: unknown extra fields are ignored throughout; the
  // fields discovery depends on must be present and well-formed.
  if (release.draft !== false || release.prerelease !== false) {
    return none("latest release is a draft or prerelease");
  }
  if (typeof release.tag_name !== "string") return none("release tag is missing");
  const tagMatch = TAG_PATTERN.exec(release.tag_name);
  if (tagMatch === null) return none("latest release is not a catalog release");
  if (!Array.isArray(release.assets)) return none("release assets are missing");

  const roles = Object.keys(CATALOG_ASSET_CAPS) as CatalogAssetRole[];
  if (release.assets.length !== roles.length) {
    return none("catalog release does not carry exactly the expected assets");
  }
  const byName = new Map<string, any>();
  for (const asset of release.assets) {
    if (!asset || typeof asset !== "object" || Array.isArray(asset)) {
      return none("release asset entry is malformed");
    }
    if (typeof asset.name !== "string" || asset.name === "") {
      return none("release asset entry is malformed");
    }
    if (byName.has(asset.name)) return none("catalog release carries a duplicate asset");
    byName.set(asset.name, asset);
  }

  const assets = {} as Record<CatalogAssetRole, CatalogAssetOffer>;
  for (const role of roles) {
    const spec = CATALOG_ASSET_CAPS[role];
    const asset = byName.get(spec.name);
    if (asset === undefined) return none(`catalog release is missing ${spec.name}`);
    if (
      typeof asset.size !== "number" ||
      !Number.isSafeInteger(asset.size) ||
      asset.size < 0 ||
      asset.size > spec.maxBytes
    ) {
      return none(`asset ${spec.name} reports an invalid or oversized size`);
    }
    if (!isValidCatalogAssetUrl(asset.browser_download_url)) {
      return none(`asset ${spec.name} reports an unacceptable download URL`);
    }
    let digest: string | null = null;
    if (asset.digest !== undefined && asset.digest !== null) {
      if (typeof asset.digest !== "string" || !DIGEST_PATTERN.test(asset.digest)) {
        return none(`asset ${spec.name} reports a malformed digest`);
      }
      digest = asset.digest;
    }
    assets[role] = {
      name: spec.name,
      sizeBytes: asset.size,
      downloadUrl: asset.browser_download_url,
      digest,
    };
  }
  // Any asset whose name is not one of the five is an extra asset.
  if (byName.size !== roles.length) return none("catalog release carries unexpected assets");

  return {
    status: "offer",
    releaseTag: release.tag_name,
    catalogReleaseId: tagMatch[1],
    assets,
  };
}
