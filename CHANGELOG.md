# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `GatewayAPI.gqlRequest` takes `{ failOnErrors: true }`, to throw when the gateway reports any GraphQL
  error, even beside data. The default is unchanged.

### Fixed

- **A password change another client gave up no longer locks a drive.** Two devices changing a drive's
  password at once leave the loser's `drive-key` record behind, under a key nothing was written with. Core
  now follows ArweaveFS.md, "Orphaned records": a record is left out when its key is not one the password or
  key given opens, every record of that key was mined over an hour ago, and no drive entity the owner posted
  names the key. Before, the drive was read-only, and the current password was told to use a new password
  that never took effect. The check is never stored: a read reuses it for a minute at most. Nothing is left
  out when the gateway can't be asked or reports an error beside its answer, nor when the drive's newest
  entity names the key. A key read while the change was in progress writes once the record, still listed,
  is found to be an orphan in the same listing the write checks; a gateway that stops listing it doesn't
  release it. A key read after a change was given up remembers its records (`RingDriveKey.orphanedTxIds`),
  and a write with it holds them to the same test. Such a write reads the records again, and finds each
  record it was let through by still listed and an orphan still, whatever key it holds. An orphan seen
  once, by any reader including a password lookup once the password is found right, stays seen for
  the process, per gateway and drive in any case: every later write needs it listed still, until the user
  ignores it; a listing that
  fails is the gateway's error, not a password change. It asks the drive's newest entity afresh too
  before it goes out, and what one gateway showed is never reused for another. It applies to the key ring, to `getPrivateDriveKey`, and to the web build's check for
  password changes. `ignoreDriveKeyRecords` is still there for any other record.
- **Downloading a public file that is an Arweave manifest saves the manifest.** Public file data is now read
  from `/raw/<txId>`. At `/<txId>` a gateway serves the page a manifest points to, so the saved file was that
  page. A gateway that answers 404 at `/raw/` is asked at `/<txId>`, as before.

## [5.4.0] - 2026-12-15

### Security

- **The `Cipher` tag can no longer switch off a private entity's authentication.** The tag comes from the
  gateway and nothing authenticates it. A drive entity tagged `AES256-CTR` used to be decrypted without its
  GCM tag being checked, so a gateway could make the drive password check accept a wrong password. The
  rules now follow ArweaveFS.md, "Ciphers":
    - Drive entities and drive signatures are AES256-GCM only (`driveDecrypt`). No client has written
      either with CTR. `getPrivateDriveKey` (Node and web) refuses a drive entity tagged otherwise with
      `EntityDecryptionError` before trying the password, so neither password is let in or called wrong.
    - File and folder metadata may be AES256-GCM, or AES256-CTR with a 12-byte IV, which ArDrive web 2.15
      to 2.19 wrote in 2023. A key opens CTR metadata only if it decrypts to a JSON object, and every key
      on the drive's ring is tried.
    - CTR metadata that no key opens throws the new `EntityUnreadableError`, a subclass of
      `EntityDecryptionError` that listings skip and report, the web build's included. It is never
      `DriveKeyNotHeldError`, whatever its `Drive-Key-Id` says, so a relabelled entity can't make a
      drive look changed.
    - An AES256-CTR `Cipher-IV` must be 12 bytes. A 16-byte one, which no client writes, is refused.
    - GCM metadata whose key authenticates it but that is not a JSON object throws `MetadataNotJsonError`, a
      `SyntaxError` that listings skip as before. No other key is tried, and it is never `DriveKeyNotHeldError`.

### Added

- `parseEntityJson`, `MetadataNotJsonError` and `assertDriveCipher`, and the `EntityDecryptionError` and
  `EntityUnreadableError` exports from the Node entry point.
- `clearDriveKeyRingCache`, `DriveKeyVersionsUnsupportedError` and `RingDriveKey`, exported from both
  entry points.
- `buildQuery({ withDataSize })` asks for each transaction's declared data size.
- `TxDataTooLargeError`, exported from both entry points, thrown by `GatewayAPI.getTxDataBounded` for a
  body over its bound.
- `assertWritingKey` on the DAOs.
- `removeDownloadsInProgress()` removes, synchronously, the temporary files of downloads still being
  written. A process killed mid-download leaves its `.ardrive-<random>.download` file. The library
  installs no signal handler, so an application that handles SIGINT or SIGTERM can call this before it
  exits.

