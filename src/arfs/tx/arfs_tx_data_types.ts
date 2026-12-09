import { driveEncrypt, fileEncrypt, deriveFileKey } from '../../utils/crypto';
import { b64u, driveKeyIdOf } from '../drive_key_versions';
import {
	ArweaveAddress,
	CipherIV,
	DataContentType,
	FileID,
	FileKey,
	FolderID,
	ByteCount,
	TransactionID,
	UnixTime,
	ArFSEncryptedData,
	CipherType,
	DriveAuthMode,
	EntityMetaDataTransactionData,
	CustomMetaDataJsonFields,
	assertCustomMetaDataJsonFields,
	DriveKey,
	DriveSignatureType
} from '../../types';
import { getDriveKeyDerivation, getDriveSignatureType } from '../../types/entity_key';
import { DriveMetaDataTransactionData } from '../arfs_builders/arfs_drive_builders';
import { FileMetaDataTransactionData } from '../arfs_builders/arfs_file_builders';

/** Base class of an ArFS MetaData Tx's Data JSON */
export abstract class ArFSObjectTransactionData {
	public abstract asTransactionData(): string | Buffer;

	public sizeOf(): ByteCount {
		return new ByteCount(this.asTransactionData().length);
	}

	protected static parseCustomDataJsonFields(
		baseDataJson: EntityMetaDataTransactionData,
		dataJsonCustomMetaData: CustomMetaDataJsonFields
	): EntityMetaDataTransactionData {
		assertCustomMetaDataJsonFields(dataJsonCustomMetaData);
		const fullDataJson = Object.assign({}, baseDataJson);

		for (const [name, jsonSerializable] of Object.entries(dataJsonCustomMetaData)) {
			this.assertProtectedDataJsonField(name);

			const prevValue = fullDataJson[name];
			let newValue = jsonSerializable;

			if (prevValue !== undefined) {
				if (Array.isArray(prevValue)) {
					newValue = [...prevValue, jsonSerializable];
				} else {
					newValue = [prevValue, jsonSerializable];
				}
			}

			Object.assign(fullDataJson, { [name]: newValue });
		}

		return fullDataJson;
	}

	protected static assertProtectedDataJsonField(tagName: string): void {
		if (this.protectedDataJsonFields.includes(tagName)) {
			throw Error(`Provided data JSON custom metadata conflicts with an ArFS protected field name: ${tagName}`);
		}
	}

	protected static get protectedDataJsonFields(): string[] {
		return ['name'];
	}
}

export abstract class ArFSDriveTransactionData extends ArFSObjectTransactionData {
	protected static get protectedDataJsonFields(): string[] {
		const dataJsonFields = super.protectedDataJsonFields;

		dataJsonFields.push('rootFolderId');

		return dataJsonFields;
	}
}

export class ArFSPublicDriveTransactionData extends ArFSDriveTransactionData {
	private baseDataJson: DriveMetaDataTransactionData;
	private fullDataJson: EntityMetaDataTransactionData;

	constructor(
		private readonly name: string,
		private readonly rootFolderId: FolderID,
		protected readonly dataJsonCustomMetaData: CustomMetaDataJsonFields = {}
	) {
		super();

		this.baseDataJson = {
			name: this.name,
			rootFolderId: `${this.rootFolderId}`
		};

		this.fullDataJson = ArFSPublicDriveTransactionData.parseCustomDataJsonFields(
			this.baseDataJson,
			this.dataJsonCustomMetaData
		);
	}

	public asTransactionData(): string {
		return JSON.stringify(this.fullDataJson);
	}
}

export class ArFSPrivateDriveTransactionData extends ArFSDriveTransactionData {
	readonly driveSignatureType: DriveSignatureType;
	/** The `Drive-Key-Derivation` tag value, when the drive key is not the original HKDF one */
	readonly driveKeyDerivation?: string;
	private constructor(
		readonly cipher: CipherType,
		readonly cipherIV: CipherIV,
		readonly encryptedDriveData: Buffer,
		readonly driveKey: DriveKey,
		readonly driveAuthMode: DriveAuthMode = 'password'
	) {
		super();
		this.driveSignatureType = getDriveSignatureType(driveKey);
		this.driveKeyDerivation = getDriveKeyDerivation(driveKey);
	}

