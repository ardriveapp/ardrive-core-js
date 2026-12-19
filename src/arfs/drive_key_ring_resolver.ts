import { buildQuery } from '../utils/query';
import { parse as uuidParse, validate as uuidValidate, version as uuidVersion } from 'uuid';
import { JWKWallet } from '../jwk_wallet';
import {
	CIPHER_AES_256_CTR,
	CIPHER_AES_256_GCM,
	MetadataNotJsonError,
	deriveFileKey,
	generateWalletSignatureV2
} from '../utils/crypto';
import { EntityUnreadableError } from '../types/exceptions';
import { DRIVE_KEY_ARGON2ID_V1, stretchDrivePassword } from '../utils/drive_key_argon2id';
import { DriveStateProtection, decodeCipherIV } from '../drive_state/drive_state_envelope';
import { GatewayAPI, TxDataTooLargeError } from '../utils/gateway_api';
import { DriveKey, FileKey, GQLNodeInterface, TxID } from '../types';
import { RevisionOrderFields, isSameBlockLaterRevision } from '../utils/revision_order';
import { VersionedDriveKey, getDriveKeyDerivation, getDriveSignatureType } from '../types/entity_key';
import { DriveSignatureType } from '../types';
import {
	DRIVE_KEY_ENTITY_TYPE,
	DRIVE_KEY_ID_TAG,
	DriveKeyRecordError,
	DriveKeyRing,
	ORIGINAL_DRIVE_KEY_ID,
	DriveKeyVersion,
	OpenedDriveKeyRecord,
	driveKeyVersionFromStretched,
	openDriveKeyRecord
} from './drive_key_versions';

/**
 * Finds the ring of keys a drive key belongs to (ArweaveFS.md, "Drive key versions"), so that a drive
 * whose password was changed reads with whichever key each entity was written with, and writes with
 * the newest.
 *
 * Callers keep passing one `DriveKey`. The newest key opens the drive's `drive-key` records and so
 * yields every earlier key. An earlier key opens what was written with it and nothing newer: the drive
 * is then read-only, and anything written with a newer key fails with {@link DriveKeyNotHeldError}.
 */

/** A drive key that knows the drive's other keys: its bytes are the ring's current key. */
export class RingDriveKey extends VersionedDriveKey {
	constructor(
		readonly ring: DriveKeyRing,
		/** False when a record's key is missing from the ring: the drive may not be written to. */
		readonly whole: boolean,
		driveSignatureType: DriveSignatureType = DriveSignatureType.v2,
		driveKeyDerivation?: string,
		/**
		 * The transactions of the drive's `drive-key` records whose key is not on the ring: another password's,
		 * or junk. While there are any the drive is read-only, until the user opens them or names them to ignore.
		 */
		readonly unopenedTxIds: readonly string[] = [],
		/**
		 * The drive's `drive-key` records left out as orphans when this key was read (ArweaveFS.md, "Orphaned
		 * records"). A write checks them again: each must be listed still and found to be an orphan.
		 */
		readonly orphanedTxIds: readonly string[] = []
	) {
		super(Buffer.from(ring.current.bytes), driveSignatureType, driveKeyDerivation);
	}

	/** Keeps the ring: a drive entity written with this key still names the key it is encrypted with. */
	override withDriveKeyDerivation(derivation: string): RingDriveKey {
		return new RingDriveKey(
			this.ring,
			this.whole,
			this.driveSignatureType,
			derivation,
			this.unopenedTxIds,
			this.orphanedTxIds
		);
	}
}

/** An entity was written with a drive key the caller doesn't hold: the drive's password was changed. */
export class DriveKeyNotHeldError extends Error {
	constructor(
		readonly driveId: string,
		readonly keyId?: string
	) {
		super(
			`Drive ${driveId} was written with ${
				keyId ? `drive key ${keyId}` : 'a newer drive key'
			}, which the key given does not open. Its password was changed: use the newest password or drive key.`
		);
		this.name = 'DriveKeyNotHeldError';
	}
}

/**
 * A drive whose password was changed can only be written with its newest key, and only while every one of
 * its `drive-key` records is on the ring.
 */
export class DriveKeyOutdatedError extends Error {
	constructor(
		readonly driveId: string,
		/**
		 * The `drive-key` records whose key is not on the ring. If they are not the user's own password
		 * changes, the user can name them to ignore (`ignoreDriveKeyRecords`).
		 */
		readonly unopenedTxIds: readonly string[] = []
	) {
		super(
			`Drive ${driveId} had its password changed, and the key given is not its newest. ` +
				'It can be read, but not written to: use the newest password or drive key.' +
				(unopenedTxIds.length > 0
					? ` Its drive-key records that this key doesn't open: ${unopenedTxIds.join(', ')}.`
					: '')
		);
		this.name = 'DriveKeyOutdatedError';
	}
}

export interface DriveKeyRecordTx {
	readonly txId: string;
	readonly keyId: string;
	readonly iv: Uint8Array;
	readonly data: Uint8Array;
	/** Its `Drive-Key-Id` tag as posted, before the key id was lowercased. */
	readonly keyIdTag?: string;
	/** When its block was mined, in ms since the epoch; undefined while pending. */
	readonly minedAtMs?: number;
}