### Fixed

- **A `drive-key` record no password opens no longer locks a drive's reads.** This follows ArweaveFS.md,
  "Rules for a reader".
    - When the password opens some records, it now reads the drive. Writes are refused while any record
      is unopened. `getPrivateDriveKey` used to throw `DrivePasswordChangedError`. The unopened records are
      listed in `RingDriveKey.unopenedTxIds` and `DriveKeyOutdatedError.unopenedTxIds`.
    - When it opens none, but does make the original key, it is still `DrivePasswordChangedError`. That
      error now carries the original key, which reads the drive's history from before the change, and the
      unopened record ids. The key is a `RingDriveKey` that is not whole, so a write refuses it before it
      asks a gateway, which may not list the records yet. The key is not a property of the error, so it
      never appears when the error is printed, logged or serialized, `util.inspect` with `showHidden`
      included.
    - `ignoreDriveKeyRecords(txIds)` on `ArDrive`, `ArDriveWeb` and the DAOs leaves the named records out, as
      if the drive didn't have them. It lasts for that instance only and is never stored. Only the user may
      name records to ignore: ignoring a real password change writes past it.
- `drive-key` records are read by ArDrive web's rules. These transactions are junk and are left out:
    - one with no owner, or another owner, or for another drive;
    - one without `Cipher: AES256-GCM`, or with an IV that is not 12 bytes;
    - one with the `original` or nil key id, or a key id that is not a v4 uuid;
    - one over 1 MiB both as posted and as served. Only a body that proves too big counts: a 404 or a
      timeout is a failed read, reported as one.
  Record bodies are read with a 1 MiB bound. In a browser, `getTxDataBounded` now reads with `fetch` as a
  stream and stops at the bound, since axios's browser transport buffers a whole body before checking it.
  A record the user ignores is left out before its body is read, on every path including the check before
  a CTR download, so one whose body can't be read can still be ignored.
- The DAOs' `createPrivateFolder`, and `ArFSDAO`'s `movePrivateFolder` and `movePrivateFile`, refuse
  metadata encrypted with a key other than the drive's newest (`DriveKeyOutdatedError`), as the other DAO
  writes already did. Before, only `ArDrive` checked. `movePrivateFile`'s metadata carries no drive key, so
  its file key and key ID are checked against those the newest key makes, reached from the key the file was
  read with.
- The web build's `getPrivateDriveKey` called both passwords of a drive whose password was changed wrong.
  It now throws `DriveKeyVersionsUnsupportedError` for a drive with `drive-key` records.
- **A failed download no longer leaves unverified plaintext at its target.** A file is written to a
  temporary file in its target's folder and moved into place only once the download finishes. For a private
  file that means once its GCM tag verifies. Before, a file that failed the check stayed on disk, almost
  whole. A failed download leaves a file already at the target as it was, and removes its temporary file. If
  the system refuses that removal, the file stays tracked, and a later `removeDownloadsInProgress()` call
  removes it once it can. A symbolic link at the target is kept, and the file it points to is replaced. The
  system resolves the target's folders, as it would for a direct write, and the temporary file sits beside
  the real target. On Windows the final rename is retried briefly while another program holds the file open.
  A target another program keeps open fails the download; it used to be written over. A replaced file keeps
  its permissions, as they are when the download finishes, except setuid and setgid, which a direct write
  also clears. Its replacement is readable by its owner alone while it is written. The replacement is a new
  file, so it does not keep the old file's owner, ACLs or extended attributes: it gets the ones any new file
  in that folder gets. A file that could not be written in place is not replaced either.
- `ArFSPublicFileToDownload.write()` now resolves when the file is written, and rejects when the download
  fails. It used to resolve before writing finished, and a failure went unhandled. Public folder downloads
  are now held to their concurrency limit, as private ones already were.

## [5.3.0] - 2026-12-10

### Added

- **Drive key versions.** ArDrive web lets an owner change a private drive's password. Entities
  written after a change are under a new drive key, named by a `Drive-Key-Id` tag, and the drive's
  keys are listed in `drive-key` records that the newest password opens. Core now reads and writes
  those drives:
    - Drive, folder and file metadata, downloads and Drive State each open with the key the entity
      names. A file whose data is under an earlier key carries `dataKey`, which is honoured. A drive
      whose password never changed costs nothing extra.
    - `getPrivateDriveKey` with the new password returns a key that holds every version.
    - Every private write to an existing drive converts the key given to the drive's newest, tags the
      write with `Drive-Key-Id`, and keeps `dataKey` on renames, moves and hides. A drive with no
      `drive-key` records writes exactly as before.
