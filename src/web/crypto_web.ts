import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { parse as uuidParse, v4 as uuidv4 } from 'uuid';
import utf8 from 'utf8';
import { ArweaveSigner, JWKInterface, createData, getCryptoDriver, type Signer } from '@dha-team/arbundles';
import { ArDriveSigner, isArDriveSigner } from './ardrive_signer';
import { DriveID, EID, DriveKey } from '../types';
import { VersionedDriveKey } from '../types/entity_key';
import { DriveSignatureType } from '../types';
import {
	DRIVE_KEY_ARGON2ID_V1,
	deriveArgon2idDriveKeyBytes,
	ownerAddressFromModulus
} from '../utils/drive_key_argon2id';

export type Bytes = Uint8Array;
const KEY_LEN = 32;
const IV_LEN = 12; // 96-bit GCM nonce

function randomIV(): Bytes {
	const iv = new Uint8Array(IV_LEN);
	crypto.getRandomValues(iv);
	return iv;
}

function u8ToB64(u8: Bytes): string {
	let s = '';
	for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
	return btoa(s);
}

function b64ToU8(b64: string): Bytes {
	try {
		// Convert base64url to base64 (replace URL-safe characters)
		// This handles both standard base64 and base64url formats
		let standardB64 = b64.replace(/-/g, '+').replace(/_/g, '/');

		// Add padding if needed
		while (standardB64.length % 4 !== 0) {
			standardB64 += '=';
		}

		const bin = atob(standardB64);
		const u8 = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
		return u8;
	} catch (error) {
		console.error('Failed to decode base64 string:', b64);
		console.error('Base64 decode error:', error);
		throw new Error(`Invalid base64 string: ${b64.substring(0, 50)}... (length: ${b64.length})`);
	}
}

// AES-256-GCM seal: returns ciphertext||tag and base64 IV string
export async function aesGcmEncrypt(key: Bytes, data: Bytes): Promise<{ cipherIV: string; data: Bytes }> {
	const iv = randomIV();
	const cipher = gcm(key, iv);
	const sealed = cipher.encrypt(data);
	return { cipherIV: u8ToB64(iv), data: sealed };
}

export async function aesGcmDecrypt(cipherIV: string, key: Bytes, sealed: Bytes): Promise<Bytes> {
	const iv = b64ToU8(cipherIV);

	// The sealed data from Arweave is: encryptedData || authTag (16 bytes)
	// @noble/ciphers gcm().decrypt() expects exactly this format
	// The auth tag is the last 16 bytes
	const authTagLength = 16;

	if (sealed.length < authTagLength) {
		throw new Error(`Sealed data too short: ${sealed.length} bytes (need at least ${authTagLength})`);
	}

	const cipher = gcm(key, iv);
	try {
		// @noble/ciphers expects: ciphertext || tag
		// The data from Arweave is already in this format
		return cipher.decrypt(sealed);
	} catch (error) {
		console.error('AES-GCM decryption error:', error);
		console.error('Sealed data length:', sealed.length);
		console.error('IV length:', iv.length);
		console.error('Key length:', key.length);
		throw new Error('AES-GCM decryption failed');
	}
}

// HKDF-SHA256 without salt (to match Node impl), info controls context
export function hkdfSha256(ikm: Bytes, info: Bytes, length = KEY_LEN): Bytes {
	return hkdf(sha256, ikm, new Uint8Array(0), info, length);
}

// Wallet signature v2 via arbundles, saltLength=0 to match Node
export async function generateWalletSignatureV2(jwk: JWKInterface, data: Bytes): Promise<Bytes> {
	const signer = new ArweaveSigner(jwk);
	// Create the data item with default signer first
	const dataItem = createData(data, signer, { tags: [{ name: 'Action', value: 'Drive-Signature-V2' }] });

	// Sign using the crypto driver with saltLength: 0 for Node compatibility
	const signatureData = await dataItem.getSignatureData();
	const signature = await getCryptoDriver().sign(jwk, signatureData, { saltLength: 0 });
	dataItem.setSignature(Buffer.from(signature));

	return new Uint8Array(dataItem.rawSignature);
}

