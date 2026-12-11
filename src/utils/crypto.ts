import * as crypto from 'crypto';
import * as fs from 'fs';
import { parse } from 'uuid';
import { ArFSEncryptedData } from '../types/base_Types';

import hkdf from 'futoin-hkdf';
import utf8 from 'utf8';
import jwkToPem, { JWK } from 'jwk-to-pem';
import { authTagLength } from './constants';
import { EntityKey, FileKey, DriveSignatureType, DriveKey } from '../types';
import { VersionedDriveKey } from '../types/entity_key';
import { ArweaveSigner, JWKInterface, createData, getCryptoDriver } from '@dha-team/arbundles';
import { EntityDecryptionError } from '../types/exceptions';
import { DRIVE_KEY_ARGON2ID_V1, deriveArgon2idDriveKeyBytes, ownerAddressFromModulus } from './drive_key_argon2id';

const keyByteLength = 32;
const algo = 'aes-256-gcm'; // crypto library does not accept this in uppercase. So gotta keep using aes-256-gcm
const ctrAlgo = 'aes-256-ctr'; // AES-256-CTR: ardrive-web writes this for streamed (large) private files
const keyHash = 'SHA-256';

// On-chain `Cipher` tag values (ArFS). Absent/legacy metadata is treated as GCM.
export const CIPHER_AES_256_GCM = 'AES256-GCM';
export const CIPHER_AES_256_CTR = 'AES256-CTR';

/**
 * Builds the 16-byte AES-256-CTR initial counter block from the on-chain `Cipher-IV`.
 *
 * INTEROP (ardrive-web streaming CTR): the `Cipher-IV` tag holds a 12-byte nonce and
 * ardrive-web derives the initial counter block as `nonce(12) || 0x00000000` — a 96-bit
 * fixed nonce prefix plus a 32-bit block counter starting at 0 (webcrypto AES-CTR with a
 * 32-bit counter length). Node's `aes-256-ctr` takes the full 16-byte initial counter and
 * increments the whole block big-endian; because the low 32 bits never carry into the nonce
 * prefix until 2^32 blocks (= 64 GiB, far above the 2 GiB upload cap), the two constructions
 * are byte-identical.
 *
 * Any other `Cipher-IV` length is refused, 16 bytes included (ArweaveFS.md, "Counters", defines only a
 * 12-byte IV and a 32-bit counter). A 16-byte IV would be taken as the whole counter block, which lets
 * GCM data relabelled as CTR decrypt without its tag ever being checked. No client writes one.
 */
export function aesCtrInitialCounterFromIv(iv: Buffer): Buffer {
	if (iv.length === 12) {
		// ardrive-web streaming CTR: 12-byte nonce -> initial counter `nonce || 0x00000000`.
		// Byte-identical to the historical construction (Math.min(12, 16) === 12); interop-critical.
		const counter = Buffer.alloc(16);
		iv.copy(counter, 0, 0, 12);
		return counter;
	}
	throw new RangeError(`AES-256-CTR Cipher-IV must be 12 bytes, got ${iv.length}`);
}

/**
 * Metadata that decrypted but is not a JSON object. A SyntaxError, so listings skip it as before.
 * `authenticated` is true when the cipher checked the key (AES256-GCM): that key is the entity's, so its
 * contents are what is wrong, and no other key is tried.
 */
export class MetadataNotJsonError extends SyntaxError {
	constructor(
		readonly authenticated: boolean,
		cause?: unknown
	) {
		super(`the decrypted metadata is not a JSON object${cause instanceof Error ? `: ${cause.message}` : ''}`);
		this.name = 'MetadataNotJsonError';
	}
}

/**
 * Decrypted metadata as the JSON object it must be. Throws {@link MetadataNotJsonError} for anything else.
 * Under AES256-CTR, which has no authentication tag, that means the key didn't open it, and another key is
 * tried. Under AES256-GCM (the default) the key is proven right, so the error is about the contents.
 */
