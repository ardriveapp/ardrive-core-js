import { buildQuery } from '../utils/query';
import { GatewayAPI } from '../utils/gateway_api';
import { DriveKey, TxID } from '../types';
import { VersionedDriveKey, isVersionedDriveKey } from '../types/entity_key';
import { DriveSignatureType } from '../types';
import {
	DRIVE_KEY_ENTITY_TYPE,
	DRIVE_KEY_ID_TAG,
	DriveKeyRecordError,
	DriveKeyRing,
	DriveKeyVersion,
	OpenedDriveKeyRecord,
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
		driveKeyDerivation?: string
	) {
		super(Buffer.from(ring.current.bytes), driveSignatureType, driveKeyDerivation);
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

/** A drive whose password was changed can only be written with its newest key. */
export class DriveKeyOutdatedError extends Error {
	constructor(readonly driveId: string) {
		super(
			`Drive ${driveId} had its password changed, and the key given is not its newest. ` +
				'It can be read, but not written to: use the newest password or drive key.'
		);
		this.name = 'DriveKeyOutdatedError';
	}
}

export interface DriveKeyRecordTx {
	readonly txId: string;
	readonly keyId: string;
	readonly iv: Uint8Array;
	readonly data: Uint8Array;
}

export interface ResolvedDriveKeyRing {
	readonly ring: DriveKeyRing;
	/** Every record's key is on the ring, and the key given opened at least one, or there are none. */
	readonly whole: boolean;
	/** The drive has records and the key given opened none: it is an earlier key. */
	readonly outdated: boolean;
}

const resolved = new Map<string, Promise<ResolvedDriveKeyRing>>();

/** Forgets every ring resolved so far: a password changed since is then seen. */
export function clearDriveKeyRingCache(): void {
	resolved.clear();
}

/** The drive's `drive-key` records, as written by `owner`. Pages through all of them. */
export async function fetchDriveKeyRecords(
	gatewayApi: GatewayAPI,
	driveId: string,
	owner: string
): Promise<DriveKeyRecordTx[]> {
	const nodes: { id: string; tags: { name: string; value: string }[] }[] = [];
	let cursor = '';
	for (;;) {
		const { edges, pageInfo } = await gatewayApi.gqlRequest(
			buildQuery({
				tags: [
					{ name: 'Entity-Type', value: DRIVE_KEY_ENTITY_TYPE },
					{ name: 'Drive-Id', value: driveId }
				],
				owner: owner as never,
				cursor
			})
		);
		nodes.push(...edges.map((e) => e.node));
		if (!pageInfo?.hasNextPage || edges.length === 0) break;
		cursor = edges[edges.length - 1].cursor;
	}

	const records: DriveKeyRecordTx[] = [];
	for (const node of nodes) {
		const tag = (name: string) => node.tags.find((t) => t.name === name)?.value;
		const keyId = tag(DRIVE_KEY_ID_TAG)?.toLowerCase();
		const iv = tag('Cipher-IV');
		// A stub or a stray result that isn't a record is not one.
		if (tag('Entity-Type') !== DRIVE_KEY_ENTITY_TYPE || !keyId || !iv) continue;
		const data = await gatewayApi.getTxData(TxID(node.id));
		records.push({
			txId: node.id,
			keyId,
			iv: new Uint8Array(Buffer.from(iv, 'base64')),
			data: new Uint8Array(data)
		});
	}
	return records;
}

/** The ring `key` makes from `records`: see {@link ResolvedDriveKeyRing}. */
export function ringFromRecords(driveId: string, key: Uint8Array, records: DriveKeyRecordTx[]): ResolvedDriveKeyRing {
	if (records.length === 0) {
		return { ring: DriveKeyRing.original(key), whole: true, outdated: false };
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
		return { ring: DriveKeyRing.original(key), whole: false, outdated: true };
	}
	const ring = DriveKeyRing.fromRecords(opened);
	const whole = records.every((r) => ring.byId(r.keyId) !== undefined);
	return { ring, whole, outdated: false };
}

/** The ring of `driveKey`, read from the drive's records once per process. */
export function resolveDriveKeyRing(params: {
	gatewayApi: GatewayAPI;
	driveId: string;
	owner: string;
	driveKey: DriveKey;
}): Promise<ResolvedDriveKeyRing> {
	const { driveKey } = params;
	if (driveKey instanceof RingDriveKey) {
		return Promise.resolve({ ring: driveKey.ring, whole: driveKey.whole, outdated: false });
	}
	const id = `${params.owner}:${params.driveId}:${driveKey.keyData.toString('hex')}`;
	let pending = resolved.get(id);
	if (!pending) {
		pending = fetchDriveKeyRecords(params.gatewayApi, params.driveId, params.owner).then((records) =>
			ringFromRecords(params.driveId, driveKey.keyData, records)
		);
		// A failed read is not remembered: the next one tries again.
		pending.catch(() => resolved.delete(id));
		resolved.set(id, pending);
	}
	return pending;
}

/** The drive key every write to the drive uses: its newest, carrying the rest of its ring. */
export async function driveKeyForWriting(params: {
	gatewayApi: GatewayAPI;
	driveId: string;
	owner: string;
	driveKey: DriveKey;
}): Promise<RingDriveKey> {
	const { ring, whole, outdated } = await resolveDriveKeyRing(params);
	if (outdated || !whole) {
		throw new DriveKeyOutdatedError(params.driveId);
	}
	const { driveKey } = params;
	return driveKey instanceof RingDriveKey
		? driveKey
		: new RingDriveKey(
				ring,
				whole,
				isVersionedDriveKey(driveKey) ? driveKey.driveSignatureType : DriveSignatureType.v2,
				isVersionedDriveKey(driveKey) ? driveKey.driveKeyDerivation : undefined
			);
}

/**
 * Opens an entity with the key it was written with. `hint` is its `Drive-Key-Id` tag. A drive whose
 * password never changed costs nothing more than before: the key given is tried first, and the drive's
 * records are only read when an entity names another key or the one given doesn't open it.
 *
 * @throws {DriveKeyNotHeldError} when the entity names a key the ring lacks and no key opens it
 * @throws what `attempt` threw for the last key otherwise
 */
export async function openWithDriveKey<T>(params: {
	gatewayApi: GatewayAPI;
	driveId: string;
	owner?: string;
	driveKey: DriveKey;
	hint?: string;
	attempt: (key: DriveKey, version: DriveKeyVersion | undefined) => Promise<T>;
}): Promise<{ result: T; version?: DriveKeyVersion }> {
	const { driveKey, attempt } = params;
	const hint = params.hint?.toLowerCase();

	let firstError: unknown;
	if (!hint && !(driveKey instanceof RingDriveKey)) {
		try {
			return { result: await attempt(driveKey, undefined) };
		} catch (e) {
			firstError = e;
		}
	}
	if (!params.owner && !(driveKey instanceof RingDriveKey)) {
		if (firstError !== undefined) throw firstError;
		return { result: await attempt(driveKey, undefined) };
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
			lastError = e;
		}
	}
	if (hint && !ring.byId(hint)) {
		throw new DriveKeyNotHeldError(params.driveId, hint);
	}
	throw lastError;
}
