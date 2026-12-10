import {
	ArFSDriveTransactionData,
	ArFSFileDataTransactionData,
	ArFSFileMetadataTransactionData,
	ArFSFolderTransactionData,
	ArFSObjectTransactionData,
	ArFSPrivateDriveTransactionData,
	ArFSPrivateFileDataTransactionData,
	ArFSPrivateFileMetadataTransactionData,
	ArFSPrivateFolderTransactionData,
	ArFSPublicDriveTransactionData,
	ArFSPublicFileDataTransactionData,
	ArFSPublicFileMetadataTransactionData,
	ArFSPublicFilePinMetadataTransactionData,
	ArFSPublicFolderTransactionData
} from './arfs_tx_data_types';
import {
	ArweaveAddress,
	ByteCount,
	DataContentType,
	DriveID,
	FileID,
	FolderID,
	JSON_CONTENT_TYPE,
	PRIVATE_CONTENT_TYPE,
	UnixTime,
	ContentType,
	DrivePrivacy,
	GQLTagInterface,
	EntityType,
	TransactionID,
	CustomMetaDataGqlTags
} from '../../types';
import { ArFSDataToUpload } from '../arfs_file_wrapper';
import { WithDriveKey } from '../arfs_entity_result_factory';
import { DRIVE_KEY_DERIVATION_TAG } from '../../utils/drive_key_argon2id';
import { DRIVE_KEY_ID_TAG, driveKeyIdOf } from '../drive_key_versions';

export abstract class ArFSObjectMetadataPrototype {
	public abstract readonly objectData: ArFSObjectTransactionData;

	protected abstract readonly protectedTags: GQLTagInterface[];

	constructor(protected readonly customMetaDataTags: CustomMetaDataGqlTags) {}

	public get gqlTags(): GQLTagInterface[] {
		const tags = this.parseCustomGqlTags(this.customMetaDataTags);

		for (const tag of this.protectedTags) {
			tags.push(tag);
		}

		return tags;
	}

	private parseCustomGqlTags(customMetaDataGqlTagInterface: CustomMetaDataGqlTags): GQLTagInterface[] {
		const tagsAsArray = Object.entries(customMetaDataGqlTagInterface);

		const tags: GQLTagInterface[] = [];
		for (const [name, values] of tagsAsArray) {
			if (typeof values === 'string') {
				tags.push({ name, value: values });
			} else {
				for (const value of values) {
					// Push each unique value as its own tag
					tags.push({ name, value });
				}
			}
		}

		this.assertProtectedTags(tags);
		return tags;
	}

	// Implementation should throw if any protected tags are identified
	public assertProtectedTags(tags: GQLTagInterface[]): void {
		const protectedTags = this.protectedTags.map((t) => t.name);

		tags.forEach((tag) => {
			if (protectedTags.includes(tag.name)) {
				throw new Error(`Tag ${tag.name} is protected and cannot be used in this context!`);
			}
		});
	}
}

export abstract class ArFSEntityMetaDataPrototype extends ArFSObjectMetadataPrototype {
	readonly unixTime: UnixTime;
	abstract readonly contentType: ContentType;
	abstract readonly entityType: EntityType;
	abstract readonly driveId: DriveID;

	constructor(protected readonly customMetaDataTags: CustomMetaDataGqlTags) {
		super(customMetaDataTags);

		// Get the current time so the app can display the "created" data later on
		// Unix-Time tag expects "seconds since unix epoch" per ArFS spec
		this.unixTime = new UnixTime(Math.floor(Date.now() / 1000));
	}

	protected get protectedTags(): GQLTagInterface[] {
		return [
			{ name: 'Content-Type', value: this.contentType },
			{ name: 'Entity-Type', value: this.entityType },
			{ name: 'Unix-Time', value: `${this.unixTime}` },
			{ name: 'Drive-Id', value: `${this.driveId}` }
		];
	}
}

export abstract class ArFSDriveMetaDataPrototype extends ArFSEntityMetaDataPrototype {
	abstract driveId: DriveID;
	abstract objectData: ArFSDriveTransactionData;
	abstract readonly privacy: DrivePrivacy;
	readonly entityType: EntityType = 'drive';

	protected get protectedTags(): GQLTagInterface[] {
		const tags = super.protectedTags;

		tags.push({ name: 'Drive-Privacy', value: this.privacy });

		return tags;
	}
}