export interface ResolvedDriveKeyRing {
	readonly ring: DriveKeyRing;
	/** Every record's key is on the ring, and the key given opened at least one, or there are none. */
	readonly whole: boolean;
	/** The drive has records and the key given opened none: it is an earlier key. */
	readonly outdated: boolean;
	/** The records whose key is not on the ring. */
	readonly unopenedTxIds: readonly string[];
	/** The records listed and left out as orphans (ArweaveFS.md, "Orphaned records"). */
	readonly orphanedTxIds?: readonly string[];
	/** Every record the listing it was made from held, but those the user named to ignore. */
	readonly listedTxIds?: readonly string[];
}

/**
 * The `drive-key` records the user named to ignore, by transaction id: ArweaveFS.md, "Two changes at once",
 * "only the user may tell it to ignore them". An ignored record is left out as if the drive didn't have it.
 * Given per call, never kept by core.
 */
export type IgnoredDriveKeyRecords = ReadonlySet<string>;

const NO_IGNORED: IgnoredDriveKeyRecords = new Set();

const resolved = new Map<
	string,
	{
		ring: Promise<ResolvedDriveKeyRing>;
		at: number;
		/** How long a read may reuse it: a ring whose records it doesn't open all is checked again. */
		reuseMs?: number;
	}
>();

/**
 * How long a write trusts the drive's records as last read. Reads trust them for the whole process; a
 * write past this reads them again, so a password changed elsewhere since is seen before it goes out.
 */
export const WRITE_RECORDS_MAX_AGE_MS = 60_000;

/** Forgets every ring resolved so far: a password changed since is then seen. */
export function clearDriveKeyRingCache(): void {
	resolved.clear();
	driveEntityKeyChecked.clear();
	orphansSeen.clear();
}

/**
 * Every record found to be an orphan, by gateway:owner:drive, for as long as the process runs. Unlike a
 * resolved ring it never expires and nothing replaces it: a write holds each one to being listed still.
 */
const orphansSeen = new Map<string, Set<string>>();
function orphansSeenId(params: { gatewayApi: GatewayAPI; owner: string; driveId: string }): string {
	// A drive id in any case is the same drive
	return `${gatewayIdOf(params.gatewayApi)}:${params.owner}:${params.driveId.toLowerCase()}`;
}

/**
 * Keeps records found to be orphans for every later write through this gateway: see
 * {@link withoutOrphanedRecords}'s `remember`.
 */
export function rememberOrphanedRecords(
	params: { gatewayApi: GatewayAPI; owner: string; driveId: string },
	txIds: readonly string[]
): void {
	if (txIds.length === 0) return;
	const seen = orphansSeen.get(orphansSeenId(params)) ?? new Set<string>();
	txIds.forEach((id) => seen.add(id));
	orphansSeen.set(orphansSeenId(params), seen);
}

/** Which gateway answered: what one gateway showed is never taken for what another would. */
const gatewayIds = new WeakMap<object, number>();
let lastGatewayId = 0;
function gatewayIdOf(gatewayApi: object): number {
	let id = gatewayIds.get(gatewayApi);
	if (id === undefined) {
		id = ++lastGatewayId;
		gatewayIds.set(gatewayApi, id);
	}
	return id;
}

function resolvedId(params: {
	gatewayApi: GatewayAPI;
	driveId: string;
	owner: string;
	driveKey: DriveKey;
	ignoredRecords?: IgnoredDriveKeyRecords;
}): string {
	const ignored = [...(params.ignoredRecords ?? NO_IGNORED)].sort().join(',');
	const gateway = gatewayIdOf(params.gatewayApi);
	return `${gateway}:${params.owner}:${params.driveId}:${params.driveKey.keyData.toString('hex')}:${ignored}`;
}

/** The largest `drive-key` record body (ArweaveFS.md): a real one is a few KiB. */
const MAX_RECORD_BYTES = 1024 * 1024;

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * The key id and IV of a transaction whose tags make it a `drive-key` record of `driveId` by `owner`
 * (ArweaveFS.md, "Drive key versions"), or undefined for junk, which never stops the others being read.
 * The same rules as ArDrive web's reader.
 */
function wellFormedRecord(
	node: { owner?: { address?: string }; tags: { name: string; value: string }[] },
	driveId: string,
	owner: string
): { keyId: string; keyIdTag: string; iv: Uint8Array } | undefined {
	const tag = (name: string) => node.tags.find((t) => t.name === name)?.value;
	if (node.owner?.address !== owner) return undefined;
	if (tag('Entity-Type') !== DRIVE_KEY_ENTITY_TYPE) return undefined;
	if (tag('Drive-Id')?.toLowerCase() !== driveId.toLowerCase()) return undefined;
	if (tag('Cipher') !== CIPHER_AES_256_GCM) return undefined;
	const keyIdTag = tag(DRIVE_KEY_ID_TAG);
	const keyId = keyIdTag?.toLowerCase();
	if (!keyIdTag || !keyId || keyId === ORIGINAL_DRIVE_KEY_ID || keyId === NIL_UUID) return undefined;
	if (!uuidValidate(keyId) || uuidVersion(keyId) !== 4) return undefined;
	const cipherIV = tag('Cipher-IV');
	if (!cipherIV) return undefined;
	let iv: Uint8Array;
	try {
		iv = decodeCipherIV(cipherIV);
	} catch {
		return undefined;
	}
	return iv.length === 12 ? { keyId, keyIdTag, iv } : undefined;
}

