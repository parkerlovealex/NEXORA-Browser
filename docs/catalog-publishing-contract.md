# Catalog publishing contract: release identity vs data revision

This document is the authoritative publishing contract for unified
catalog schema v1. It defines what the two version values on a
catalog release mean, what the publisher must write into each of
them, and what the app does and does not check. The signing,
custody and revocation rules live in
`docs/catalog-signing-and-revocation.md`; this contract governs the
version semantics those signatures authenticate.

## The two concepts

A unified catalog release carries two distinct version values, and
they are not interchangeable:

- **Release identity** — which published release this is. Carried
  by the manifest's `catalogReleaseId` and, inside the dataset, by
  `dataset.catalog_version`. The two must always be equal.
- **Data revision** — which revision of the underlying dataset
  content the release carries. Carried by the manifest's
  `artifacts.uaCatalog.dataVersion`. A release whose dataset
  content is unchanged from an earlier release RETAINS that
  earlier data revision, however new its release identity is.

A new release identity does not necessarily mean a new data
revision. Integrity checks authenticate the exact bytes of each
release regardless: the manifest signature, every artifact's
SHA-256 and size, and the dataset's internal checksum chain are
unaffected by how the data revision is labelled.

## The scenario table (schema v1)

| Publication scenario | `dataset.catalog_version` (= manifest `catalogReleaseId`) | Manifest `uaCatalog.dataVersion` |
|---|---|---|
| Initial publication | Current release ID | Initial data revision |
| Unchanged dataset carried forward | New release ID | Previous data revision retained |
| Dataset content changed | New release ID | New data revision |
| Identity-only reissue | New release ID | Previous data revision retained |

Worked example — the first two unified releases:

| Release | Release identity | Data revision | Note |
|---|---|---|---|
| Sequence 5 (`2026.12.05.1`) | `2026.12.05.1` | `2026.12.05.1` | Initial publication |
| Sequence 6 (`2026.12.05.2`) | `2026.12.05.2` | `2026.12.05.1` | Dataset carried forward unchanged (identity re-issued) |

## Publisher rules

1. **Decide "content changed" by comparison, never by note.** The
   publisher determines whether the underlying dataset content
   changed by comparing its canonical content against the previous
   release's dataset, EXCLUDING the release identity
   (`dataset.catalog_version`) and the derived integrity metadata
   (the dataset checksum value, and the manifest-side size/SHA-256
   entries). A handwritten publication note is not evidence.
2. **Recompute on every reissue.** Any reissue — carried forward,
   identity-only, or changed — recomputes the dataset checksum,
   every artifact's SHA-256 and size, and the manifest signature.
   Nothing signed is ever carried over stale.
3. **`dataVersion` is always a well-formed version value**
   (`YYYY.MM.DD.N`, a real calendar date), whether it names the
   current release or a retained earlier revision.

## What the app checks (consumer side)

For the `uaCatalog` artifact the loader requires, at full
strictness: manifest signature and canonicalization, exact
artifact size, artifact SHA-256, the dataset schema version,
`catalog_version == manifest.releaseId`, the `dataVersion` FORMAT
(a `YYYY.MM.DD.N` version value, validated by the manifest
schema), and the three-way dataset checksum agreement (manifest
entry, dataset's recorded checksum, recomputed checksum).

The loader deliberately does NOT require
`catalog_version == uaCatalog.dataVersion` for schema v1: the
dataset embeds no separate data-revision field, so equating the
two would re-impose the conflation this contract exists to remove
— and would reject legitimate carried-forward releases such as
sequence 6. The consumer-side rows of this contract are encoded
as tests in `catalogLoader.test.ts` ("Publisher contract: …") and
exercised end-to-end by the staging suite and the real-artifact
regression.

The desktop, devices and uaTemplates artifacts are different:
each embeds its release identity and its data version as two
distinct fields, and the loader keeps BOTH equality checks for
them. Nothing in this contract relaxes those artifacts.

## Future schema revisions

A future dataset schema version may add a distinct embedded
data-revision field so the app can check two real fields again.
No schema migration is authorized by this contract; schema v1
releases follow the rules above.