export function parseEntityJson<T = Record<string, unknown>>(decrypted: Buffer | Uint8Array, cipher?: string): T {
	const authenticated = cipher !== CIPHER_AES_256_CTR;
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(decrypted).toString('utf8'));
	} catch (e) {
		throw new MetadataNotJsonError(authenticated, e);
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new MetadataNotJsonError(authenticated);
	}
	return parsed as T;
}

/**
 * Shared buffer-path decryption for private ArFS entities. Branches on the on-chain
 * `Cipher` tag: AES256-CTR (unauthenticated, ardrive-web streamed files) vs AES256-GCM
 * (authenticated, the legacy default when the tag is absent). A genuine failure throws
 * an {@link EntityDecryptionError} — never the historical `Buffer.from('Error')` sentinel.
 */
function decryptEntityBuffer(
	cipherIV: string,
	keyData: Buffer,
	data: Buffer,
	cipher: string,
	entityLabel: string,
	allowCtr: boolean
): Buffer {
	// Absent/empty Cipher tag is legacy AES256-GCM (the public wrappers default the param to
	// CIPHER_AES_256_GCM; an empty on-chain value is likewise treated as absent). Dispatch ONLY the
	// two recognized ciphers explicitly — a genuinely-unknown NON-EMPTY cipher is refused up front
	// rather than silently routed to GCM, which could otherwise decrypt a crafted GCM payload and
	// contradict the documented "unknown cipher throws EntityDecryptionError" behavior.
	const resolvedCipher = cipher || CIPHER_AES_256_GCM;
	if (resolvedCipher !== CIPHER_AES_256_CTR && resolvedCipher !== CIPHER_AES_256_GCM) {
		throw new EntityDecryptionError(resolvedCipher, entityLabel);
	}
	// The Cipher tag is not authenticated: where only GCM was ever written, a CTR tag is refused rather
	// than letting it switch the authentication check off.
	if (resolvedCipher === CIPHER_AES_256_CTR && !allowCtr) {
		throw new EntityDecryptionError(resolvedCipher, entityLabel);
	}
	try {
		const iv: Buffer = Buffer.from(cipherIV, 'base64');
		if (resolvedCipher === CIPHER_AES_256_CTR) {
			// CTR carries no auth tag (ardrive-web decrypts with Mac.empty); all bytes are ciphertext.
			const decipher = crypto.createDecipheriv(ctrAlgo, keyData, aesCtrInitialCounterFromIv(iv));
			return Buffer.concat([decipher.update(data), decipher.final()]);
		}
		// AES256-GCM (or absent/legacy default): last authTagLength bytes are the GCM auth tag.
		const authTag: Buffer = data.slice(data.byteLength - authTagLength, data.byteLength);
		const encryptedDataSlice: Buffer = data.slice(0, data.byteLength - authTagLength);
		const decipher = crypto.createDecipheriv(algo, keyData, iv, { authTagLength });
		decipher.setAuthTag(authTag);
		return Buffer.concat([decipher.update(encryptedDataSlice), decipher.final()]);
	} catch (error) {
		throw new EntityDecryptionError(resolvedCipher, entityLabel, error);
	}
}

// Gets an unsalted SHA256 signature from an Arweave wallet's private PEM file
export async function generateWalletSignatureV1(jwk: JWK, data: Uint8Array): Promise<Uint8Array> {
	const sign = crypto.createSign('sha256');
	sign.update(data);
	const pem: string = jwkToPem(jwk, { private: true });
	const signature = sign.sign({
		key: pem,
		padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
		saltLength: 0 // We do not need to salt the signature since we combine with a random UUID
	});
	return signature;
}