export class ArFSPublicDriveMetaDataPrototype extends ArFSDriveMetaDataPrototype {
	readonly privacy: DrivePrivacy = 'public';
	readonly contentType: ContentType = JSON_CONTENT_TYPE;

	constructor(
		readonly objectData: ArFSPublicDriveTransactionData,
		readonly driveId: DriveID,
		public readonly customMetaDataTags = {}
	) {
		super(customMetaDataTags);
	}
}

export class ArFSPrivateDriveMetaDataPrototype extends ArFSDriveMetaDataPrototype {
	readonly privacy: DrivePrivacy = 'private';
	readonly contentType: ContentType = PRIVATE_CONTENT_TYPE;

	constructor(
		readonly driveId: DriveID,
		readonly objectData: ArFSPrivateDriveTransactionData,
		public readonly customMetaDataTags = {}
	) {
		super(customMetaDataTags);
	}

	protected get protectedTags(): GQLTagInterface[] {
		const tags = super.protectedTags;

		for (const tag of [
			{ name: 'Cipher', value: this.objectData.cipher },
			{ name: 'Cipher-IV', value: this.objectData.cipherIV },
			{ name: 'Drive-Auth-Mode', value: this.objectData.driveAuthMode },
			{ name: 'Signature-Type', value: this.objectData.driveSignatureType.toString() }
		]) {
			tags.push(tag);
		}

		if (this.objectData.driveKeyDerivation) {
			tags.push({ name: DRIVE_KEY_DERIVATION_TAG, value: this.objectData.driveKeyDerivation });
		}
		pushDriveKeyId(tags, driveKeyIdOf(this.objectData.driveKey));

		return tags;
	}
}

export abstract class ArFSFolderMetaDataPrototype extends ArFSEntityMetaDataPrototype {
	abstract driveId: DriveID;
	abstract folderId: FolderID;
	abstract objectData: ArFSFolderTransactionData;
	abstract parentFolderId?: FolderID;
	abstract readonly contentType: ContentType;
	readonly entityType: EntityType = 'folder';

	protected get protectedTags(): GQLTagInterface[] {
		const tags = super.protectedTags;

		tags.push({ name: 'Folder-Id', value: `${this.folderId}` });

		if (this.parentFolderId) {
			// Root folder transactions do not have Parent-Folder-Id
			tags.push({ name: 'Parent-Folder-Id', value: `${this.parentFolderId}` });
		}

		return tags;
	}
}

export class ArFSPublicFolderMetaDataPrototype extends ArFSFolderMetaDataPrototype {
	readonly contentType: ContentType = JSON_CONTENT_TYPE;

	constructor(
		readonly objectData: ArFSPublicFolderTransactionData,
		readonly driveId: DriveID,
		readonly folderId: FolderID,
		readonly parentFolderId?: FolderID,
		public readonly customMetaDataTags: CustomMetaDataGqlTags = {}
	) {
		super(customMetaDataTags);
	}
}

export class ArFSPrivateFolderMetaDataPrototype extends ArFSFolderMetaDataPrototype {
	readonly privacy: DrivePrivacy = 'private';
	readonly contentType: ContentType = PRIVATE_CONTENT_TYPE;

	constructor(
		readonly driveId: DriveID,
		readonly folderId: FolderID,
		readonly objectData: ArFSPrivateFolderTransactionData,
		readonly parentFolderId?: FolderID,
		public readonly customMetaDataTags: CustomMetaDataGqlTags = {}
	) {
		super(customMetaDataTags);
	}

	protected get protectedTags(): GQLTagInterface[] {
		const tags = super.protectedTags;

		for (const tag of [
			{ name: 'Cipher', value: this.objectData.cipher },
			{ name: 'Cipher-IV', value: this.objectData.cipherIV }
		]) {
			tags.push(tag);
		}
		pushDriveKeyId(tags, driveKeyIdOf(this.objectData.driveKey));

		return tags;
	}
}

export abstract class ArFSFileMetaDataPrototype extends ArFSEntityMetaDataPrototype {
	abstract driveId: DriveID;
	abstract fileId: FileID;
	abstract objectData: ArFSFileMetadataTransactionData;
	abstract parentFolderId: FolderID;
	abstract contentType: ContentType;
	readonly entityType: EntityType = 'file';

	protected get protectedTags(): GQLTagInterface[] {
		const tags = super.protectedTags;

		for (const tag of [
			{ name: 'File-Id', value: `${this.fileId}` },
			{ name: 'Parent-Folder-Id', value: `${this.parentFolderId}` }
		]) {
			tags.push(tag);
		}

		return tags;
	}
}

