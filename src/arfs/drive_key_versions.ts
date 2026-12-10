import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { parse as uuidParse, v4 as uuidv4 } from 'uuid';

/**
 * ArFS 0.17 drive key versions (ArweaveFS.md, "Drive key versions").
 *
 * A private drive's password can be changed. Each change gives the drive a new key, and a `drive-key`
 * entity that carries every earlier key encrypted under the new one. A reader with the newest key
 * opens that entity and so holds every key the drive ever had: its ring.
 *
 *   K         = HKDF-SHA256(ikm = stretched || v2 signature, salt = 32 zero bytes,
 *               info = "ArDrive drive key version argon2id-v1" || Drive-Id (16) || Drive-Key-Id (16))
 *   recordKey = HKDF-SHA256(ikm = K, salt = 32 zero bytes, info = "ArDrive drive key record v1")
 *   plain     = JSON length (4 bytes, big-endian) || JSON || zeros to a multiple of 1024
 *   data      = AES-256-GCM(recordKey, Cipher-IV, plain,
 *               aad = "ArDrive drive key record v1" || Drive-Id (16) || Drive-Key-Id (16)) || tag
 *
 * Platform neutral, like drive_key_argon2id.ts, so the Node and web builds share it. Byte for byte
 * the same as ArDrive web's `lib/core/crypto/drive_key_versions.dart`: both pass
 * tests/fixtures/drive_key_versions_vectors.json.
 */

/** The tag naming the drive key an entity was encrypted with. Only a hint: a reader tries every key. */
export const DRIVE_KEY_ID_TAG = 'Drive-Key-Id';

/** `Entity-Type` of the record written when a drive's password changes. */
export const DRIVE_KEY_ENTITY_TYPE = 'drive-key';

/** The id, inside a record, of the key a drive was created with. Entities under it carry no tag. */
export const ORIGINAL_DRIVE_KEY_ID = 'original';

const KEY_INFO_PREFIX = 'ArDrive drive key version argon2id-v1';
const RECORD_LABEL = 'ArDrive drive key record v1';
const PAD_TO = 1024;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
/** No real record comes near this: a key is about 80 bytes of it. */
const MAX_RECORD_LENGTH = 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** A record that didn't open, or opened and isn't the record it claims to be. */
export class DriveKeyRecordError extends Error {
	constructor(readonly reason: string) {
		super(`Drive key record: ${reason}`);
		this.name = 'DriveKeyRecordError';
	}
}

/** One key of a drive: `id` is `original` or a `Drive-Key-Id`. */
export class DriveKeyVersion {
	readonly bytes: Uint8Array;

	constructor(
		readonly id: string,
		bytes: Uint8Array
	) {
		if (bytes.length !== KEY_LENGTH) {
			throw new DriveKeyRecordError('a drive key is 32 bytes');
		}
		if (id !== ORIGINAL_DRIVE_KEY_ID) {
			uuidBytes(id);
			// One spelling of an id, so ids compare as text.
			if (id !== id.toLowerCase()) {
				throw new DriveKeyRecordError('a key id is lowercase');
			}
		}
		this.bytes = Uint8Array.from(bytes);
	}

	/** The tag an entity under this key carries, or undefined for the original key. */
	get tagValue(): string | undefined {
		return this.id === ORIGINAL_DRIVE_KEY_ID ? undefined : this.id;
	}
}

/** A `drive-key` record once opened: `keyId` is the key that opened it, `earlier` every key before. */
export interface OpenedDriveKeyRecord {
	readonly keyId: string;
	readonly earlier: DriveKeyVersion[];
}

/** A record ready to post: `data` is the ciphertext and tag, `iv` goes in `Cipher-IV`. */
export interface SealedDriveKeyRecord {
	readonly keyId: string;
	readonly iv: Uint8Array;
	readonly data: Uint8Array;
}