/**
 * The drive's `drive-key` records, as written by `owner`. Pages through all of them. A transaction whose
 * tags don't make it a record is junk and left out, as is one over 1 MiB both as posted and as served.
 * Records named in `ignored` are left out before their bodies are read, so one that can't be read can
 * still be ignored. Any other body that can't be read throws: a record is never claimed absent on a failure.
 */
export async function fetchDriveKeyRecords(
	gatewayApi: GatewayAPI,
	driveId: string,
	owner: string,
	ignored: IgnoredDriveKeyRecords = NO_IGNORED
): Promise<DriveKeyRecordTx[]> {
	const nodes: {
		id: string;
		owner?: { address?: string };
		data?: { size?: string | number };
		block?: { timestamp?: number } | null;
		tags: { name: string; value: string }[];
	}[] = [];
	let cursor = '';
	for (;;) {
		const { edges, pageInfo } = await gatewayApi.gqlRequest(
			buildQuery({
				tags: [
					{ name: 'Entity-Type', value: DRIVE_KEY_ENTITY_TYPE },
					{ name: 'Drive-Id', value: driveId }
				],
				owner: owner as never,
				cursor,
				withDataSize: true
			}),
			// A page with errors beside it may leave a record out: a ring read from it could pass for whole
			{ failOnErrors: true }
		);
		nodes.push(...edges.map((e) => e.node));
		if (!pageInfo?.hasNextPage || edges.length === 0) break;
		cursor = edges[edges.length - 1].cursor;
	}

	const records: DriveKeyRecordTx[] = [];
	for (const node of nodes) {
		if (ignored.has(node.id)) continue;
		const formed = wellFormedRecord(node, driveId, owner);
		if (!formed) continue;
		let data: Buffer;
		try {
			data = await gatewayApi.getTxDataBounded(TxID(node.id), MAX_RECORD_BYTES);
		} catch (error) {
			// Junk only when the body proved too big and it is that big as posted too. A gateway that claims a
			// record is huge can't make it vanish, nor can a 404 or a timeout: those are reads that failed.
			if (error instanceof TxDataTooLargeError && Number(node.data?.size ?? 0) > MAX_RECORD_BYTES) continue;
			throw error;
		}
		const timestamp = node.block?.timestamp;
		records.push({
			txId: node.id,
			keyId: formed.keyId,
			keyIdTag: formed.keyIdTag,
			iv: formed.iv,
			data: new Uint8Array(data),
			minedAtMs: typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp * 1000 : undefined
		});
	}
	return records;
}

/** `records` without the ones the user named to ignore. */
export function withoutIgnored(
	records: DriveKeyRecordTx[],
	ignored: IgnoredDriveKeyRecords = NO_IGNORED
): DriveKeyRecordTx[] {
	return ignored.size === 0 ? records : records.filter((r) => !ignored.has(r.txId));
}

/**
 * How long ago a record must have been mined before it can be an orphan (ArweaveFS.md, "Orphaned records"):
 * a password change in progress posts its drive entity within minutes of its record.
 */
export const ORPHANED_RECORD_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * `records` without the orphans among them (ArweaveFS.md, "Orphaned records"): the records of a password
 * change a client gave up, under a key nothing was written with. A record is an orphan when its key is not
 * one the caller holds, every record of that key was mined over an hour ago, and no drive entity the owner
 * posted names the key. When the chain can't be asked, nothing is left out. Checked on each call, never kept,
 * so a record whose key comes into use counts again.
 *
 * Only the owner's records are read at all, so this gives no one else a way to change a drive's key.
 */
export async function withoutOrphanedRecords(params: {
	gatewayApi: GatewayAPI;
	driveId: string;
	owner: string;
	records: DriveKeyRecordTx[];
	/** Whether the caller holds the key with this id: a key the caller holds is never an orphan's. */
	held: (keyId: string) => boolean;
	/** Key ids a drive entity the caller already read names: in use, so never an orphan's. */
	inUse?: readonly (string | undefined)[];
	/** Now, in ms since the epoch. */
	now?: number;
	/**
	 * Whether to keep the orphans found for later writes, as soon as they are found: the default. A password
	 * reader passes false and keeps them with {@link rememberOrphanedRecords} once the password is right,
	 * since what a wrong password doesn't open is no evidence.
	 */
	remember?: boolean;
}): Promise<DriveKeyRecordTx[]> {
	const { records, held } = params;
	const now = params.now ?? Date.now();
	const old = (r: DriveKeyRecordTx) => r.minedAtMs !== undefined && now - r.minedAtMs > ORPHANED_RECORD_MIN_AGE_MS;
	// A key with any record pending or within the hour is no orphan, however old its other records
	const young = new Set(records.filter((r) => !old(r)).map((r) => r.keyId));
	const inUse = new Set((params.inUse ?? []).flatMap((id) => (id ? [id.toLowerCase()] : [])));
	const candidates = [...new Set(records.map((r) => r.keyId))].filter(
		(id) => !held(id) && !young.has(id) && !inUse.has(id)
	);
	if (candidates.length === 0) return records;
	const orphans = new Set<string>();
	try {
		// One key at a time: a page of another key's drive entities can't hide it
		for (const keyId of candidates) {
			const tags = records.filter((r) => r.keyId === keyId).map((r) => r.keyIdTag ?? keyId);
			if (!(await driveEntityNamesKey(params, keyId, tags))) orphans.add(keyId);
		}
	} catch {
		return records;
	}
	if (orphans.size === 0) return records;
	// Seen once, required by every later write through this gateway
	if (params.remember ?? true) {
		rememberOrphanedRecords(
			params,
			records.filter((r) => orphans.has(r.keyId)).map((r) => r.txId)
		);
	}
	return records.filter((r) => !orphans.has(r.keyId));
}