// Derive Drive Key (v2) using HKDF(info=dataEncryptionKey) over signature of "drive"||UUID(driveId)
export async function deriveDriveKeyV2(params: {
	dataEncryptionKey: string; // same as Node: user password
	driveId: string; // UUID
	walletPrivateKey: string; // JWK JSON string
}): Promise<Bytes> {
	const signInput = new Uint8Array(5 + 16); // 'drive' (5 bytes) + UUID(16)
	const driveBytes = new TextEncoder().encode('drive');
	signInput.set(driveBytes, 0);
	signInput.set(uuidParse(params.driveId) as unknown as Uint8Array, 5);
	const sig = await generateWalletSignatureV2(JSON.parse(params.walletPrivateKey), signInput);
	const info = new TextEncoder().encode(utf8.encode(params.dataEncryptionKey));
	return hkdfSha256(sig, info, KEY_LEN);
}

export function deriveFileKey(fileId: string, driveKey: Bytes): Bytes {
	const info = uuidParse(fileId) as unknown as Uint8Array;
	return hkdfSha256(driveKey, info as Bytes, KEY_LEN);
}

/**
 * Derive drive key using ArDriveSigner instead of JWK
 * This allows browser wallets to derive drive keys without exposing the private key
 *
 * @param params - Derivation parameters
 * @param params.dataEncryptionKey - User's password
 * @param params.driveId - Drive UUID
 * @param params.signer - ArDriveSigner instance (must support signDataItem for v2 drives)
 * @param params.driveSignatureType - Signature type (v1 or v2)
 * @param params.encryptedSignatureData - For v1 drives with encrypted signatures
 * @returns Derived drive key as Uint8Array
 */
export async function deriveDriveKeyWithSigner(params: {
	dataEncryptionKey: string;
	driveId: string;
	signer: Signer | ArDriveSigner; // Accepts Signer or ArDriveSigner
	driveSignatureType?: number; // DriveSignatureType enum value
	encryptedSignatureData?: { cipherIV: string; encryptedData: Uint8Array };
	/** `argon2id-v1` (ArFS 0.16): stretch the password with Argon2id first. Needs a v2 signature. */
	driveKeyDerivation?: string;
	/** The v2 wallet signature, already made: the wallet isn't asked again. */
	walletSignature?: Uint8Array;
	/** A browser wallet's active key, already read with the signature. */
	activePublicKey?: string;
}): Promise<Bytes> {
	const {
		dataEncryptionKey,
		driveId,
		signer,
		driveSignatureType = 2, // Default to v2
		encryptedSignatureData,
		driveKeyDerivation
	} = params;

	if (driveKeyDerivation !== undefined && driveKeyDerivation !== DRIVE_KEY_ARGON2ID_V1) {
		throw new Error(`Unknown drive key derivation: ${driveKeyDerivation}`);
	}
	if (driveKeyDerivation === DRIVE_KEY_ARGON2ID_V1 && driveSignatureType !== 2) {
		throw new Error(`Drive key derivation ${DRIVE_KEY_ARGON2ID_V1} needs a v2 drive signature`);
	}

	// Build signing input: "drive" + UUID(driveId)
	const driveBytes = new TextEncoder().encode('drive');
	const uuidBytes = uuidParse(driveId);

	// Convert to Uint8Array if needed
	const uuidArray = uuidBytes instanceof Uint8Array ? uuidBytes : new Uint8Array(uuidBytes);

	// Create sign input by concatenating drive bytes and UUID bytes
	const signInput = new Uint8Array(driveBytes.length + uuidArray.length);
	signInput.set(driveBytes, 0);
	signInput.set(uuidArray, driveBytes.length);

	let walletSignature: Uint8Array;
	// A browser wallet's active key, read once: the signature and the Argon2id salt must come from the
	// same account, even if the person switches accounts while the wallet is asked to sign.
	const browserWallet = driveSigner(signer);
	const activePublicKey =
		params.activePublicKey ??
		(browserWallet && !('jwk' in browserWallet) ? await browserWallet.getActivePublicKey() : undefined);

	if (driveSignatureType === 1) {
		// v1 signature type
		if (encryptedSignatureData) {
			// Decrypt v1 signature using v2 key
			const driveKeyV2 = await deriveDriveKeyWithSigner({
				dataEncryptionKey,
				driveId,
				signer,
				activePublicKey,
				driveSignatureType: 2 // Use v2 for decryption
			});

			try {
				walletSignature = await aesGcmDecrypt(
					encryptedSignatureData.cipherIV,
					driveKeyV2,
					encryptedSignatureData.encryptedData
				);
			} catch (decryptError) {
				console.error('Failed to decrypt v1 signature:', decryptError);
				throw new Error(
					'Failed to decrypt drive signature. This could mean: ' +
						'(1) Wrong password, (2) Wrong wallet, or (3) Corrupted signature data'
				);
			}
		} else {
			// v1 without encrypted signature requires raw JWK signing
			// Browser wallets cannot do this
			throw new Error(
				'DriveSignatureType v1 without encrypted signature requires JWK private key. ' +
					'Browser wallets only support v2 signatures. ' +
					'This is a very old drive format - please contact the drive owner to upgrade.'
			);
		}
	} else if (driveSignatureType === 2 && params.walletSignature) {
		walletSignature = params.walletSignature;
	} else if (driveSignatureType === 2) {
		walletSignature = await driveSignatureV2WithSigner(driveId, signer, activePublicKey);
	} else {
		throw new Error(`Unknown signature type: ${driveSignatureType}`);
	}

	if (driveKeyDerivation === DRIVE_KEY_ARGON2ID_V1) {
		return deriveArgon2idDriveKeyBytes({
			password: dataEncryptionKey,
			ownerAddress: await signerOwnerAddress(signer, activePublicKey),
			driveId,
			walletSignature
		});
	}

	// Derive key using HKDF
	const info = new TextEncoder().encode(utf8.encode(dataEncryptionKey));
	return hkdfSha256(walletSignature, info, KEY_LEN);
}