/** Every key of one drive that a reader can make or was given. */
export class DriveKeyRing {
	private constructor(
		/** Oldest knowledge first; no two entries share key bytes. */
		readonly keys: readonly DriveKeyVersion[],
		/** The key every new write uses. */
		readonly current: DriveKeyVersion
	) {}

	/** A drive whose password never changed, or a key whose records are not known. */
	static original(key: Uint8Array): DriveKeyRing {
		const only = new DriveKeyVersion(ORIGINAL_DRIVE_KEY_ID, key);
		return new DriveKeyRing([only], only);
	}

	/**
	 * The ring from every record that opened, each with the key that opened it. Every record lists the
	 * drive's original key, so a ring made here always holds it.
	 *
	 * The current key is the one no opened record lists as earlier. Two clients that changed the password
	 * at once leave two: the one whose record lists more keys wins, then the greater id, so every client
	 * picks the same one without trusting a public time tag.
	 *
	 * @throws {DriveKeyRecordError} when the records contradict each other: one id with two keys, one key
	 * with two ids, or records that list each other.
	 */
	static fromRecords(opened: ReadonlyArray<[DriveKeyVersion, OpenedDriveKeyRecord]>): DriveKeyRing {
		if (opened.length === 0) {
			throw new DriveKeyRecordError('no record opened');
		}
		const keys: DriveKeyVersion[] = [];
		const add = (k: DriveKeyVersion) => {
			for (const e of keys) {
				const sameId = e.id === k.id;
				const sameBytes = same(e.bytes, k.bytes);
				if (sameId && sameBytes) return;
				if (sameId || sameBytes) {
					throw new DriveKeyRecordError('the records disagree');
				}
			}
			keys.push(k);
		};
		for (const [key, record] of opened) {
			record.earlier.forEach(add);
			add(key);
		}
		// The same list whatever order the records came in.
		keys.sort((a, b) =>
			a.id === b.id
				? 0
				: a.id === ORIGINAL_DRIVE_KEY_ID
					? -1
					: b.id === ORIGINAL_DRIVE_KEY_ID
						? 1
						: a.id < b.id
							? -1
							: 1
		);

		const listed = new Set(opened.flatMap(([, r]) => r.earlier.map((k) => k.id)));
		// Records that list each other, directly or round a longer loop, are refused even when another
		// record stands apart from them.
		const lists = new Map(opened.map(([key, r]) => [key.id, new Set(r.earlier.map((k) => k.id))]));
		const done = new Set<string>();
		const loops = (id: string, path: Set<string>): boolean => {
			if (path.has(id)) return true;
			if (done.has(id)) return false;
			done.add(id);
			path.add(id);
			for (const next of lists.get(id) ?? []) {
				if (lists.has(next) && loops(next, path)) return true;
			}
			path.delete(id);
			return false;
		};
		for (const id of lists.keys()) {
			if (loops(id, new Set())) {
				throw new DriveKeyRecordError('the records list each other');
			}
		}
		const leaves = opened.filter(([key]) => !listed.has(key.id));
		if (leaves.length === 0) {
			throw new DriveKeyRecordError('the records list each other');
		}
		leaves.sort(([ak, ar], [bk, br]) => {
			const byCount = br.earlier.length - ar.earlier.length;
			if (byCount !== 0) return byCount;
			return ak.id < bk.id ? 1 : ak.id > bk.id ? -1 : 0;
		});
		const currentId = leaves[0][0].id;
		const current = keys.find((k) => k.id === currentId)!;
		return new DriveKeyRing(keys, current);
	}

	/** Whether the drive's password was ever changed. */
	get hasVersions(): boolean {
		return this.keys.length > 1 || this.current.id !== ORIGINAL_DRIVE_KEY_ID;
	}

	/** The key with this id; undefined or no id means the original key. */
	byId(id?: string): DriveKeyVersion | undefined {
		const wanted = id?.toLowerCase() ?? ORIGINAL_DRIVE_KEY_ID;
		return this.keys.find((k) => k.id === wanted);
	}