/**
 * Whether a drive entity the owner posted names `keyId`: a finished password change always posts one. Asked
 * in each case the ids may be written in, since a miss would leave a real change out.
 */
async function driveEntityNamesKey(
	params: { gatewayApi: GatewayAPI; driveId: string; owner: string },
	keyId: string,
	keyIdTags: string[]
): Promise<boolean> {
	const spellings = (...values: string[]) => [
		...new Set(values.flatMap((v) => [v, v.toLowerCase(), v.toUpperCase()]))
	];
	const { edges } = await params.gatewayApi.gqlRequest(
		buildQuery({
			tags: [
				{ name: 'Entity-Type', value: 'drive' },
				{ name: 'Drive-Id', value: spellings(params.driveId) },
				{ name: DRIVE_KEY_ID_TAG, value: spellings(keyId, ...keyIdTags) }
			],
			owner: params.owner as never,
			first: 1
		}),
		// An answer with errors beside it may leave the entity out: unknown, not absent
		{ failOnErrors: true }
	);
	return edges.some(({ node }) =>
		node.tags.some((t) => t.name === DRIVE_KEY_ID_TAG && t.value.toLowerCase() === keyId)
	);
}

/** The records whose key is not on `ring`. */

function unopenedOf(ring: DriveKeyRing, records: DriveKeyRecordTx[]): string[] {
	return records.filter((r) => ring.byId(r.keyId) === undefined).map((r) => r.txId);
}

/** The ring `key` makes from `records`: see {@link ResolvedDriveKeyRing}. */
export function ringFromRecords(driveId: string, key: Uint8Array, records: DriveKeyRecordTx[]): ResolvedDriveKeyRing {
	if (records.length === 0) {
		return { ring: DriveKeyRing.original(key), whole: true, outdated: false, unopenedTxIds: [] };
	}
	const opened: [DriveKeyVersion, OpenedDriveKeyRecord][] = [];
	for (const r of records) {
		let version: DriveKeyVersion;
		try {
			version = new DriveKeyVersion(r.keyId, key);
		} catch {
			continue;
		}
		try {
			opened.push([version, openDriveKeyRecord({ driveId, key: version, iv: r.iv, data: r.data })]);
		} catch (e) {
			// One the key doesn't open is ignored, as long as another does.
			if (!(e instanceof DriveKeyRecordError)) throw e;
		}
	}
	if (opened.length === 0) {
		return {
			ring: DriveKeyRing.original(key),
			whole: false,
			outdated: true,
			unopenedTxIds: records.map((r) => r.txId)
		};
	}
	const ring = DriveKeyRing.fromRecords(opened);
	const unopenedTxIds = unopenedOf(ring, records);
	return { ring, whole: unopenedTxIds.length === 0, outdated: false, unopenedTxIds };
}

/** The ring of `driveKey`, read from the drive's records once per process. */
export function resolveDriveKeyRing(params: {
	gatewayApi: GatewayAPI;
	driveId: string;
	owner: string;
	driveKey: DriveKey;
	ignoredRecords?: IgnoredDriveKeyRecords;
}): Promise<ResolvedDriveKeyRing> {
	const { driveKey } = params;
	if (driveKey instanceof RingDriveKey) {
		return Promise.resolve({
			ring: driveKey.ring,
			whole: driveKey.whole,
			outdated: false,
			unopenedTxIds: driveKey.unopenedTxIds
		});
	}
	return resolveFromRecords(params);
}

/**
 * The ring a listing of the drive's records makes with `driveKey`'s key bytes, without the orphans among
 * the records it doesn't open. `orphansChecked` when there were any to check: the result is then kept
 * for {@link WRITE_RECORDS_MAX_AGE_MS} at most.
 */
async function ringFromListing(
	params: {
		gatewayApi: GatewayAPI;
		driveId: string;
		owner: string;
		driveKey: DriveKey;
		ignoredRecords?: IgnoredDriveKeyRecords;
	},
	fetched: DriveKeyRecordTx[]
): Promise<{ resolved: ResolvedDriveKeyRing; orphansChecked: boolean }> {
	const key = params.driveKey.keyData;
	const records = withoutIgnored(fetched, params.ignoredRecords);
	const listedTxIds = records.map((r) => r.txId);
	const first = { ...ringFromRecords(params.driveId, key, records), listedTxIds };
	if (first.unopenedTxIds.length === 0) return { resolved: first, orphansChecked: false };
	// A record the key doesn't open may be an orphan: a change given up, which counts for nothing
	const live = await withoutOrphanedRecords({
		...params,
		records,
		held: (keyId) => first.ring.byId(keyId) !== undefined
	});
	if (live.length === records.length) return { resolved: first, orphansChecked: true };
	const orphanedTxIds = records.filter((r) => !live.includes(r)).map((r) => r.txId);
	return {
		resolved: { ...ringFromRecords(params.driveId, key, live), orphanedTxIds, listedTxIds },
		orphansChecked: true
	};
}