- New errors, exported from both entry points:
    - `DrivePasswordChangedError`: an old password on a changed drive.
    - `DriveKeyOutdatedError`: a write with a key that is not the drive's newest. Nothing is posted.
    - `DriveKeyRecordsUnreadError`: the gateway has not indexed the drive's key records yet. Nothing
      is posted; try again later.
    - `DriveKeyNotHeldError`: an entity is under a key the caller doesn't hold.
    - `DataKeyMismatchError`: AES256-CTR data named under one key while the file key given came from
      another. CTR has no authentication, so the download is refused before a byte is read.

### Fixed

- `movePrivateFile` looks up the drive owner by the file's id, not as a folder's.
- Web build: `getOwnerAddress` accepts a public key given as a string.
- Web build: the package ships the type declarations the `ardrive-core-js/web` entry imports from
  outside `dist/web`, so TypeScript consumers of the web entry resolve its types.

## [5.2.0] - 2026-12-05

### Added

- **ArFS 0.16 `argon2id-v1` private drive keys.** The password is stretched with Argon2id
  (`m = 65536 KiB`, `t = 3`, `p = 1`, salted by the owner's address) before it is mixed with the
  v2 drive signature; the drive entity carries `Drive-Key-Derivation: argon2id-v1`. Argon2id comes
  from `@noble/hashes` (no new dependency, works on every supported Node version and in the web
  build). One hash runs per password and owner per process, kept in memory only.
- **Reading:** `PrivateKeyData` tries the original HKDF key first, then `argon2id-v1`, for Signature-Type 2
  drives before it concludes a password is wrong. The tag is only a hint, so a drive that lost it on a
  rename still opens. An old drive opened with its right password never runs Argon2id.
- `ArDrive.getPrivateDriveKey({ driveId, password })` (and `ArDriveWeb.getPrivateDriveKey`) fetch the
  drive's metadata and return the key that opens it, whichever way it was made.
  Use it instead of deriving a key up front with `deriveDriveKey`, which knows one derivation per call.
- `deriveDriveKey` takes `driveKeyDerivation: 'argon2id-v1'`; drive entities expose `driveKeyDerivation`.
- Renaming a drive keeps its `Drive-Key-Derivation` tag.

### Changed

- `PrivateDriveKeyData.from` takes `{ driveKeyDerivation: 'argon2id-v1' }` to make the new key (web
  and Node). The default stays `hkdf` until ArDrive web 3.0, which reads `argon2id-v1`, is in
  production. With `argon2id-v1`, if Argon2id cannot run, creation fails; it never falls back.
  Entities are still tagged `ArFS: 0.15`.

### Fixed

- **Web build: private drive keys from a keyfile or ArconnectSigner are repeatable.** The web build
  signed the drive item with a random RSA-PSS salt for any signer that isn't an `ArDriveSigner`, so an
  `ArweaveSigner` or `ArconnectSigner` made a new key on every call and a private drive created that
  way could not be opened again. Keyfiles now sign with salt length 0, as Node does; an
  `ArconnectSigner` signs through the wallet inside it; any other signer is refused with an error.
- Web build: a browser wallet is asked to sign once when both drive keys are tried, and the signature
  and the Argon2id salt come from the same account.
- A wrong password for a Signature-Type 1 drive with a stored signature returns no key instead of
  throwing.
- `clearStretchedPasswordCache` is exported from the web entry too, for sign-out.

## [5.1.1] - 2026-10-29

### Fixed

- **The latest edit wins when two edits land in the same block.** A gateway lists the
  revisions inside one block by their position in the block, not by when they were written,
  and two Turbo bundles mined in the same block land in either order. Listings and lookups
  took the first one, so a file hidden, renamed or re-uploaded seconds or minutes after an
  earlier edit could show the earlier edit. Among revisions in the same block, the later
  `Unix-Time` now wins, as in ArDrive's web app and in incremental sync. A lookup by ID
  (`getPublicFile` and the like) fetches up to 100 revisions in its one request to compare
  them. Revisions in different blocks, and revisions not yet mined, keep the gateway's order.
  ([ardrive-cli#338](https://github.com/ardriveapp/ardrive-cli/issues/338))
- **Entities report their block height.** Entities built from a gateway listing or lookup
  carried `blockHeight: 0`; they now carry the height the gateway reported.

## [5.1.0] - 2026-10-27

### Added

- **File data is dated.** File data transactions and data items carry a `Unix-Time` tag
  (seconds), as file metadata always has and as ArDrive's web app already does. Indexes of
  uploads can date file data without reading its metadata. Each file data item is 21 bytes
  larger; the upload planner's size estimate includes the tag, so planned sizes, bundle
  packing and Turbo's free-upload limit match the signed item exactly.

## [5.0.0] - 2026-10-23

### Changed

- **Requires Node.js 22.12 or later** (`engines`), and is developed and published on Node 24
  LTS. Node 18 and 20 are end of life and receive no security fixes. 22.12 is the first
  22.x that loads ES-module-only dependencies from CommonJS, which current versions of
  `uuid` (through `@ardrive/turbo-sdk`) need: a fresh install on Node 18 fails with
  `ERR_REQUIRE_ESM`. CI tests 22 and 24.
- **Installs on npm 11 again.** Seed phrase wallet derivation no longer comes from a fork
  of `human-crypto-keys` installed from git, which npm 11.19 (bundled with Node 24)
  refuses in a project install (`EALLOWSCRIPTS`). The derivation is now part of core-js,
  with its dependencies pinned (`bip39`, `node-forge`, `hmac-drbg`, `hash.js`). It makes
  byte-identical wallets: tests pin the full private key of 11 known seed phrases made by
  4.5.0, CI checks one and every publish checks all of them.

### Fixed

- **A snapshot entry with empty metadata no longer breaks listings and manifests.** Some
  snapshots carry `""` as a file's metadata. It was cached as the metadata and parsed,
  so the file was dropped from listings with `Unexpected end of JSON input`, and
  `create-manifest` failed. Empty metadata is now treated as missing and fetched from the
  gateway as usual ([ardrive-cli#384](https://github.com/ardriveapp/ardrive-cli/issues/384)).

## [4.5.0] - 2026-10-20

### Fixed

- **Drive State: `Block-End` is honoured only up to the current block height**, as the
  format requires. An artifact claiming a later block would have started every read
  after it above blocks that do not exist yet, hiding later changes from listings and
  from the sync state a first sync returns.
- **Drive State: an artifact whose `Block-Start` is not 0 is refused.** Every drive
  state is a full copy from block 0; one starting later said nothing about the blocks
  before it and was read as if it covered them.
- **Drive State: an artifact whose rows pass the reader but make no valid entity** (a
  negative size, unparseable custom metadata) is refused and the next candidate tried.
  It was cached, logged as `used`, and the listing fell back without trying the others.
- **Drive State: the schema check refuses any object besides the nine tables.** Its
  `NOT LIKE 'sqlite_%'` treated `_` as a wildcard, so a view, index, trigger or tenth
  table named `sqlite` plus any character was let through.
- **Producing Drive State refuses to publish fewer entities than the newest drive state
  already published for the drive that a reader accepts** (`incomplete-index`). ArFS never deletes an entity, so
  fewer means the gateway has not indexed the whole drive, as with a gateway that
  unbundles only some bundles; publishing would have hidden the rest from every reader.
- **Producing Drive State reads the result back as every reader will before it is
  uploaded**, and refuses (`unreadable`, or `incomplete-index` when the drive's root
  folder is missing) anything a reader would refuse, rather than charge for it.
- A refusal for unparseable custom metadata no longer quotes the parse error, which
  on recent Node includes part of the (for a private drive, decrypted) input.

### Changed

- **Drive State is faster to read and build.** Measured with
  `tests/measurement/drive_state_scale.ts` on 41,767 files: opening a public drive state
  went from 5.1 s to 2.5 s and a private one from 8.4 s to 3.9 s; building and sealing
  from 9.6 s to 4.8 s (public) and 10.5 s to 6.3 s (private). Rows are read as arrays
  with their column names fetched once, Node inflates with its own zlib (still bounded
  at 100 MiB; the browser build keeps fflate), and the builder prepares each insert
  once per table.

### Added

- `DriveStateReadParams.convert`, `DriveStateSourceParams.currentHeight`,
  `BuildDriveStateParams.published`,
  `ArtifactDatabase.prepare` (optional) and `gunzipBoundedPortable`.

### Notes on 4.4.0

- Entities read from a drive state carry empty `appName`, `appVersion`, `arFS` and
  `cipherIV`, and dates to the second: the format does not carry them, as in
  ardrive-web. Their `txId` is the newest revision the format keeps.
- `downloadPublicFolder` and `downloadPublicDrive` read through drive state and JSON
  snapshots. With `ARDRIVE_DISABLE_DRIVE_STATE=1` they still use JSON snapshots, which
  they did not before 4.4.0; `ARDRIVE_DISABLE_SNAPSHOTS=1` turns those off too.

## [4.4.0] - 2026-10-20

### Added

- **Drive State.** Listing and downloading a drive read its newest ArFS Drive State
  entity first: the drive's whole state up to a block height as one SQLite database,
  published by its owner. Snapshots and GraphQL supply every block after it, and anything
  that prevents its use falls back to them. A first `syncPublicDrive` or
  `syncPrivateDrive` starts from one too. On by default; `useDriveState: false` or
  `ARDRIVE_DISABLE_DRIVE_STATE=1` turns it off. Conformant with ardrive-web: core-js
  reaches ardrive-web's outcome on each of its 43 golden fixtures, and ardrive-web reads
  what core-js produces row for row.
- **Producing Drive State.** `ArFSDAO.buildPublicDriveState` and `buildPrivateDriveState`
  build a drive's Drive State from chain data, deriving revisions by ardrive-web's rules;
  `prepareDriveStateTransaction` and `prepareDriveStateDataItem` prepare it for L1 or Turbo.
- `DriveStateSource`, `readDriveState` and the format's constants for reading Drive State
  directly, in Node and, after `enableDriveState`, in the browser build.
- `GatewayAPI.getTxDataBounded`, a fetch that refuses a body past a size.
- Dependencies: `sql.js` 1.14.2 and `fflate` 0.8.3.

### Fixed

- A listing from snapshots kept an older revision of a file that had moved out of the listed
  folder: each file's latest revision is now chosen before filtering by folder.
- `listPublicFolder` and `listPrivateFolder` on `ArDriveAnonymous` and `ArDrive` now pass
  `useSnapshots` through to the DAO, which they had ignored.
- `downloadPublicFolder` and `downloadPublicDrive` now use snapshots and Drive State instead
  of always replaying the drive's history.

## [4.3.0] - 2026-08-04

### Added

- **Public-file pinning — `ARDrive.pinPublicFile()`.** Creates a new **public** ArFS
  File entity that "pins" an existing Arweave data transaction by its `dataTxId`,
  **without re-uploading the data** — parity with ArDrive Web. The pin reuses the
  target transaction's data, sets `pinnedDataOwner`, and is recognized on read via the
  JSON `pinnedDataOwner` field. The destination drive is always resolved from the parent
  folder; a supplied `driveId` that does not own that folder is rejected, so a public pin
  can never be written into a private drive. A `Pinned-Data-Tx` tag that disagrees with the
  metadata `dataTxId` is treated as malformed and dropped, and gateway string `data.size`
  values are coerced in `getInfoOfTxToBePinned`. (#281)

### Fixed

- **Decrypt AES-256-CTR private files (large / streamed files).** ArDrive Web encrypts
  *large* private files with **AES-256-CTR** (a streamable, unauthenticated cipher) while
  small files use AES-256-GCM, recording the choice in the on-chain **`Cipher`** tag.
  core-js was GCM-only and **silently dropped** CTR files from drive listings. It now reads
  the `Cipher` tag and decrypts CTR correctly (12-byte `Cipher-IV` → CTR counter) in **both**
  the buffer and streaming download paths. The CTR counter construction was verified
  byte-for-byte against ArDrive Web's `stream_aes.dart`. (#282)
- **Undecryptable entities no longer vanish silently.** `fileDecrypt`/`driveDecrypt` now
  throw a typed `EntityDecryptionError` (carrying the cipher + entity) instead of returning
  a `Buffer('Error')` / `'ERROR'` sentinel that private-drive enumeration then skipped.
  Enumeration surfaces the error **per entity** and the rest of the listing survives. (#282)
- **Reject malformed input on the CTR path.** A `Cipher-IV` that is not 12 or 16 bytes throws,
  and an **unknown `Cipher` value** throws `EntityDecryptionError` instead of silently falling
  back to GCM. Legacy files with no `Cipher` tag still decrypt as GCM. (#282)

## [4.2.0] - 2026-07-15

### Added

- **Bounded-concurrency parallel folder downloads.** `downloadPublicFolder` and
  `downloadPrivateFolder` now download a folder's files with a bounded worker pool
  (`mapWithConcurrency`, `DEFAULT_DOWNLOAD_CONCURRENCY = 5`) instead of one-at-a-time,
  so at most 5 downloads are ever in flight at once — faster folder downloads without
  unbounded parallelism. A failing download still rejects the operation. (Carries forward
  the idea from #262, implemented with a true concurrency cap.)

### Fixed

- **Gateway request no longer hangs indefinitely on a rate-limiting or slow gateway.**
  `GatewayAPI` now applies a bounded request timeout (`DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS`)
  and bounds the HTTP 429 rate-limit wait loop (`DEFAULT_MAX_RATE_LIMIT_RETRIES`, default 5)
  so a gateway that returns 429 on every request fails fast with a clear, actionable error
  instead of pausing 60s and retrying forever. A rejected/timed-out request also resets the
  stale response status so it isn't misclassified as another 429. GraphQL responses that trip
  the gateway's row-scan limit (`TOO_MANY_ROWS`) fail fast with an actionable message even when
  a partial `data` field is present. Transient-throttle tolerance is preserved (a 429 that
  clears within the budget still succeeds).

### Changed

- **Bounded per-batch entity-fetch concurrency (CORE-9)**: turning a page of GraphQL
  edges into built entities does a per-entity metadata GET, and every fan-out site did
  so for the whole page at once (`Promise.all`/`Promise.allSettled(edges.map(...))`).
  After CORE-7 raised the page size 100 → 1000 that meant up to ~1000 concurrent
  metadata fetches per host per batch — a ~10x jump in peak parallelism that spikes
  memory and open connections and risks gateway rate-limits. Concurrency is now
  DECOUPLED from page size: a new bounded-concurrency helper (`src/utils/concurrency.ts`,
  `mapWithConcurrency` / `mapSettledWithConcurrency`) processes each batch in
  concurrency-limited waves capped at `MAX_CONCURRENT_ENTITY_FETCHES = 30`
  (`src/utils/constants.ts`). So a 1000-entity page still costs ~10x fewer GraphQL
  round-trips (CORE-7) while at most 30 entity fetches are ever in flight at once
  (~3x below the pre-CORE-7 worst case of 100). Applied at every per-entity-fetch
  fan-out: both incremental-sync DAOs' `processFolder/FileBatch`, the full-listing
  walks (`getAllDrivesForAddress`, `getPublic/PrivateFilesWithParentFolderIds`,
  `getAllFoldersOfPublic/PrivateDrive`, `getEntitiesInFolder`), the snapshot-tail
  builders (`buildPublic/PrivateFolders/FilesFromNodes` — snapshot nodes build from
  the seeded metadata cache with no fetch, only the live tail fetches), and the web
  authenticated DAO's private folder/file listings. The change is internal and
  additive: the helpers preserve input order, run each item exactly once, and keep the
  exact `Promise.all` (reject-on-any) vs `Promise.allSettled` + `failedEntities`
  semantics of the site they replace, so the entity SET returned is identical — only
  parallelism is bounded. Pagination, the CORE-7 `hasNextPage` safety and the #43
  per-type early-stop are unchanged. The inline CORE-8 "keep the file/folder incremental
  queries separate" note was also softened to clarify that only a NAIVE shared-counter
  merge would drop entities (a per-type-counter merge could be safe); the queries stay
  split because merging is a ~zero-latency win now that the two walks already run in
  parallel via `Promise.all`.
  - _Follow-up (CORE-10, not in this change):_ a failed per-entity metadata fetch in the
    incremental DAOs is still counted (`failedEntities`) and logged but not retried — a
    transient fetch failure can silently drop that entity from the batch. That is a
    pre-existing data-integrity concern, tracked separately as CORE-10; this change only
    bounds concurrency and does not add retry logic.

- **GraphQL page size 100 → 1000, now tunable (CORE-7)**: every paged
  `transactions(first: …)` GraphQL walk now requests the gateway maximum of 1000
  entities per page instead of 100. `GQL_PAGE_SIZE = 1000` (the documented ar.io
  default/max) stays in `src/utils/constants.ts`, but the per-page default is now a
  **process-global, tunable value** read through a new `getGqlPageSize()` /
  `setGqlPageSize(pageSize)` accessor pair (both exported from the package). This lets a
  consumer (e.g. the ArDrive desktop app) lower the default for a GraphQL gateway that
  caps `first:` **below** the 1000 ar.io max — Goldsky, for instance — with a single
  `setGqlPageSize(100)` call; `setGqlPageSize` validates its argument is an integer in
  `[1, 1000]` and throws `RangeError` otherwise. The default is read at CALL time by the
  query builders, so a `setGqlPageSize()` made after import takes effect on subsequent
  queries. It drives `buildQuery`'s default `first:` (used by all listing/drive/folder
  walks), the `batchSize` default in both incremental-sync DAOs
  (`arfsdao_incremental_sync`, `arfsdao_anonymous_incremental_sync`), and the
  snapshot-listing query (`buildSnapshotQuery`). Fetching a drive of N entities now
  costs `ceil(N/pageSize)` page requests (`ceil(N/1000)` at the default) rather than
  `ceil(N/100)` — roughly a 10x reduction in GraphQL round-trips at the default — with
  no change to the set of entities returned. Pagination remains strictly cursor +
  `pageInfo.hasNextPage` driven, so it stays correct even against a gateway that silently
  returns fewer than `first` entities for a page (or one capped below 1000): it keeps
  following the cursor until `hasNextPage` is false and never drops an entity. Explicit
  per-call overrides (`first`, `batchSize`) still win over the configured default (public
  API unchanged; a smaller value only changes round-trip count). The separate file/folder
  incremental queries were intentionally left un-consolidated to preserve their per-type
  early-stop correctness (see CORE-8 note in the DAOs).

## [4.1.0] - 2026-07-05

Additive minor over 4.0.1 (hide/unhide). Converges four independently-verified
listing-path improvements into one release; all re-verified together on the
combined build.

### Added

- **Snapshot-accelerated drive listing (CORE-3)**: `listPublicFolder` /
  `listPrivateFolder` consume on-chain ArFS snapshot transactions to reconstruct
  a drive's history, fetching only the live "tail" of blocks not covered by a
  snapshot instead of replaying the entire transaction history. Falls back
  transparently to full-history replay when a drive has no snapshots or any
  snapshot read fails. New `src/snapshots/` module (height-range algebra,
  snapshot query/model/parser, drive-history composite). Turns drives that
  previously timed out (e.g. 753-entity drive, 146 s+ / never completes) into
  ~2 s listings with far fewer GraphQL requests, and restores real on-chain
  entities that a mutable gateway index had dropped (a data-integrity fix, not
  just performance — see D-027 superset-with-verified-drops).
- **Incremental drive listing + reorg look-back (CORE-2)**: opt-in incremental
  sync DAOs (`arfsdao_incremental_sync`, `arfsdao_anonymous_incremental_sync`)
  and persistent sync-state adapters (`sync_state`, `sync_state_store*`) that
  resume a drive listing from the last synced block, re-scanning a 240-block
  look-back window to absorb chain reorgs and rebuilding the latest revision of
  each entity rather than reusing a stale cached one. An unchanged re-sync issues
  a small fraction of the metadata reads of a full listing.

### Fixed

- **Tolerate invalid entity unixTime (CORE-5)**: a single entity carrying a
  malformed `Unix-Time` tag (negative / non-integer / non-numeric) no longer
  aborts the entire drive listing with "Unix time must be a positive integer!".
  The value is clamped to the Unix epoch (skip-not-abort) so the drive still
  lists; the `UnixTime` invariant stays strict everywhere else.
- **Private-listing robustness (CORE-6)**: file builders throw a descriptive
  `InvalidFileStateException` (naming the missing required properties) instead of
  a plain `Error('Invalid file state')`, and the private file-listing path now
  skips `SyntaxError` (undecryptable/unparseable metadata) — mirroring the public
  path — so one incomplete or undecryptable private entity no longer aborts the
  whole private-drive reconstruction.
## [4.0.1] - 2026-07-05

Additive, backward-compatible release off `master` (all changes land after the
`v4.0.0` tag). No breaking changes; peer ranges (node/arweave/turbo) unchanged.

### Added

- **File & folder hide / unhide support** (#270, [CORE-4]): new `ArDrive` methods
  `hidePublicFile` / `unhidePublicFile`, `hidePublicFolder` / `unhidePublicFolder`,
  `hidePrivateFile` / `unhidePrivateFile`, `hidePrivateFolder` / `unhidePrivateFolder`,
  and `hidePublicDrive`. Entities are hidden via an ArFS metadata revision (`Hidden`
  state) rather than deletion, so the operation is reversible and preserves history.
  Adds the corresponding `Hide*Params` types to the public API.
- **`prepare` build hook** (#270): building `lib/` now runs automatically on install,
  so consumers can depend on a git commit ref (e.g. GitHub install) and still receive
  compiled output without a manual build step.

### Fixed

- **Clear error on empty drive GQL result** (#271): drive-metadata GraphQL queries that
  return zero edges now throw a descriptive error (via the extracted
  `assertDriveEdgesFound` helper) instead of failing later with an opaque
  undefined-access error. Improves diagnosability of transient gateway/404 responses.

## [3.1.0] - 2025-10-21

### Added

- **Browser bundle support**: New `ardrive-core-js/web` export provides browser-compatible API via esbuild bundling with Node.js polyfills
- Web-specific implementations: `ArDriveWeb`, `ArFSDAOAuthenticatedWeb`, crypto operations (`aesGcmEncrypt`, `aesGcmDecrypt`, `deriveDriveKeyV2`), and `JWKWalletWeb`
- File wrapper utilities for browser: `wrapFile()` and `wrapFiles()` for `File`/`FileList` objects
- Factory functions: `arDriveFactory()` and `arDriveAnonymousFactory()` for web environment initialization
- Playwright test suite for cross-platform validation (22 tests covering crypto, file operations, anonymous/authenticated workflows)
- Support for Wander and custom signers via `ArDriveSigner` interface
- Public and private drive operations: create drives/folders, upload/list files, rename/move entities, upload manifests
- **Turbo-only uploads**: All authenticated uploads use Turbo SDK; traditional Arweave transaction uploads not supported in browser build
- TypeScript declaration generation via `tsconfig.web.json` for accurate browser API types

### Changed

- Refactored core classes to be browser-compatible: `ArDriveAnonymous`, `ArFSDAOAnonymous`, `GatewayAPI` now work in both Node.js and browser
- Extracted browser-compatible utilities to `common_browser.ts` module
- Updated `package.json` exports to include `./web` entry point with proper type definitions
- Build system: Added `build:web`, `build:all`, and `test:playwright` scripts
- Fixed content type fallback in `wrapFile()` to match core builder behavior (uses `||` instead of `??`)

### Limitations

- **No download operations**: File/folder download methods not implemented in browser build
- **Turbo-only**: Browser uploads require Turbo; no support for direct Arweave transaction submission
- **Wallet signing**: `JWKWalletWeb.sign()` not implemented; use `ArweaveSigner` or `ArconnectSigner` instead
- **Incomplete core parity**: Some Node.js-only features (e.g., `CommunityOracle`, certain pricing estimators) excluded from web bundle

## [3.0.5] - 2025-10-16

### Fixed

- Fixed contentType handling to use logical OR operator instead of nullish coalescing to properly fallback to MIME type detection from file extension

## [3.0.4] - 2025-10-13

### Fixed

- Fixed Unix-Time tag to use seconds instead of milliseconds since epoch

## [3.0.3] - 2025-08-01

### Fixed

- Fixed manifest timestamps to use milliseconds instead of seconds
- Fixed bug where lastModifiedDate was divided by 1000, causing dates to display as Jan 21, 1970

## [3.0.2] - 2025-06-24

### Changed

- Updated dependencies including turbo-sdk and axios
- Migrated to @ardrive/promise-cache instead of third party cache
- Refactored factory functions for backwards compatibility
- Changed Uint8ArrayToStr to BufferToString with Buffer input requirement

### Fixed

- Fixed dependency compatibility issues with axios Buffer handling

## [3.0.1] - 2025-06-20

### Changed

- Updated appVersion to be optional in ArFS entities

## [3.0.0] - 2025-06-16

### Added

- Implemented support for ArFS v0.15 (Drive Privacy Updates)