// Gets an unsalted SHA256 signature from an Arweave wallet's private PEM file using data item (equivalent to Wander's signDataItem())
export async function generateWalletSignatureV2(jwk: JWKInterface, data: Uint8Array): Promise<Uint8Array> {
	const signer = new ArweaveSigner(jwk);
	// Override sign to use 0 saltLength
	signer.sign = function (message) {
		return getCryptoDriver().sign(jwk, message, {
			saltLength: 0
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
		}) as any;
	};
	const dataItem = createData(data, signer, {
		tags: [
			{
				name: 'Action',
				value: 'Drive-Signature-V2'
			}
		]
	});
	await dataItem.sign(signer);
	return new Uint8Array(dataItem.rawSignature);
}

// Derive a key from the user's Drive ID, JWK and Data Encryption Password (also their login password)
// Defaults to DriveSignatureType.v1 for backwards compatibility.
// ArFS v0.15 introduced stored encrypted v1 signatures which can be passed in here for decryption using a
// v2 Drive key. Private Drives may also be created using v2 signatures. The drive's signature type is stored
// as "Signature"
export interface DeriveDriveKeyParams {
	dataEncryptionKey: crypto.BinaryLike;
	driveId: string;
	walletPrivateKey: string;
	driveSignatureType?: DriveSignatureType;
	encryptedSignatureData?: {
		cipherIV: string;
		encryptedData: Buffer;
	};
	/**
	 * `argon2id-v1` (ArFS 0.16) stretches the password with Argon2id before it is mixed with the v2 wallet
	 * signature. Needs `DriveSignatureType.v2`. Absent means the original HKDF derivation.
	 */
	driveKeyDerivation?: string;
}

// Backwards compatibility overload pre ArFS v0.15
export async function deriveDriveKey(
	dataEncryptionKey: crypto.BinaryLike,
	driveId: string,
	walletPrivateKey: string
): Promise<DriveKey>;

// Updated signature for ArFS v0.15 and later
export async function deriveDriveKey(params: DeriveDriveKeyParams): Promise<DriveKey>;