	/** `hint` first (an entity's `Drive-Key-Id`, undefined for none), then the current key, then the rest. */
	inTrialOrder(hint?: string): DriveKeyVersion[] {
		const first = this.byId(hint);
		return [
			...(first ? [first] : []),
			...(this.current !== first ? [this.current] : []),
			...this.keys.filter((k) => k !== first && k !== this.current)
		];
	}

	holds(key: Uint8Array): boolean {
		return this.keys.some((k) => same(k.bytes, key));
	}
}

/** A new `Drive-Key-Id`. */
export function newDriveKeyId(): string {
	return uuidv4();
}

/** The drive key a password change introduces, bound to the drive and to `keyId`. */
export function driveKeyVersionFromStretched(params: {
	stretched: Uint8Array;
	walletSignature: Uint8Array;
	driveId: string;
	keyId: string;
}): DriveKeyVersion {
	const info = concat(encoder.encode(KEY_INFO_PREFIX), uuidBytes(params.driveId), uuidBytes(params.keyId));
	const key = hkdf(sha256, concat(params.stretched, params.walletSignature), new Uint8Array(32), info, KEY_LENGTH);
	return new DriveKeyVersion(params.keyId, key);
}

/** Encrypts the record that introduces `key` and carries `earlier`, every key the drive had before it. */
export function sealDriveKeyRecord(params: {
	driveId: string;
	key: DriveKeyVersion;
	earlier: DriveKeyVersion[];
	iv?: Uint8Array;
}): SealedDriveKeyRecord {
	const { key, earlier } = params;
	const iv = params.iv ?? randomBytes(IV_LENGTH);
	if (iv.length !== IV_LENGTH) {
		throw new DriveKeyRecordError('the IV is 12 bytes');
	}
	if (key.id === ORIGINAL_DRIVE_KEY_ID) {
		throw new DriveKeyRecordError('the original key has no record');
	}
	checkEarlier(key, earlier);
	const driveId = params.driveId.toLowerCase();
	const json = encoder.encode(
		JSON.stringify({
			driveId,
			keyId: key.id,
			keys: earlier.map((k) => ({ id: k.id, key: b64u(k.bytes) }))
		})
	);
	const size = Math.ceil((4 + json.length) / PAD_TO) * PAD_TO;
	const plain = new Uint8Array(size);
	new DataView(plain.buffer).setUint32(0, json.length);
	plain.set(json, 4);
	const data = gcm(recordKey(key), iv, aad(driveId, key.id)).encrypt(plain);
	return { keyId: key.id, iv: Uint8Array.from(iv), data };
}

/**
 * Opens a record with `key`, the key its `Drive-Key-Id` tag names.
 *
 * @throws {DriveKeyRecordError} when `key` isn't its key, or the record was made for another drive or key
 */
export function openDriveKeyRecord(params: {
	driveId: string;
	key: DriveKeyVersion;
	iv: Uint8Array;
	data: Uint8Array;
}): OpenedDriveKeyRecord {
	const { key, iv, data } = params;
	const driveId = params.driveId.toLowerCase();
	if (iv.length !== IV_LENGTH || data.length <= TAG_LENGTH || data.length > MAX_RECORD_LENGTH) {
		throw new DriveKeyRecordError('not a record');
	}
	let plain: Uint8Array;
	try {
		plain = gcm(recordKey(key), iv, aad(driveId, key.id)).decrypt(data);
	} catch {
		throw new DriveKeyRecordError("not this record's key");
	}
	let body: { driveId?: unknown; keyId?: unknown; keys?: unknown };
	try {
		const length = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(0);
		if (4 + length > plain.length) throw new Error('short');
		body = JSON.parse(decoder.decode(plain.subarray(4, 4 + length)));
	} catch (e) {
		throw new DriveKeyRecordError(`unreadable: ${(e as Error).name}`);
	}
	if (body.driveId !== driveId || body.keyId !== key.id) {
		throw new DriveKeyRecordError('made for another drive or key');
	}
	if (!Array.isArray(body.keys)) {
		throw new DriveKeyRecordError('unreadable: keys');
	}
	const earlier = body.keys.map((k: { id?: unknown; key?: unknown }) => {
		if (typeof k?.id !== 'string' || typeof k?.key !== 'string') {
			throw new DriveKeyRecordError('unreadable: a key');
		}
		return new DriveKeyVersion(k.id, unb64u(k.key));
	});
	checkEarlier(key, earlier);
	return { keyId: key.id, earlier };
}