/**
 * The ring the drive's records make with `driveKey`'s key bytes, read again once older than `maxAgeMs`. A
 * `maxAgeMs` of 0 always reads them now: nothing cached stands in, from the same millisecond or still in flight.
 */
function resolveFromRecords(
	params: {
		gatewayApi: GatewayAPI;
		driveId: string;
		owner: string;
		driveKey: DriveKey;
		ignoredRecords?: IgnoredDriveKeyRecords;
	},
	maxAgeMs = Infinity
): Promise<ResolvedDriveKeyRing> {
	// One copy of the ignored records for the cache key, the fetch and the filter, whatever changes meanwhile
	params = { ...params, ignoredRecords: new Set(params.ignoredRecords ?? NO_IGNORED) };
	const id = resolvedId(params);
	const held = resolved.get(id);
	if (held && maxAgeMs > 0 && Date.now() - held.at <= Math.min(maxAgeMs, held.reuseMs ?? Infinity)) {
		return held.ring;
	}
	const entry: { ring: Promise<ResolvedDriveKeyRing>; at: number; reuseMs?: number } = {
		ring: Promise.resolve() as never,
		at: Date.now()
	};
	const ring = fetchDriveKeyRecords(params.gatewayApi, params.driveId, params.owner, params.ignoredRecords).then(
		async (fetched) => {
			const { resolved: made, orphansChecked } = await ringFromListing(params, fetched);
			// Whether a record is an orphan changes with time and with what the chain shows: never kept long
			if (orphansChecked) entry.reuseMs = WRITE_RECORDS_MAX_AGE_MS;
			return made;
		}
	);
	entry.ring = ring;
	// A failed read is not remembered: the next one tries again.
	ring.catch(() => {
		if (resolved.get(id) === entry) resolved.delete(id);
	});
	resolved.set(id, entry);
	return ring;
}

/**
 * The drive key to read a drive with: its ring, as far as the key given opens it. Unlike
 * {@link driveKeyForWriting} it never refuses: an earlier key reads what it wrote, and the rest is
 * left to the entities that name a key it lacks.
 */
export async function driveKeyForReading(params: {
	gatewayApi: GatewayAPI;
	driveId: string;
	owner: string;
	driveKey: DriveKey;
	ignoredRecords?: IgnoredDriveKeyRecords;
}): Promise<RingDriveKey> {
	const { driveKey } = params;
	if (driveKey instanceof RingDriveKey) return driveKey;
	const { ring, whole, unopenedTxIds, orphanedTxIds } = await resolveDriveKeyRing(params);
	return new RingDriveKey(
		ring,
		whole,
		getDriveSignatureType(driveKey),
		getDriveKeyDerivation(driveKey),
		unopenedTxIds,
		orphanedTxIds
	);
}

/** How a private Drive State is sealed and opened with `driveKey`: with its ring, when it has one. */
export function driveStateProtectionFor(driveKey: DriveKey): DriveStateProtection {
	return {
		kind: 'private',
		driveKey: driveKey.keyData,
		ring: driveKey instanceof RingDriveKey ? driveKey.ring : undefined
	};
}

/**
 * The drive key every write to the drive uses: its newest, carrying the rest of its ring. Refused while any
 * of the drive's `drive-key` records is off the ring, unless the user named it in `ignoredRecords`.
 */
export async function driveKeyForWriting(params: {
	gatewayApi: GatewayAPI;
	driveId: string;
	owner: string;
	driveKey: DriveKey;
	ignoredRecords?: IgnoredDriveKeyRecords;
}): Promise<RingDriveKey> {
	const { driveKey } = params;
	const ignored = params.ignoredRecords ?? NO_IGNORED;
	// A ring that already lacks a key on the drive stays behind, whatever a lagging gateway says now, unless
	// every record it lacks was named to ignore, or is listed still and found to be an orphan. A gateway that
	// no longer lists a record is no evidence it was given up.
	// The orphans are found in the same listing the checks below read, so a later listing that leaves a
	// record out can't stand in for the one that found it given up.
	// A key that was read leaving records out as orphans holds them to the same test: what it saw of the
	// drive stands until this listing shows each one given up still.
	let checked: ResolvedDriveKeyRing | undefined;
	if (driveKey instanceof RingDriveKey && (!driveKey.whole || driveKey.orphanedTxIds.length > 0)) {
		const seen = [...driveKey.unopenedTxIds, ...driveKey.orphanedTxIds];
		const lacking = seen.filter((id) => !ignored.has(id));
		if (lacking.length > 0) {
			// Read now, not from the last minute: a record the gateway stopped listing since is no orphan.
			// A ring that lacks a key is refused as outdated whatever the gateway says; a whole one that only
			// remembers orphans may still be current, so a listing that fails is the error it gets
			checked = await resolveFromRecords(params, 0).catch((error) => {
				if (driveKey.whole) throw error;
				return undefined;
			});
		}
		const orphaned = checked?.orphanedTxIds ?? [];
		const unexplained = !driveKey.whole && driveKey.unopenedTxIds.length === 0;
		if (unexplained || !lacking.every((id) => orphaned.includes(id))) {
			throw new DriveKeyOutdatedError(params.driveId, seen);
		}
	}
	// Every write checks the records as of the last minute, a ring already resolved included: it is
	// checked by its newest key, which a password changed elsewhere since leaves behind.
	let final = checked ?? (await resolveFromRecords(params, WRITE_RECORDS_MAX_AGE_MS));
	// Every orphan this process saw on the drive through this gateway stays found: each write reads the
	// listing now and finds it listed still, until the user names it to ignore. A listing replaced or
	// expired since, a refused write's own included, doesn't let one that went missing through
	const required = [...(orphansSeen.get(orphansSeenId(params)) ?? [])].filter((id) => !ignored.has(id));
	if (required.length > 0) {
		if (!checked) final = await resolveFromRecords(params, 0);
		const listed = final.listedTxIds ?? [];
		const missing = required.filter((id) => !listed.includes(id));
		if (missing.length > 0) throw new DriveKeyOutdatedError(params.driveId, missing);
	}
	const { ring, whole, outdated, unopenedTxIds } = final;
	if (outdated || !whole || (driveKey instanceof RingDriveKey && ring.current.id !== driveKey.ring.current.id)) {
		throw new DriveKeyOutdatedError(params.driveId, unopenedTxIds);
	}
	// A write that a record found to be an orphan let through asks the newest drive entity afresh, and
	// takes no partial answer: it is the last word on whether the change was finished after all
	const released = (final.orphanedTxIds?.length ?? 0) > 0;
	await assertRingHasDriveEntityKey(params, ring, released);
	return new RingDriveKey(
		ring,
		whole,
		getDriveSignatureType(driveKey),
		getDriveKeyDerivation(driveKey),
		[],
		final.orphanedTxIds
	);
}