/**
 * The signer that makes the drive signature: a browser wallet (ArDriveSigner, or the wallet inside an
 * ArconnectSigner, which itself signs with a random salt), or a keyfile (ArweaveSigner). Undefined for
 * any other signer: it can't be asked for salt length 0.
 */
function driveSigner(signer: Signer | ArDriveSigner): ArDriveSigner | { jwk: JWKInterface } | undefined {
	if (isArDriveSigner(signer as Signer)) {
		return signer as ArDriveSigner;
	}
	const inner = (signer as { signer?: unknown }).signer;
	if (inner && isArDriveSigner(inner as Signer)) {
		return inner as ArDriveSigner;
	}
	const jwk = (signer as { jwk?: JWKInterface }).jwk;
	return jwk ? { jwk } : undefined;
}

/**
 * The wallet's v2 drive signature for [driveId]: the signature of a data item holding "drive" and the
 * drive ID's bytes, tagged `Action: Drive-Signature-V2`, RSA-PSS with salt length 0, so the same wallet
 * always makes the same signature and the same drive key.
 *
 * @param activePublicKey a browser wallet's active key, if already read
 */
export async function driveSignatureV2WithSigner(
	driveId: string,
	signer: Signer | ArDriveSigner,
	activePublicKey?: string
): Promise<Uint8Array> {
	const driveBytes = new TextEncoder().encode('drive');
	const uuidBytes = uuidParse(driveId);
	const uuidArray = uuidBytes instanceof Uint8Array ? uuidBytes : new Uint8Array(uuidBytes);
	const signInput = new Uint8Array(driveBytes.length + uuidArray.length);
	signInput.set(driveBytes, 0);
	signInput.set(uuidArray, driveBytes.length);

	const resolved = driveSigner(signer);
	if (resolved && 'jwk' in resolved) {
		return generateWalletSignatureV2(resolved.jwk, signInput);
	}
	if (!resolved) {
		throw new Error(
			'This signer signs with a random salt, so it would make a different drive key every time. ' +
				'Use a browser wallet (signDataItem with saltLength 0) or an ArweaveSigner for private drives.'
		);
	}
	const owner = activePublicKey ?? (await resolved.getActivePublicKey());
	const signed = await resolved.signDataItem(
		{
			data: signInput,
			owner,
			target: undefined,
			anchor: undefined,
			tags: [{ name: 'Action', value: 'Drive-Signature-V2' }]
		},
		{ saltLength: 0 }
	);
	// Skip the 2-byte signature type; the next 512 bytes are the signature
	return new Uint8Array(signed.slice(2, 514));
}

/** The signer's Arweave address: SHA-256 of its public key (the RSA modulus) */
async function signerOwnerAddress(signer: Signer | ArDriveSigner, activePublicKey?: string): Promise<string> {
	const resolved = driveSigner(signer);
	const modulus = activePublicKey
		? b64ToU8(activePublicKey)
		: resolved && 'jwk' in resolved
			? b64ToU8(resolved.jwk.n)
			: resolved
				? b64ToU8(await resolved.getActivePublicKey())
				: new Uint8Array((signer as Signer).publicKey);
	return ownerAddressFromModulus(modulus);
}