/** The id of the key on `ring` whose file key for `fileId` is `dataKey` (base64url), or undefined. */
export function ringKeyIdOfDataKey(
	dataKey: string,
	fileId: string,
	ring: DriveKeyRing,
	deriveFileKey: (driveKey: Uint8Array, fileId: string) => Uint8Array
): string | undefined {
	let bytes: Uint8Array;
	try {
		bytes = unb64u(dataKey);
	} catch {
		return undefined;
	}
	return ring.keys.find((k) => same(deriveFileKey(k.bytes, fileId), bytes))?.id;
}

function recordKey(key: DriveKeyVersion): Uint8Array {
	return hkdf(sha256, key.bytes, new Uint8Array(32), encoder.encode(RECORD_LABEL), KEY_LENGTH);
}

function aad(driveId: string, keyId: string): Uint8Array {
	return concat(encoder.encode(RECORD_LABEL), uuidBytes(driveId), uuidBytes(keyId));
}

/** The original key first, then keys with their own ids, none twice and none the record's own key. */
function checkEarlier(key: DriveKeyVersion, earlier: DriveKeyVersion[]): void {
	if (earlier.length === 0 || earlier[0].id !== ORIGINAL_DRIVE_KEY_ID) {
		throw new DriveKeyRecordError('the original key comes first');
	}
	earlier.forEach((k, i) => {
		if (k.id === key.id || same(k.bytes, key.bytes)) {
			throw new DriveKeyRecordError('a record does not list its key');
		}
		for (let j = 0; j < i; j++) {
			if (earlier[j].id === k.id || same(earlier[j].bytes, k.bytes)) {
				throw new DriveKeyRecordError('a key is listed twice');
			}
		}
	});
}

function uuidBytes(id: string): Uint8Array {
	let bytes: Uint8Array;
	try {
		bytes = new Uint8Array(uuidParse(id) as ArrayLike<number>);
	} catch {
		throw new DriveKeyRecordError('not a key or drive id');
	}
	if (bytes.every((b) => b === 0)) {
		throw new DriveKeyRecordError('not a key or drive id');
	}
	return bytes;
}

export function b64u(bytes: Uint8Array): string {
	let s = '';
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Base64url, with or without padding. Like ArDrive web's reader, standard Base64 is read too. */
export function unb64u(text: string): Uint8Array {
	if (!/^[A-Za-z0-9_+/-]*={0,2}$/.test(text)) {
		throw new DriveKeyRecordError('not base64url');
	}
	const std = text.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
	const s = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
	return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

function randomBytes(n: number): Uint8Array {
	const out = new Uint8Array(n);
	globalThis.crypto.getRandomValues(out);
	return out;
}

/** Constant time over equal lengths. */
function same(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
	return diff === 0;
}

/**
 * The `Drive-Key-Id` an entity encrypted with `driveKey` carries: the id of the ring's current key when
 * `driveKey` carries a ring (a RingDriveKey), and none for the original key or a key without a ring.
 */
export function driveKeyIdOf(driveKey: unknown): string | undefined {
	const ring = (driveKey as { ring?: unknown } | undefined)?.ring;
	return ring instanceof DriveKeyRing ? ring.current.tagValue : undefined;
}