/** A drive's newest entity names a key its records, as read, don't hold: they aren't indexed yet. */
export class DriveKeyRecordsUnreadError extends Error {
	constructor(readonly driveId: string) {
		super(
			`The password of drive ${driveId} was changed, and its keys can't be read from the gateway yet. ` +
				'Nothing was written. Try again in a few minutes.'
		);
		this.name = 'DriveKeyRecordsUnreadError';
	}
}

/**
 * When each drive's newest entity was last found to name a key on the ring, by owner:drive:current key
 * id. Trusted for {@link WRITE_RECORDS_MAX_AGE_MS}, as the records are.
 */
const driveEntityKeyChecked = new Map<string, number>();

/**
 * A password change rewrites the drive entity under the new key, tagged `Drive-Key-Id`. A gateway that
 * has indexed that but not the drive's `drive-key` records yields a ring without the key, and a write
 * then would go out under an older key. Refused instead, and the ring is read again next time.
 */
async function assertRingHasDriveEntityKey(
	params: { gatewayApi: GatewayAPI; driveId: string; owner: string; driveKey: DriveKey },
	ring: DriveKeyRing,
	/** Ask the gateway whatever was found in the last minute, and refuse an answer with errors beside it. */
	fresh = false
): Promise<void> {
	const checked = `${gatewayIdOf(params.gatewayApi)}:${params.owner}:${params.driveId}:${ring.current.id}`;
	const at = driveEntityKeyChecked.get(checked);
	if (!fresh && at !== undefined && Date.now() - at <= WRITE_RECORDS_MAX_AGE_MS) return;
	const result = await params.gatewayApi.gqlRequest(
		buildQuery({
			tags: [
				{ name: 'Drive-Id', value: params.driveId },
				{ name: 'Entity-Type', value: 'drive' }
			],
			owner: params.owner as never,
			first: NEWEST_REVISIONS_LOOKUP
		}),
		{ failOnErrors: fresh }
	);
	// Newest first, except that within the newest block the later Unix-Time wins, as the entity builders pick
	let newest = result.edges[0]?.node;
	for (const { node } of result.edges.slice(1)) {
		if (newest && isSameBlockLaterRevision(revisionOrderOf(node), revisionOrderOf(newest))) newest = node;
	}
	const named = newest?.tags.find((t) => t.name === DRIVE_KEY_ID_TAG)?.value;
	if (named !== undefined && !ring.byId(named)) {
		resolved.delete(resolvedId(params));
		throw new DriveKeyRecordsUnreadError(params.driveId);
	}
	driveEntityKeyChecked.set(checked, Date.now());
}

/** Revisions read to find a drive's newest: enough to hold every one in its newest block. */
const NEWEST_REVISIONS_LOOKUP = 100;

function revisionOrderOf(node: GQLNodeInterface): RevisionOrderFields {
	const unixTime = node.tags.find((t) => t.name === 'Unix-Time')?.value;
	return { blockHeight: node.block?.height, unixTime: unixTime === undefined ? undefined : Number(unixTime) };
}

/**
 * Opens an entity with the key it was written with. `hint` is its `Drive-Key-Id` tag. A drive whose
 * password never changed costs nothing more than before: the key given is tried first, and the drive's
 * records are only read when an entity names another key or the one given doesn't open it.
 *
 * `attempt` must throw for a key that doesn't open the entity. For metadata, that means checking the
 * result is a JSON object ({@link parseEntityJson}): an AES256-CTR entity has no authentication tag, and
 * any key decrypts it to something.
 *
 * An AES256-CTR entity that no key opens is unreadable ({@link EntityUnreadableError}), never
 * {@link DriveKeyNotHeldError}, whatever its `Drive-Key-Id` hint says: every CTR metadata entity predates
 * drive key versions and so is under the original key, which every ring holds. Its `Cipher` and hint tags
 * come from the gateway, unauthenticated, and must not make a reader treat a drive as changed.
 *
 * @throws {EntityUnreadableError} when the entity is AES256-CTR and no key opens it
 * @throws {DriveKeyNotHeldError} when the entity names a key the ring lacks and no key opens it
 * @throws what `attempt` threw for the last key otherwise
 */