// Implementation
export async function deriveDriveKey(
	dataEncryptionKeyOrParams: crypto.BinaryLike | DeriveDriveKeyParams,
	driveId?: string,
	walletPrivateKey?: string
): Promise<DriveKey> {
	// Handle backwards compatibility
	let params: DeriveDriveKeyParams;
	if (typeof dataEncryptionKeyOrParams === 'object' && 'dataEncryptionKey' in dataEncryptionKeyOrParams) {
		// New object-style call
		params = dataEncryptionKeyOrParams;
	} else {
		// Old three-parameter call
		params = {
			dataEncryptionKey: dataEncryptionKeyOrParams as crypto.BinaryLike,
			driveId: driveId!,
			walletPrivateKey: walletPrivateKey!,
			driveSignatureType: DriveSignatureType.v1
		};
	}

	const {
		dataEncryptionKey,
		driveId: paramDriveId,
		walletPrivateKey: paramWalletPrivateKey,
		driveSignatureType = DriveSignatureType.v1,
		encryptedSignatureData,
		driveKeyDerivation
	} = params;
	if (driveKeyDerivation !== undefined && driveKeyDerivation !== DRIVE_KEY_ARGON2ID_V1) {
		throw new Error(`Unknown drive key derivation: ${driveKeyDerivation}`);
	}
	if (driveKeyDerivation === DRIVE_KEY_ARGON2ID_V1 && driveSignatureType !== DriveSignatureType.v2) {
		throw new Error(`Drive key derivation ${DRIVE_KEY_ARGON2ID_V1} needs a v2 drive signature`);
	}
	const driveIdBytes: Buffer = Buffer.from(parse(paramDriveId) as Uint8Array); // The UUID of the driveId is the SALT used for the drive key
	const driveBuffer: Buffer = Buffer.from(utf8.encode('drive'));
	const signingKey: Buffer = Buffer.concat([driveBuffer, driveIdBytes]);

	let walletSignature: Uint8Array;

	if (driveSignatureType === DriveSignatureType.v1) {
		if (encryptedSignatureData) {
			// create v2 drive key and use to decrypt encrypted v1 signature
			const driveKeyV2 = await deriveDriveKey({
				dataEncryptionKey,
				driveId: paramDriveId,
				walletPrivateKey: paramWalletPrivateKey,
				driveSignatureType: DriveSignatureType.v2
			});
			walletSignature = await driveDecrypt(
				encryptedSignatureData.cipherIV,
				driveKeyV2,
				encryptedSignatureData.encryptedData
			);
		} else {
			walletSignature = await generateWalletSignatureV1(JSON.parse(paramWalletPrivateKey), signingKey);
		}
	} else if (driveSignatureType === DriveSignatureType.v2) {
		// v2 signature uses equivalent to Wander's signDataItem()
		walletSignature = await generateWalletSignatureV2(JSON.parse(paramWalletPrivateKey), signingKey);
	} else {
		throw new Error(`Unknown signature type: ${driveSignatureType}`);
	}

	if (driveKeyDerivation === DRIVE_KEY_ARGON2ID_V1) {
		const ownerAddress = ownerAddressFromModulus(
			Buffer.from(JSON.parse(paramWalletPrivateKey).n.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
		);
		const argonKey = await deriveArgon2idDriveKeyBytes({
			password: dataEncryptionKey as string,
			ownerAddress,
			driveId: paramDriveId,
			walletSignature
		});
		return new VersionedDriveKey(Buffer.from(argonKey), driveSignatureType, DRIVE_KEY_ARGON2ID_V1);
	}

	const info: string = utf8.encode(dataEncryptionKey as string);
	const driveKey: Buffer = hkdf(Buffer.from(walletSignature), keyByteLength, { info, hash: keyHash });
	return new VersionedDriveKey(driveKey, driveSignatureType);
}

// Derive a key from the user's Drive Key and the File Id
export async function deriveFileKey(fileId: string, driveKey: DriveKey): Promise<FileKey> {
	const info: Buffer = Buffer.from(parse(fileId) as Uint8Array);
	const fileKey: Buffer = hkdf(driveKey.keyData, keyByteLength, { info, hash: keyHash });
	return new EntityKey(fileKey);
}

// New ArFS Drive decryption function, using ArDrive KDF and AES-256-GCM
export async function driveEncrypt(driveKey: DriveKey, data: Buffer): Promise<ArFSEncryptedData> {
	const iv: Buffer = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv(algo, driveKey.keyData, iv, { authTagLength });
	const encryptedDriveBuffer: Buffer = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
	const encryptedDrive: ArFSEncryptedData = {
		cipher: 'AES256-GCM',
		cipherIV: iv.toString('base64'),
		data: encryptedDriveBuffer
	};
	return encryptedDrive;
}

// New ArFS File encryption function using a buffer and using ArDrive KDF with AES-256-GCM
export async function fileEncrypt(fileKey: FileKey, data: Buffer): Promise<ArFSEncryptedData> {
	const iv: Buffer = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv(algo, fileKey.keyData, iv, { authTagLength });
	const encryptedBuffer: Buffer = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
	const encryptedFile: ArFSEncryptedData = {
		cipher: 'AES256-GCM',
		cipherIV: iv.toString('base64'),
		data: encryptedBuffer
	};
	return encryptedFile;
}

// New ArFS File encryption function using a file path to get a file buffer and encrypt and using ArDrive KDF with AES-256-GCM
export async function getFileAndEncrypt(fileKey: FileKey, filePath: string): Promise<ArFSEncryptedData> {
	const data = fs.readFileSync(filePath);
	const iv: Buffer = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv(algo, fileKey.keyData, iv, { authTagLength });
	const encryptedBuffer: Buffer = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
	const encryptedFile: ArFSEncryptedData = {
		cipher: 'AES256-GCM',
		cipherIV: iv.toString('base64'),
		data: encryptedBuffer
	};
	return encryptedFile;
}

/**
 * Refuses a drive entity whose `Cipher` tag is not AES256-GCM, before any password is tried: such an entity
 * can't open under any key, and the failure must not read as a wrong password. Absent or empty is legacy GCM.
 *
 * @throws {EntityDecryptionError} naming the cipher
 */
export function assertDriveCipher(cipher: string | undefined): void {
	if (cipher && cipher !== CIPHER_AES_256_GCM) {
		throw new EntityDecryptionError(cipher, 'drive');
	}
}

/**
 * Decrypts data under a drive key: drive entities, and the drive signature. AES256-GCM only: no client has
 * written either with CTR, and accepting a CTR tag here let a gateway switch off the check that tells a
 * right password from a wrong one. Throws {@link EntityDecryptionError} for a CTR tag or a failed tag.
 */
export async function driveDecrypt(
	cipherIV: string,
	driveKey: DriveKey,
	data: Buffer,
	cipher: string = CIPHER_AES_256_GCM
): Promise<Buffer> {
	return decryptEntityBuffer(cipherIV, driveKey.keyData, data, cipher, 'drive', false);
}

/**
 * Decrypts data under a file key, or folder metadata under a drive key. AES256-GCM, or AES256-CTR with a
 * 12-byte IV, which ArDrive web 2.15 to 2.19 wrote for some file and folder metadata in 2023 and writes
 * for large file data. CTR has no authentication tag: a wrong key gives garbage, so metadata callers
 * check the result with {@link parseEntityJson}. Throws {@link EntityDecryptionError} on a failure.
 */
export async function fileDecrypt(
	cipherIV: string,
	fileKey: FileKey,
	data: Buffer,
	cipher: string = CIPHER_AES_256_GCM
): Promise<Buffer> {
	return decryptEntityBuffer(cipherIV, fileKey.keyData, data, cipher, 'file', true);
}

// gets hash of a file using SHA512
export async function checksumFile(path: string): Promise<string> {
	const hash = crypto.createHash('sha512');
	const file = fs.createReadStream(path, { encoding: 'base64' });
	return new Promise((resolve, reject) => {
		file.on('error', (err) => {
			file.close();
			reject(err);
		});
		file.on('data', function (chunk) {
			hash.update(chunk);
		});
		file.on('close', () => {
			resolve(hash.digest('hex'));
		});
	});
}

// Used to encrypt data going into sqlitedb, like arweave private key
export async function encryptText(
	text: crypto.BinaryLike,
	password: string
): Promise<{ iv: string; encryptedText: string }> {
	try {
		const initVect = crypto.randomBytes(16);
		const CIPHER_KEY = getTextCipherKey(password);
		const cipher = crypto.createCipheriv('aes-256-cbc', CIPHER_KEY, initVect);
		let encryptedText = cipher.update(text.toString());
		encryptedText = Buffer.concat([encryptedText, cipher.final()]);
		return {
			iv: initVect.toString('hex'),
			encryptedText: encryptedText.toString('hex')
		};
	} catch (err) {
		console.log(err);
		return {
			iv: 'Error',
			encryptedText: 'Error'
		};
	}
}

// Used to decrypt data going into sqlitedb, like arweave private key
export async function decryptText(
	text: {
		iv: { toString: () => string };
		encryptedText: { toString: () => string };
	},
	password: string
): Promise<string> {
	try {
		const iv = Buffer.from(text.iv.toString(), 'hex');
		const encryptedText = Buffer.from(text.encryptedText.toString(), 'hex');
		const cipherKey = getTextCipherKey(password);
		const decipher = crypto.createDecipheriv('aes-256-cbc', cipherKey, iv);
		let decrypted = decipher.update(encryptedText);
		decrypted = Buffer.concat([decrypted, decipher.final()]);
		return decrypted.toString();
	} catch (err) {
		// console.log(err);
		return 'ERROR';
	}
}

// Used to encrypt data stored in SQLite DB
function getTextCipherKey(password: crypto.BinaryLike): Buffer {
	const hash = crypto.createHash('sha256');
	hash.update(password);
	const KEY = hash.digest();
	return KEY;
}