/**
 * Finds the key a password makes for a private drive, trying each derivation until `attempt` accepts one:
 * the original HKDF key first, then (Signature-Type 2 only) ArFS 0.16 `argon2id-v1`. The
 * `Drive-Key-Derivation` tag is only a hint, so it is not needed. Returns undefined when none opened it.
 *
 * @throws {DrivePasswordHashError} when Argon2id was needed and could not run
 */
export async function openDriveWithSignerPassword<T>(params: {
	dataEncryptionKey: string;
	driveId: string;
	signer: Signer | ArDriveSigner;
	driveSignatureType?: number;
	encryptedSignatureData?: { cipherIV: string; encryptedData: Uint8Array };
	attempt: (driveKey: DriveKey) => Promise<T | undefined>;
}): Promise<{ driveKey: DriveKey; result: T } | undefined> {
	const signatureType = params.driveSignatureType ?? 2;
	const tryKey = async (bytes: Bytes, derivation?: string) => {
		const key = new VersionedDriveKey(Buffer.from(bytes), signatureType, derivation);
		try {
			const result = await params.attempt(key);
			return result === undefined ? undefined : { driveKey: key as DriveKey, result };
		} catch {
			return undefined; // wrong key
		}
	};

	// One signature for both keys, so a browser wallet asks once.
	// The active key is read once too, so the signature and the Argon2id salt come from one account.
	const wallet = driveSigner(params.signer);
	const activePublicKey = wallet && !('jwk' in wallet) ? await wallet.getActivePublicKey() : undefined;
	const walletSignature =
		signatureType === 2
			? await driveSignatureV2WithSigner(params.driveId, params.signer, activePublicKey)
			: undefined;
	let hkdfKey: Bytes;
	try {
		hkdfKey = await deriveDriveKeyWithSigner({ ...params, walletSignature, activePublicKey });
	} catch (error) {
		// A Signature-Type 1 drive's stored signature that doesn't decrypt means a wrong password.
		if (signatureType === 1 && params.encryptedSignatureData) {
			return undefined;
		}
		throw error;
	}
	const opened = await tryKey(hkdfKey);
	if (opened || signatureType !== 2 || params.dataEncryptionKey.length === 0) {
		return opened;
	}
	const argonKey = await deriveDriveKeyWithSigner({
		...params,
		walletSignature,
		activePublicKey,
		driveKeyDerivation: DRIVE_KEY_ARGON2ID_V1
	});
	return tryKey(argonKey, DRIVE_KEY_ARGON2ID_V1);
}

/**
 * Utility class for holding the driveId and driveKey of a new private drive
 * Matches the node library's PrivateDriveKeyData class
 */
export class PrivateDriveKeyData {
	private constructor(
		readonly driveId: DriveID,
		readonly driveKey: DriveKey
	) {}

	/**
	 * Create a new PrivateDriveKeyData with auto-generated drive ID
	 * The drive key is derived using the generated ID and provided password/signer
	 */
	static async from(
		dataEncryptionKey: string,
		signer: Signer | ArDriveSigner,
		options: { driveKeyDerivation?: 'argon2id-v1' | 'hkdf' } = {}
	): Promise<PrivateDriveKeyData> {
		const driveId = uuidv4();
		// hkdf until ArDrive web 3.0 is in production; see DEFAULT_NEW_DRIVE_KEY_DERIVATION.
		const derivation = options.driveKeyDerivation ?? 'hkdf';
		const driveKeyBytes = await deriveDriveKeyWithSigner({
			dataEncryptionKey,
			driveId,
			signer,
			driveSignatureType: 2, // v2 for new drives
			driveKeyDerivation: derivation === 'hkdf' ? undefined : derivation
		});
		// Use VersionedDriveKey to indicate this is a v2 signature, and how the key was made (the drive
		// entity then carries the Drive-Key-Derivation tag)
		const driveKey = new VersionedDriveKey(
			Buffer.from(driveKeyBytes),
			DriveSignatureType.v2,
			derivation === 'hkdf' ? undefined : derivation
		);
		return new PrivateDriveKeyData(EID(driveId), driveKey);
	}
}