export async function openWithDriveKey<T>(params: {
	gatewayApi: GatewayAPI;
	driveId: string;
	owner?: string;
	driveKey: DriveKey;
	hint?: string;
	/** The entity's `Cipher` tag. */
	cipher?: string;
	/** What the entity is, for the error: `drive`, `folder` or `file`. */
	entity?: string;
	attempt: (key: DriveKey, version: DriveKeyVersion | undefined) => Promise<T>;
}): Promise<{ result: T; version?: DriveKeyVersion }> {
	const { driveKey, attempt } = params;
	const hint = params.hint?.toLowerCase();
	const ctr = params.cipher === CIPHER_AES_256_CTR;
	const unopened = (cause: unknown) => (ctr ? new EntityUnreadableError(params.entity, cause) : cause);

	let firstError: unknown;
	if (!hint && !(driveKey instanceof RingDriveKey)) {
		try {
			return { result: await attempt(driveKey, undefined) };
		} catch (e) {
			// The cipher proved this key the entity's: its contents are wrong, and no other key would do better
			if (e instanceof MetadataNotJsonError && e.authenticated) throw e;
			firstError = e;
		}
	}
	if (!params.owner && !(driveKey instanceof RingDriveKey)) {
		if (firstError !== undefined) throw unopened(firstError);
		try {
			return { result: await attempt(driveKey, undefined) };
		} catch (e) {
			throw unopened(e);
		}
	}

	const { ring } = await resolveDriveKeyRing({
		gatewayApi: params.gatewayApi,
		driveId: params.driveId,
		owner: params.owner ?? '',
		driveKey
	});
	let lastError: unknown = firstError;
	for (const version of ring.inTrialOrder(hint)) {
		// Already tried above.
		if (firstError !== undefined && Buffer.from(version.bytes).equals(driveKey.keyData)) continue;
		try {
			return {
				result: await attempt(
					new VersionedDriveKey(Buffer.from(version.bytes), DriveSignatureType.v2),
					version
				),
				version
			};
		} catch (e) {
			if (e instanceof MetadataNotJsonError && e.authenticated) throw e;
			lastError = e;
		}
	}
	if (ctr) {
		throw unopened(lastError);
	}
	if (hint && !ring.byId(hint)) {
		throw new DriveKeyNotHeldError(params.driveId, hint);
	}
	throw lastError;
}

/**
 * This client can't open a drive whose password was changed: the web build doesn't read `drive-key`
 * records yet. It fails here rather than calling a right password wrong.
 */
export class DriveKeyVersionsUnsupportedError extends Error {
	constructor(
		readonly driveId: string,
		readonly recordTxIds: readonly string[]
	) {
		super(
			`The password of drive ${driveId} was changed, and this client can't open a drive whose password was ` +
				'changed yet. Open it with ArDrive web or the ArDrive CLI.'
		);
		this.name = 'DriveKeyVersionsUnsupportedError';
	}
}

/** The password given made a drive's original key, but the drive's password was changed since. */
/** Each error's original key, kept off the error itself so no printing or logging of it can reach the key. */
const originalDriveKeys = new WeakMap<DrivePasswordChangedError, DriveKey>();

export class DrivePasswordChangedError extends Error {
	/**
	 * The drive's original key, which the password made: it reads what was written before the change, and
	 * never writes (ArweaveFS.md: don't unlock the drive for writing). A ring of that key alone, not whole:
	 * writes refuse it unless the user ignores every record in `unopenedTxIds`. It is not a property of the error, so
	 * it never appears when the error is printed, logged or serialized, `showHidden` included.
	 */
	get originalDriveKey(): DriveKey | undefined {
		return originalDriveKeys.get(this);
	}

	constructor(
		readonly driveId: string,
		originalDriveKey?: DriveKey,
		/**
		 * The drive's `drive-key` records, none of which the password opened. If they are not the user's own
		 * password changes, the user can name them to ignore (`ignoreDriveKeyRecords`).
		 */
		readonly unopenedTxIds: readonly string[] = [],
		/** The records left out as orphans: a write with the original key checks them again. */
		orphanedTxIds: readonly string[] = []
	) {
		super(`The password of drive ${driveId} was changed. Use the new password.`);
		this.name = 'DrivePasswordChangedError';
		if (originalDriveKey) {
			// A ring that is not whole, so a write refuses it before asking a gateway, which may lag and not
			// list the records yet. Read paths take it as they take the plain key.
			originalDriveKeys.set(
				this,
				new RingDriveKey(
					DriveKeyRing.original(originalDriveKey.keyData),
					false,
					getDriveSignatureType(originalDriveKey),
					getDriveKeyDerivation(originalDriveKey),
					unopenedTxIds,
					orphanedTxIds
				)
			);
		}
	}
}

/**
 * The ring a password opens from a drive's `drive-key` records: for each record, the key the password
 * makes under the record's `Drive-Key-Id` (Argon2id of the password, then HKDF with the wallet's v2
 * signature of the drive), tried on that record. Undefined when it opens none.
 *
 * @throws {DrivePasswordHashError} when Argon2id could not run: the password is unchecked, not wrong
 */