	static async from(
		name: string,
		rootFolderId: FolderID,
		driveKey: DriveKey,
		dataJsonCustomMetaData: CustomMetaDataJsonFields = {}
	): Promise<ArFSPrivateDriveTransactionData> {
		const baseDataJson = {
			name: name,
			rootFolderId: `${rootFolderId}`
		};
		const fullDataJson = ArFSPrivateDriveTransactionData.parseCustomDataJsonFields(
			baseDataJson,
			dataJsonCustomMetaData
		);

		const { cipher, cipherIV, data } = await driveEncrypt(driveKey, Buffer.from(JSON.stringify(fullDataJson)));

		return new ArFSPrivateDriveTransactionData(cipher, cipherIV, data, driveKey, 'password');
	}

	asTransactionData(): Buffer {
		return this.encryptedDriveData;
	}
}

export abstract class ArFSFolderTransactionData extends ArFSObjectTransactionData {
	protected static get protectedDataJsonFields(): string[] {
		const dataJsonFields = super.protectedDataJsonFields;

		// `isHidden` is a first-class metadata field (mirrors ardrive-web); reserve its name from custom metadata
		dataJsonFields.push('isHidden');

		return dataJsonFields;
	}
}

export class ArFSPublicFolderTransactionData extends ArFSFolderTransactionData {
	private baseDataJson: { name: string; isHidden?: boolean };
	private fullDataJson: EntityMetaDataTransactionData;

	constructor(
		private readonly name: string,
		protected readonly dataJsonCustomMetaData: CustomMetaDataJsonFields = {},
		// Only serialized when explicitly set (mirrors ardrive-web's includeIfNull:false),
		// so ordinary renames never start emitting an `isHidden` field.
		private readonly isHidden?: boolean
	) {
		super();

		this.baseDataJson = {
			name: this.name
		};
		if (this.isHidden !== undefined) {
			this.baseDataJson.isHidden = this.isHidden;
		}

		this.fullDataJson = ArFSPublicFolderTransactionData.parseCustomDataJsonFields(
			this.baseDataJson,
			this.dataJsonCustomMetaData
		);
	}

	asTransactionData(): string {
		return JSON.stringify(this.fullDataJson);
	}
}

export class ArFSPrivateFolderTransactionData extends ArFSFolderTransactionData {
	private constructor(
		readonly name: string,
		readonly cipher: CipherType,
		readonly cipherIV: CipherIV,
		readonly encryptedFolderData: Buffer,
		readonly driveKey: DriveKey
	) {
		super();
	}

	static async from(
		name: string,
		driveKey: DriveKey,
		dataJsonCustomMetaData: CustomMetaDataJsonFields = {},
		// Only serialized when explicitly set (mirrors ardrive-web's includeIfNull:false)
		isHidden?: boolean
	): Promise<ArFSPrivateFolderTransactionData> {
		const baseDataJson: { name: string; isHidden?: boolean } = {
			name: name
		};
		if (isHidden !== undefined) {
			baseDataJson.isHidden = isHidden;
		}
		const fullDataJson = ArFSPrivateFolderTransactionData.parseCustomDataJsonFields(
			baseDataJson,
			dataJsonCustomMetaData
		);

		const { cipher, cipherIV, data }: ArFSEncryptedData = await fileEncrypt(
			driveKey,
			Buffer.from(JSON.stringify(fullDataJson))
		);
		return new ArFSPrivateFolderTransactionData(name, cipher, cipherIV, data, driveKey);
	}

	asTransactionData(): Buffer {
		return this.encryptedFolderData;
	}
}