export interface ArFSPublicFileMetaDataPrototypeFromFileParams {
	wrappedFile: ArFSDataToUpload;
	dataTxId: TransactionID;
	driveId: DriveID;
	fileId: FileID;
	parentFolderId: FolderID;
}

export class ArFSPublicFileMetaDataPrototype extends ArFSFileMetaDataPrototype {
	readonly contentType: ContentType = JSON_CONTENT_TYPE;

	constructor(
		readonly objectData: ArFSPublicFileMetadataTransactionData,
		readonly driveId: DriveID,
		readonly fileId: FileID,
		readonly parentFolderId: FolderID,
		readonly customMetaDataTags: CustomMetaDataGqlTags = {}
	) {
		super(customMetaDataTags);
	}

	public static fromFile({
		wrappedFile,
		dataTxId,
		parentFolderId,
		fileId,
		driveId
	}: ArFSPublicFileMetaDataPrototypeFromFileParams): ArFSPublicFileMetaDataPrototype {
		const { fileSize, dataContentType, lastModifiedDateMS } = wrappedFile.gatherFileInfo();
		return new ArFSPublicFileMetaDataPrototype(
			new ArFSPublicFileMetadataTransactionData(
				wrappedFile.destinationBaseName,
				fileSize,
				lastModifiedDateMS,
				dataTxId,
				dataContentType,
				wrappedFile.customMetaData?.metaDataJson
			),
			driveId,
			fileId,
			parentFolderId,
			wrappedFile.customMetaData?.metaDataGqlTags
		);
	}
}

export interface ArFSPublicFilePinMetaDataPrototypeParams {
	/** The EXISTING data tx being pinned (reused; no bytes uploaded). */
	dataTxId: TransactionID;
	/** Owner address of the SOURCE data tx — the pin recognition key (PINNING-PLAN §0.3). */
	pinnedDataOwner: ArweaveAddress;
	/** Byte size of the source data (from GQL `data.size`). */
	size: ByteCount;
	/** Content type of the source data (from GQL `data.type`, or a fallback). */
	dataContentType: DataContentType;
	pinnedFileName: string;
	/** Minted fresh at pin time, in MILLISECONDS (mirrors ardrive-web). */
	lastModifiedDate: UnixTime;
	driveId: DriveID;
	/** Freshly minted file id — never the source's. */
	fileId: FileID;
	parentFolderId: FolderID;
}

/**
 * Prototype for a PUBLIC file *pin*. Identical to a public file-metadata entity except
 * that it appends the two pin-specific tags — `ArFS-Pin=true` and `Pinned-Data-Tx` — as
 * first-class *protected* tags (they are not in the base file protected set, so this is
 * purely additive). Matches ardrive-web's on-chain tag set (PINNING-PLAN §0.1). Public
 * only: a private destination would encrypt the metadata JSON and omit these tags.
 */
export class ArFSPublicFilePinMetaDataPrototype extends ArFSFileMetaDataPrototype {
	readonly contentType: ContentType = JSON_CONTENT_TYPE;

	constructor(
		readonly objectData: ArFSPublicFilePinMetadataTransactionData,
		readonly driveId: DriveID,
		readonly fileId: FileID,
		readonly parentFolderId: FolderID,
		private readonly pinnedDataTxId: TransactionID,
		readonly customMetaDataTags: CustomMetaDataGqlTags = {}
	) {
		super(customMetaDataTags);
	}

	protected get protectedTags(): GQLTagInterface[] {
		const tags = super.protectedTags;

		// Appended last, mirroring ardrive-web (pin_file_bloc.dart:325/329). Public only.
		tags.push({ name: 'ArFS-Pin', value: 'true' });
		tags.push({ name: 'Pinned-Data-Tx', value: `${this.pinnedDataTxId}` });

		return tags;
	}

	public static fromPin({
		dataTxId,
		pinnedDataOwner,
		size,
		dataContentType,
		pinnedFileName,
		lastModifiedDate,
		driveId,
		fileId,
		parentFolderId
	}: ArFSPublicFilePinMetaDataPrototypeParams): ArFSPublicFilePinMetaDataPrototype {
		return new ArFSPublicFilePinMetaDataPrototype(
			new ArFSPublicFilePinMetadataTransactionData(
				pinnedFileName,
				size,
				lastModifiedDate,
				dataTxId,
				dataContentType,
				pinnedDataOwner
			),
			driveId,
			fileId,
			parentFolderId,
			dataTxId
		);
	}
}