export async function openDriveKeyRecordsWithPassword(params: {
	password: string;
	wallet: JWKWallet;
	driveId: string;
	records: DriveKeyRecordTx[];
}): Promise<RingDriveKey | undefined> {
	const { password, wallet, driveId, records } = params;
	if (records.length === 0 || password.length === 0) return undefined;
	const signingKey = Buffer.concat([Buffer.from('drive'), Buffer.from(uuidParse(driveId) as Uint8Array)]);
	const walletSignature = await generateWalletSignatureV2(wallet.getPrivateKey(), signingKey);
	const stretched = await stretchDrivePassword(password, `${await wallet.getAddress()}`);

	const opened: [DriveKeyVersion, OpenedDriveKeyRecord][] = [];
	for (const r of records) {
		let key: DriveKeyVersion;
		try {
			key = driveKeyVersionFromStretched({ stretched, walletSignature, driveId, keyId: r.keyId });
		} catch {
			continue;
		}
		try {
			opened.push([key, openDriveKeyRecord({ driveId, key, iv: r.iv, data: r.data })]);
		} catch (e) {
			if (!(e instanceof DriveKeyRecordError)) throw e;
		}
	}
	if (opened.length === 0) return undefined;
	const ring = DriveKeyRing.fromRecords(opened);
	const unopenedTxIds = unopenedOf(ring, records);
	return new RingDriveKey(
		ring,
		unopenedTxIds.length === 0,
		DriveSignatureType.v2,
		DRIVE_KEY_ARGON2ID_V1,
		unopenedTxIds
	);
}

/** AES256-CTR data whose `Drive-Key-Id` names a key other than the one about to open it. */
export class DataKeyMismatchError extends Error {
	constructor(
		readonly dataTxId: string,
		readonly keyId?: string
	) {
		super(
			`The data of transaction ${dataTxId} was written with ${
				keyId ? `drive key ${keyId}` : 'the original drive key'
			}, not the key about to open it. It was not decrypted: that would give garbage.`
		);
		this.name = 'DataKeyMismatchError';
	}
}

/**
 * AES256-CTR data has no authentication tag: a wrong key opens it to garbage, not an error. So before
 * decrypting it, the data transaction's `Drive-Key-Id` must name the key `fileKey` was made from
 * (ArweaveFS.md, "Drive key versions"); no tag names the original key. GCM data checks itself.
 *
 * Reads the drive's records once per process (none, for a drive whose password never changed).
 *
 * @throws {DriveKeyNotHeldError} when the tag names a key the ring lacks
 * @throws {DataKeyMismatchError} when the key it names doesn't make `fileKey`
 */
export async function checkDataKey(params: {
	gatewayApi: GatewayAPI;
	driveId: string;
	owner: string;
	driveKey: DriveKey;
	fileId: string;
	fileKey: FileKey;
	dataTxId: string;
	cipher?: string;
	dataKeyIdTag?: string;
	ignoredRecords?: IgnoredDriveKeyRecords;
}): Promise<void> {
	const { fileId, fileKey, dataKeyIdTag } = params;
	if (params.cipher !== CIPHER_AES_256_CTR) return;
	const makes = async (key: DriveKey) => (await deriveFileKey(fileId, key)).keyData.equals(fileKey.keyData);
	// No shortcut for untagged data: it is under the original key, which the key given need not be.
	// The drive's records are read once per process.
	const check = async (ring: DriveKeyRing) => {
		const version = ring.byId(dataKeyIdTag);
		if (!version) throw new DriveKeyNotHeldError(params.driveId, dataKeyIdTag);
		if (!(await makes(new VersionedDriveKey(Buffer.from(version.bytes), DriveSignatureType.v2)))) {
			throw new DataKeyMismatchError(params.dataTxId, dataKeyIdTag);
		}
	};
	const { ring: known } = await resolveDriveKeyRing(params);
	try {
		await check(known);
	} catch (e) {
		if (!(e instanceof DriveKeyNotHeldError || e instanceof DataKeyMismatchError)) throw e;
		// Records read before the gateway indexed them all give a ring without the key: read them again
		// before refusing. The read stands only if it holds every key already known under the same id: a
		// gateway that shows fewer records would call the newest key the original.
		const records = await fetchDriveKeyRecords(
			params.gatewayApi,
			params.driveId,
			params.owner,
			params.ignoredRecords
		);
		const { resolved: refreshed, orphansChecked } = await ringFromListing(params, records);
		// Kept out of the cache unless it stands, so a later check doesn't take its labels either
		if (known.hasVersions && !holdsAll(refreshed.ring, known)) throw e;
		resolved.set(resolvedId(params), {
			ring: Promise.resolve(refreshed),
			at: Date.now(),
			reuseMs: orphansChecked ? WRITE_RECORDS_MAX_AGE_MS : undefined
		});
		await check(refreshed.ring);
	}
}

/** Whether `ring` holds every key of `other`, each under the same id. */
function holdsAll(ring: DriveKeyRing, other: DriveKeyRing): boolean {
	return other.keys.every((k) => {
		const mine = ring.byId(k.id);
		return mine !== undefined && Buffer.from(mine.bytes).equals(Buffer.from(k.bytes));
	});
}