export abstract class ArFSFileMetadataTransactionData extends ArFSObjectTransactionData {
	protected static get protectedDataJsonFields(): string[] {
		const dataJsonFields = super.protectedDataJsonFields;

		dataJsonFields.push('size');
		dataJsonFields.push('lastModifiedDate');
		dataJsonFields.push('dataTxId');
		dataJsonFields.push('dataContentType');
		// `isHidden` is a first-class metadata field (mirrors ardrive-web); reserve its name from custom metadata
		dataJsonFields.push('isHidden');

		return dataJsonFields;
	}
}

export class ArFSPublicFileMetadataTransactionData extends ArFSFileMetadataTransactionData {
	private baseDataJson: FileMetaDataTransactionData & { isHidden?: boolean };
	private fullDataJson: EntityMetaDataTransactionData;

	constructor(
		private readonly name: string,
		private readonly size: ByteCount,
		private readonly lastModifiedDate: UnixTime,
		private readonly dataTxId: TransactionID,
		private readonly dataContentType: DataContentType,
		private readonly dataJsonCustomMetaData: CustomMetaDataJsonFields = {},
		// Only serialized when explicitly set (mirrors ardrive-web's includeIfNull:false),
		// so ordinary renames never start emitting an `isHidden` field.
		private readonly isHidden?: boolean
	) {
		super();

		this.baseDataJson = {
			name: this.name,
			size: +this.size,
			lastModifiedDate: +this.lastModifiedDate,
			dataTxId: `${this.dataTxId}`,
			dataContentType: this.dataContentType
		};
		if (this.isHidden !== undefined) {
			this.baseDataJson.isHidden = this.isHidden;
		}

		this.fullDataJson = ArFSPublicFileMetadataTransactionData.parseCustomDataJsonFields(
			this.baseDataJson,
			this.dataJsonCustomMetaData
		);
	}

	asTransactionData(): string {
		return JSON.stringify(this.fullDataJson);
	}
}

/**
 * Data JSON for a PUBLIC file *pin*.
 *
 * A pin is an ArFS file-metadata entity whose `dataTxId` points at an EXISTING data
 * transaction — no data bytes are re-uploaded. This mirrors ardrive-web's pin JSON
 * (`file_entity.g.dart`): on top of the standard public-file fields it emits the
 * recognition key `pinnedDataOwner` (the owner address of the SOURCE data tx) plus an
 * explicit `thumbnail: null` and `assignedNames: null`.
 *
 * The key ORDER below is byte-significant: ardrive-web recognizes a pin by
 * `pinnedDataOwner != null` in this JSON (NOT by the tags), so this field must be
 * present and camelCase, and the serialized shape must match the interop contract
 * (see docs/product/PINNING-PLAN-2026-07-19.md §0.2). `lastModifiedDate` is in
 * MILLISECONDS (minted fresh at pin time), while the `Unix-Time` *tag* is in seconds.
 */
export class ArFSPublicFilePinMetadataTransactionData extends ArFSFileMetadataTransactionData {
	private readonly fullDataJson: EntityMetaDataTransactionData;

	constructor(
		private readonly name: string,
		private readonly size: ByteCount,
		private readonly lastModifiedDate: UnixTime,
		private readonly dataTxId: TransactionID,
		private readonly dataContentType: DataContentType,
		private readonly pinnedDataOwner: ArweaveAddress
	) {
		super();

		// Insertion order matches ardrive-web's serialized pin JSON exactly (PINNING-PLAN §0.2).
		// JSON.stringify preserves string-key insertion order, so this reproduces the on-chain bytes.
		this.fullDataJson = {
			name: this.name,
			size: +this.size,
			lastModifiedDate: +this.lastModifiedDate,
			dataTxId: `${this.dataTxId}`,
			dataContentType: this.dataContentType,
			pinnedDataOwner: `${this.pinnedDataOwner}`,
			thumbnail: null,
			assignedNames: null
		};
	}

	asTransactionData(): string {
		return JSON.stringify(this.fullDataJson);
	}
}

