import { argon2idAsync } from '@noble/hashes/argon2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { parse as uuidParse } from 'uuid';

/**
 * ArFS 0.16 `argon2id-v1` private drive keys (see ArweaveFS.md, "Drive privacy").
 *
 *   pw        = UTF-8(NFC(password)), at least 1 byte
 *   salt      = SHA-256("ArDrive drive password v1" || owner address as 32 raw bytes)
 *   stretched = Argon2id v0x13 (pw, salt, m = 65536 KiB, t = 3, p = 1), 32 bytes
 *   driveKey  = HKDF-SHA256(ikm = stretched || v2 drive signature, salt = 32 zero bytes,
 *               info = "ArDrive drive key argon2id-v1" || driveId as 16 raw bytes), 32 bytes
 *
 * This module is platform neutral (no Node-only imports) so the Node and web builds share it.
 * Argon2id comes from @noble/hashes, which is already a dependency, runs on every supported Node
 * version (`crypto.argon2` needs Node 24.7+) and in browsers, with no wasm to load.
 */

/** The tag that names how a private drive's key is made. Only a hint: readers try every known derivation. */
export const DRIVE_KEY_DERIVATION_TAG = 'Drive-Key-Derivation';
export const DRIVE_KEY_ARGON2ID_V1 = 'argon2id-v1';

export const ARGON2ID_V1_SETTINGS = { m: 65536, t: 3, p: 1, dkLen: 32, version: 0x13 } as const;

const SALT_PREFIX = 'ArDrive drive password v1';
const INFO_PREFIX = 'ArDrive drive key argon2id-v1';

/** Argon2id could not run (for example, it ran out of memory). Says nothing about the password. */
export class DrivePasswordHashError extends Error {
	constructor(readonly cause: unknown) {
		super(`Could not hash the drive password with Argon2id: ${cause instanceof Error ? cause.message : cause}`);
		this.name = 'DrivePasswordHashError';
	}
}

const encoder = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

function base64UrlToBytes(value: string): Uint8Array {
	return new Uint8Array(Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
}

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 of "ArDrive drive password v1" and the owner's address as its 32 decoded bytes */
export function argon2idSalt(ownerAddress: string): Uint8Array {
	const address = base64UrlToBytes(ownerAddress);
	if (address.length !== 32) {
		throw new Error(`Owner address must decode to 32 bytes, got ${address.length}`);
	}
	return sha256(concat(encoder.encode(SALT_PREFIX), address));
}

/** The password as the spec hashes it: NFC-normalised UTF-8, never empty */
export function argon2idPasswordBytes(password: string): Uint8Array {
	const bytes = encoder.encode(password.normalize('NFC'));
	if (bytes.length === 0) {
		throw new Error('The drive password must not be empty');
	}
	return bytes;
}

// stretched passwords, per (owner address, password), for this process only. Never written to disk.
// The map key is a hash so the password itself is never a key.
const stretchedCache = new Map<string, Promise<Uint8Array>>();
let stretchRuns = 0;

/** Forgets every stretched password (call on sign-out) */
export function clearStretchedPasswordCache(): void {
	stretchedCache.clear();
}

/** How many times Argon2id has actually run in this process. For tests and diagnostics. */
export function argon2idRunCount(): number {
	return stretchRuns;
}

/**
 * Argon2id of the NFC-normalised password salted by the owner's address. Runs once per
 * (owner address, password) in this process, however many drives are opened with it.
 *
 * @throws {DrivePasswordHashError} when Argon2id could not run
 */
export function stretchDrivePassword(password: string, ownerAddress: string): Promise<Uint8Array> {
	const pw = argon2idPasswordBytes(password);
	const salt = argon2idSalt(ownerAddress);
	const cacheKey = toHex(sha256(concat(encoder.encode(ownerAddress), new Uint8Array([0]), pw)));

	// Each caller gets its own copy: one that wipes it must not wipe the cache.
	const cached = stretchedCache.get(cacheKey);
	if (cached) {
		return cached.then((bytes) => bytes.slice());
	}

	const pending = (async () => {
		try {
			stretchRuns++;
			return await argon2idAsync(pw, salt, ARGON2ID_V1_SETTINGS);
		} catch (error) {
			throw new DrivePasswordHashError(error);
		}
	})();
	stretchedCache.set(cacheKey, pending);
	pending.catch(() => {
		// Not kept: a later try may succeed
		if (stretchedCache.get(cacheKey) === pending) {
			stretchedCache.delete(cacheKey);
		}
	});
	return pending.then((bytes) => bytes.slice());
}

/** HKDF-SHA256 of the stretched password and the v2 drive signature, with 32 zero bytes of salt */
export function argon2idDriveKeyFromStretched(
	stretched: Uint8Array,
	walletSignature: Uint8Array,
	driveId: string
): Uint8Array {
	const info = concat(encoder.encode(INFO_PREFIX), new Uint8Array(uuidParse(driveId) as ArrayLike<number>));
	return hkdf(sha256, concat(stretched, walletSignature), new Uint8Array(32), info, 32);
}

/** The `argon2id-v1` drive key for a password, an owner and the owner's v2 signature of the drive */
export async function deriveArgon2idDriveKeyBytes(params: {
	password: string;
	ownerAddress: string;
	driveId: string;
	walletSignature: Uint8Array;
}): Promise<Uint8Array> {
	const stretched = await stretchDrivePassword(params.password, params.ownerAddress);
	return argon2idDriveKeyFromStretched(stretched, params.walletSignature, params.driveId);
}

/** An Arweave address: SHA-256 of the wallet's RSA modulus, base64url encoded */
export function ownerAddressFromModulus(modulus: Uint8Array): string {
	return Buffer.from(sha256(modulus)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
