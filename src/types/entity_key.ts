import { urlEncodeHashKey } from '../utils/common_browser';
import { DriveSignatureType } from './types';

export class EntityKey {
	constructor(readonly keyData: Buffer) {
		if (!Buffer.isBuffer(keyData)) {
			throw new Error(`The argument must be of type Buffer, got ${typeof keyData}`);
		}
	}

	toString(): string {
		return urlEncodeHashKey(this.keyData);
	}

	toJSON(): string {
		return this.toString();
	}
}

// Definition for DriveKey placed here as moving to a separate file
// caused issues with circular dependencies
export type DriveKey = EntityKey;

// New signature-aware drive key class for v2 functionality
export class VersionedDriveKey extends EntityKey {
	readonly driveSignatureType: DriveSignatureType;
	/**
	 * How the key was made when it is not the original HKDF derivation, i.e. `argon2id-v1` (ArFS 0.16).
	 * It is written as the `Drive-Key-Derivation` tag on the drive entity, so a drive keeps the tag
	 * through renames and any other update made with this key.
	 */
	readonly driveKeyDerivation?: string;

	constructor(
		keyData: Buffer,
		driveSignatureType: DriveSignatureType = DriveSignatureType.v1,
		driveKeyDerivation?: string
	) {
		super(keyData);
		this.driveSignatureType = driveSignatureType;
		this.driveKeyDerivation = driveKeyDerivation;
	}

	/** The same key marked with another derivation. A subclass that carries more than the bytes overrides it. */
	withDriveKeyDerivation(derivation: string): VersionedDriveKey {
		return new VersionedDriveKey(this.keyData, this.driveSignatureType, derivation);
	}

	// Helper method to check if this is a v2 signed drive key
	isV2(): boolean {
		return this.driveSignatureType === DriveSignatureType.v2;
	}

	// Helper method to check if this is a v1 drive key
	isV1(): boolean {
		return this.driveSignatureType === DriveSignatureType.v1;
	}
}

// Utility functions to work with drive keys
export function isVersionedDriveKey(key: DriveKey | VersionedDriveKey): key is VersionedDriveKey {
	return key instanceof VersionedDriveKey;
}

export function getDriveSignatureType(key: DriveKey | VersionedDriveKey): DriveSignatureType {
	if (isVersionedDriveKey(key)) {
		return key.driveSignatureType;
	}
	return DriveSignatureType.v1;
}

export function getDriveKeyDerivation(key: DriveKey | VersionedDriveKey): string | undefined {
	return isVersionedDriveKey(key) ? key.driveKeyDerivation : undefined;
}

/** The same key bytes, marked with the way they were derived (so the drive entity carries the right tag) */
export function withDriveKeyDerivation(key: DriveKey | VersionedDriveKey, derivation?: string): DriveKey {
	if (!derivation || getDriveKeyDerivation(key) === derivation) {
		return key;
	}
	if (isVersionedDriveKey(key)) {
		return key.withDriveKeyDerivation(derivation);
	}
	return new VersionedDriveKey(key.keyData, getDriveSignatureType(key), derivation);
}

export function createDriveKey(keyData: Buffer, signatureType?: DriveSignatureType): DriveKey | VersionedDriveKey {
	if (signatureType === undefined || signatureType === DriveSignatureType.v1) {
		return new EntityKey(keyData);
	}
	return new VersionedDriveKey(keyData, signatureType);
}
