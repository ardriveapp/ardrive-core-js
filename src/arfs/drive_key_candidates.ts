import { deriveDriveKey } from '../utils/crypto';
import { DRIVE_KEY_ARGON2ID_V1 } from '../utils/drive_key_argon2id';
import { DriveID, DriveKey, DriveSignatureType } from '../types';
import { JWKWallet } from '../jwk_wallet';

export interface OpenWithPasswordParams<T> {
	password: string;
	wallet: JWKWallet;
	driveId: DriveID | string;
	driveSignatureType?: DriveSignatureType;
	encryptedSignatureData?: { cipherIV: string; encryptedData: Buffer };
	/** Tries a candidate key and returns what it opened. Throws (or returns undefined) when the key is wrong. */
	attempt: (driveKey: DriveKey) => Promise<T | undefined>;
}

/**
 * Finds the key a password makes for a private drive, trying each derivation the drive could have used
 * until `attempt` accepts one: the original HKDF key first, then (Signature-Type 2 only) `argon2id-v1`.
 *
 * The `Drive-Key-Derivation` tag is deliberately not consulted: it is only a hint and a tool that does
 * not know it may drop it on a rename, so a right password must open the drive either way. Old drives
 * open with the first candidate and never run Argon2id.
 *
 * @throws {DrivePasswordHashError} when Argon2id was needed and could not run: the password is unchecked, not wrong
 * @returns the accepted key and what `attempt` returned, or undefined when no candidate opened the drive
 */
export async function openDriveWithPassword<T>({
	password,
	wallet,
	driveId,
	driveSignatureType = DriveSignatureType.v1,
	encryptedSignatureData,
	attempt
}: OpenWithPasswordParams<T>): Promise<{ driveKey: DriveKey; result: T } | undefined> {
	const walletPrivateKey = JSON.stringify(wallet.getPrivateKey());

	let hkdfKey: DriveKey;
	try {
		hkdfKey = await deriveDriveKey({
			dataEncryptionKey: password,
			driveId: `${driveId}`,
			walletPrivateKey,
			driveSignatureType,
			encryptedSignatureData
		});
	} catch (error) {
		// A Signature-Type 1 drive's stored signature is encrypted under the password's v2 key: when it
		// doesn't decrypt, the password is wrong. Anything else is not a verdict on the password.
		if (driveSignatureType === DriveSignatureType.v1 && encryptedSignatureData) {
			return undefined;
		}
		throw error;
	}
	const hkdfResult = await tryAttempt(attempt, hkdfKey);
	if (hkdfResult !== undefined) {
		return { driveKey: hkdfKey, result: hkdfResult };
	}

	if (driveSignatureType === DriveSignatureType.v2 && password.length > 0) {
		const argonKey = await deriveDriveKey({
			dataEncryptionKey: password,
			driveId: `${driveId}`,
			walletPrivateKey,
			driveSignatureType,
			driveKeyDerivation: DRIVE_KEY_ARGON2ID_V1
		});
		const argonResult = await tryAttempt(attempt, argonKey);
		if (argonResult !== undefined) {
			return { driveKey: argonKey, result: argonResult };
		}
	}

	return undefined;
}

async function tryAttempt<T>(
	attempt: (key: DriveKey) => Promise<T | undefined>,
	key: DriveKey
): Promise<T | undefined> {
	try {
		return await attempt(key);
	} catch {
		// Wrong key
		return undefined;
	}
}
