import { driveDecrypt } from '../utils/crypto';
import { openDriveWithPassword } from './drive_key_candidates';
import { BufferToString } from '../utils/common_browser';
import { CipherIV, DriveID, DriveKey, DriveSignatureType, EntityMetaDataTransactionData } from '../types';
import { JWKWallet } from '../jwk_wallet';

type DriveIdKeyPair = { [key: string /* DriveID */]: DriveKey };

// Users may optionally supply any drive keys, a password, or a wallet
interface PrivateKeyDataParams {
	readonly driveKeys?: DriveKey[];
	readonly password?: string;
	readonly wallet?: JWKWallet;
}

/**
 * A utility class that uses optional private key data to safely decrypt metadata
 * transaction data (the data JSON). Upon a successful decryption, the class
 * will cache the verified driveId and driveKey as a pair for future use.
 */
export class PrivateKeyData {
	private readonly password?: string;
	private readonly wallet?: JWKWallet;

	// Drive IDs are paired with their Drive Keys upon successful decryption
	// TODO: Migrate this to ArFS Cache so it can persist between commands
	private readonly driveKeyCache: DriveIdKeyPair = {};

	// Drive keys provided by the user are initially unverified
	// until we successfully decrypt a drive with them
	private unverifiedDriveKeys: DriveKey[];

	constructor({ password, driveKeys, wallet }: PrivateKeyDataParams) {
		if (password && !wallet) {
			throw new Error('Password supplied without a wallet. Did you forget to include your wallet?');
		}

		if (password && driveKeys) {
			throw new Error("Password and drive keys can't be used together. Please provide one or the other.");
		}

		this.unverifiedDriveKeys = driveKeys ?? [];
		this.password = password;
		this.wallet = wallet;
	}

	/** Safely decrypts a private data buffer into a decrypted transaction data */
	public async safelyDecryptToJson<T extends EntityMetaDataTransactionData>(
		cipherIV: CipherIV,
		driveId: DriveID,
		dataBuffer: Buffer,
		placeholder: T,
		driveSignatureType?: DriveSignatureType
	): Promise<T> {
		// Check for a cached key that is matching provided driveId first
		const cachedDriveKey = this.driveKeyForDriveId(driveId);
		if (cachedDriveKey) {
			return this.decryptToJson<T>(cipherIV, dataBuffer, cachedDriveKey);
		}

		// Next, try any unverified drive keys provided by the user
		for (const driveKey of this.unverifiedDriveKeys) {
			try {
				const decryptedDriveJSON = await this.decryptToJson<T>(cipherIV, dataBuffer, driveKey);

				// Correct key, add this pair to the cache
				this.driveKeyCache[`${driveId}`] = driveKey;
				this.unverifiedDriveKeys = this.unverifiedDriveKeys.filter((k) => k !== driveKey);

				return decryptedDriveJSON;
			} catch {
				// Wrong key, continue
			}
		}

		// Finally, if we have a password and a wallet, derive the drive key and try it: the original HKDF key
		// first, then (for v2 signature drives) the ArFS 0.16 argon2id-v1 key
		if (this.password && this.wallet) {
			const opened = await openDriveWithPassword({
				password: this.password,
				wallet: this.wallet,
				driveId,
				driveSignatureType: driveSignatureType ?? DriveSignatureType.v1,
				attempt: (key) => this.decryptToJson<T>(cipherIV, dataBuffer, key)
			});
			if (opened) {
				// Correct key, add this pair to the cache
				this.driveKeyCache[`${driveId}`] = opened.driveKey;
				return opened.result;
			}
		}

		// Decryption is not possible, return placeholder data
		return placeholder;
	}

	/**
	 * Decrypts a private data buffer into a decrypted transaction data
	 *
	 * @throws when the provided driveKey or cipher fails to decrypt the transaction data
	 */
	public async decryptToJson<T extends EntityMetaDataTransactionData>(
		cipherIV: CipherIV,
		encryptedDataBuffer: Buffer,
		driveKey: DriveKey
	): Promise<T> {
		const decryptedDriveBuffer: Buffer = await driveDecrypt(cipherIV, driveKey, encryptedDataBuffer);
		const decryptedDriveString: string = BufferToString(decryptedDriveBuffer);
		return JSON.parse(decryptedDriveString);
	}

	/** Synchronously returns a driveKey from the cache by its driveId */
	public driveKeyForDriveId(driveId: DriveID): DriveKey | false {
		return this.driveKeyCache[`${driveId}`] ?? false;
	}
}