export class ArFSPrivateFileMetadataTransactionData extends ArFSFileMetadataTransactionData {
	private constructor(
		readonly cipher: CipherType,
		readonly cipherIV: CipherIV,
		readonly encryptedFileMetadata: Buffer,
		readonly fileKey: FileKey,
		readonly driveAuthMode: DriveAuthMode = 'password',
		/** The `Drive-Key-Id` of the drive key the metadata is encrypted with, none for the original */
		readonly driveKeyId?: string
	) {
		super();
	}

	static async from(
		name: string,
		size: ByteCount,
		lastModifiedDate: UnixTime,
		dataTxId: TransactionID,
		dataContentType: DataContentType,
		fileId: FileID,
		driveKey: DriveKey,
		dataJsonCustomMetaData: CustomMetaDataJsonFields = {},
		// Only serialized when explicitly set (mirrors ardrive-web's includeIfNull:false)
		isHidden?: boolean,
		/**
		 * The file key the file's data was encrypted with, on an edit that keeps the data. When it is not the
		 * key the metadata is now encrypted with (the drive's password changed since), it is written as `dataKey`.
		 */
		dataFileKey?: FileKey
	): Promise<ArFSPrivateFileMetadataTransactionData> {
		const baseDataJson: {
			name: string;
			size: number;
			lastModifiedDate: number;
			dataTxId: string;
			dataContentType: DataContentType;
			isHidden?: boolean;
		} = {
			name: name,
			size: +size,
			lastModifiedDate: +lastModifiedDate,
			dataTxId: `${dataTxId}`,
			dataContentType: dataContentType
		};
		if (isHidden !== undefined) {
			baseDataJson.isHidden = isHidden;
		}
		const fullDataJson = ArFSPrivateFileMetadataTransactionData.parseCustomDataJsonFields(
			baseDataJson,
			dataJsonCustomMetaData
		);

		const fileKey: FileKey = await deriveFileKey(`${fileId}`, driveKey);
		// After the custom fields: a dataKey there is never trusted, only the one known here.
		delete (fullDataJson as Record<string, unknown>).dataKey;
		if (dataFileKey && !dataFileKey.keyData.equals(fileKey.keyData)) {
			(fullDataJson as Record<string, unknown>).dataKey = b64u(dataFileKey.keyData);
		}
		const { cipher, cipherIV, data }: ArFSEncryptedData = await fileEncrypt(
			fileKey,
			Buffer.from(JSON.stringify(fullDataJson))
		);
		return new ArFSPrivateFileMetadataTransactionData(
			cipher,
			cipherIV,
			data,
			fileKey,
			'password',
			driveKeyIdOf(driveKey)
		);
	}

	asTransactionData(): Buffer {
		return this.encryptedFileMetadata;
	}
}

export abstract class ArFSFileDataTransactionData extends ArFSObjectTransactionData {}
export class ArFSPublicFileDataTransactionData extends ArFSFileDataTransactionData {
	constructor(private readonly fileData: Buffer) {
		super();
	}

	asTransactionData(): Buffer {
		return this.fileData;
	}
}

export class ArFSPrivateFileDataTransactionData extends ArFSFileDataTransactionData {
	private constructor(
		readonly cipher: CipherType,
		readonly cipherIV: CipherIV,
		readonly encryptedFileData: Buffer,
		readonly driveAuthMode: DriveAuthMode = 'password',
		/** The `Drive-Key-Id` of the drive key the data is encrypted with, none for the original */
		readonly driveKeyId?: string
	) {
		super();
	}

	static async from(
		fileData: Buffer,
		fileId: FileID,
		driveKey: DriveKey
	): Promise<ArFSPrivateFileDataTransactionData> {
		const fileKey: FileKey = await deriveFileKey(`${fileId}`, driveKey);
		const { cipher, cipherIV, data }: ArFSEncryptedData = await fileEncrypt(fileKey, fileData);
		return new ArFSPrivateFileDataTransactionData(cipher, cipherIV, data, 'password', driveKeyIdOf(driveKey));
	}

	asTransactionData(): string | Buffer {
		return this.encryptedFileData;
	}
}