export type ArFSPrivateFileMetaDataPrototypeFromFileParams = ArFSPublicFileMetaDataPrototypeFromFileParams &
	WithDriveKey;

export class ArFSPrivateFileMetaDataPrototype extends ArFSFileMetaDataPrototype {
	readonly contentType: ContentType = PRIVATE_CONTENT_TYPE;

	constructor(
		readonly objectData: ArFSPrivateFileMetadataTransactionData,
		readonly driveId: DriveID,
		readonly fileId: FileID,
		readonly parentFolderId: FolderID,
		readonly customMetaDataTags: CustomMetaDataGqlTags = {}
	) {
		super(customMetaDataTags);
	}

	protected get protectedTags(): GQLTagInterface[] {
		const tags = super.protectedTags;

		for (const tag of [
			{ name: 'Cipher', value: this.objectData.cipher },
			{ name: 'Cipher-IV', value: this.objectData.cipherIV }
		]) {
			tags.push(tag);
		}
		pushDriveKeyId(tags, this.objectData.driveKeyId);

		return tags;
	}

	public static async fromFile({
		wrappedFile,
		dataTxId,
		parentFolderId,
		fileId,
		driveId,
		driveKey
	}: ArFSPrivateFileMetaDataPrototypeFromFileParams): Promise<ArFSPrivateFileMetaDataPrototype> {
		const { fileSize, dataContentType, lastModifiedDateMS } = wrappedFile.gatherFileInfo();

		return new ArFSPrivateFileMetaDataPrototype(
			await ArFSPrivateFileMetadataTransactionData.from(
				wrappedFile.destinationBaseName,
				fileSize,
				lastModifiedDateMS,
				dataTxId,
				dataContentType,
				fileId,
				driveKey,
				wrappedFile.customMetaData?.metaDataJson
			),
			driveId,
			fileId,
			parentFolderId,
			wrappedFile.customMetaData?.metaDataGqlTags
		);
	}
}

export abstract class ArFSFileDataPrototype extends ArFSObjectMetadataPrototype {
	abstract readonly objectData: ArFSFileDataTransactionData;
	abstract readonly contentType: DataContentType | typeof PRIVATE_CONTENT_TYPE;
	readonly unixTime: UnixTime;

	constructor(protected readonly customMetaDataTags: CustomMetaDataGqlTags) {
		super(customMetaDataTags);

		// The file data is dated as its metadata is, so an index of uploads can
		// date it without the metadata (ArDrive's web app does the same).
		// Seconds since the unix epoch, as the ArFS spec says for Unix-Time.
		this.unixTime = new UnixTime(Math.floor(Date.now() / 1000));
	}

	protected get protectedTags(): GQLTagInterface[] {
		return [
			{ name: 'Content-Type', value: this.contentType },
			{ name: 'Unix-Time', value: `${this.unixTime}` }
		];
	}
}

export class ArFSPublicFileDataPrototype extends ArFSFileDataPrototype {
	constructor(
		readonly objectData: ArFSPublicFileDataTransactionData,
		readonly contentType: DataContentType,
		public readonly customMetaDataTags: CustomMetaDataGqlTags = {}
	) {
		super(customMetaDataTags);
	}
}

export class ArFSPrivateFileDataPrototype extends ArFSFileDataPrototype {
	readonly contentType = PRIVATE_CONTENT_TYPE;

	constructor(
		readonly objectData: ArFSPrivateFileDataTransactionData,
		public readonly customMetaDataTags: CustomMetaDataGqlTags = {}
	) {
		super(customMetaDataTags);
	}

	protected get protectedTags(): GQLTagInterface[] {
		const tags = super.protectedTags;

		for (const tag of [
			{ name: 'Cipher', value: this.objectData.cipher },
			{ name: 'Cipher-IV', value: this.objectData.cipherIV }
		]) {
			tags.push(tag);
		}
		pushDriveKeyId(tags, this.objectData.driveKeyId);

		return tags;
	}
}

/** `Drive-Key-Id` on an entity written with a key other than the drive's original (ArweaveFS.md). */
function pushDriveKeyId(tags: GQLTagInterface[], driveKeyId: string | undefined): void {
	if (driveKeyId) {
		tags.push({ name: DRIVE_KEY_ID_TAG, value: driveKeyId });
	}
}
