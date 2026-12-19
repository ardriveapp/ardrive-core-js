import Arweave from 'arweave';
import { v4 as uuidv4, v4 } from 'uuid';
import { JWKInterface } from 'arweave/node/lib/wallet';
import Transaction from 'arweave/node/lib/transaction';
import { ArFSFileOrFolderBuilder } from './arfs_builders/arfs_builders';
import { ArFSPrivateDriveBuilder, SafeArFSDriveBuilder } from './arfs_builders/arfs_drive_builders';
import { ArFSPrivateFileBuilder, ArFSPublicFileBuilder } from './arfs_builders/arfs_file_builders';
import { ArFSPrivateFolderBuilder, ArFSPublicFolderBuilder } from './arfs_builders/arfs_folder_builders';
import {
	ArFSFileOrFolderEntity,
	ArFSPrivateDrive,
	ArFSPublicFile,
	ArFSPrivateFile,
	ArFSPublicFolder,
	ArFSPrivateFolder,
	ArFSPrivateFileWithPaths,
	ArFSPrivateFolderWithPaths,
	privateEntityWithPathsKeylessFactory
} from './arfs_entities';
import {
	ArFSCreateFolderResult,
	ArFSCreateDriveResult,
	ArFSCreatePrivateDriveResult,
	ArFSMovePublicFileResult,
	ArFSMovePrivateFileResult,
	ArFSMovePublicFolderResult,
	ArFSMovePrivateFolderResult,
	ArFSPinPublicFileResult,
	ArFSCreateBundledDriveResult,
	ArFSCreatePrivateBundledDriveResult,
	ArFSCreatePublicDriveResult,
	ArFSCreatePublicBundledDriveResult,
	ArFSUploadEntitiesResult,
	FileResult,
	ArFSRenamePrivateFileResult,
	ArFSRenamePublicFileResult,
	ArFSRenamePublicFolderResult,
	ArFSRenamePrivateFolderResult,
	ArFSRenamePublicDriveResult,
	ArFSRenamePrivateDriveResult,
	ArFSV2PublicRetryResult,
	NewFileMetaDataCreated,
	FolderResult,
	ArFSCreateDriveToTurboResult
} from './arfs_entity_result_factory';
import {
	ArFSFileToUpload,
	ArFSFolderToDownload,
	ArFSManifestToUpload,
	ArFSPrivateFileToDownload
} from './arfs_file_wrapper';
import { getPrepFileParams, getPrepFolderFactoryParams } from './arfs_meta_data_factory';
import {
	ArFSPublicFolderMetaDataPrototype,
	ArFSPrivateFolderMetaDataPrototype,
	ArFSPrivateDriveMetaDataPrototype,
	ArFSPublicFileMetaDataPrototype,
	ArFSPublicFilePinMetaDataPrototype,
	ArFSPrivateFileMetaDataPrototype,
	ArFSDriveMetaDataPrototype,
	ArFSPublicDriveMetaDataPrototype,
	ArFSFileDataPrototype,
	ArFSEntityMetaDataPrototype
} from './tx/arfs_prototypes';

import { FolderHierarchy } from './folder_hierarchy';

import {
	ArFSDAOAnonymous,
	ArFSAnonymousCache,
	ArFSPublicDriveCacheKey,
	ArFSPublicFolderCacheKey,
	defaultArFSAnonymousCache,
	defaultCacheParams
} from './arfsdao_anonymous';
import { ArFSDAOAnonymousIncrementalSync } from './arfsdao_anonymous_incremental_sync';
import { IArFSDAO } from './iarfsdao';
import { PromiseCache } from '@ardrive/ardrive-promise-cache';
import {
	NameConflictInfo,
	entityToNameMap,
	fileConflictInfoMap,
	folderToNameAndIdMap
} from '../utils/mapper_functions';
import { buildQuery, ASCENDING_ORDER, DESCENDING_ORDER, GQLQuery } from '../utils/query';
import { buildDriveHistoryComposite, sortNodesNewestFirst } from '../snapshots';
import { DataItem, bundleAndSignData, createData } from '@dha-team/arbundles';
import {
	CIPHER_AES_256_CTR,
	CIPHER_AES_256_GCM,
	deriveDriveKey,
	deriveFileKey,
	assertDriveCipher,
	driveDecrypt,
	fileDecrypt,
	parseEntityJson
} from '../utils/crypto';
import {
	DEFAULT_APP_NAME,
	DEFAULT_APP_VERSION,
	DEFAULT_DOWNLOAD_CONCURRENCY,
	authTagLength,
	defaultMaxConcurrentChunks,
	ENCRYPTED_DATA_PLACEHOLDER,
	defaultTurboPaymentUrl,
	defaultTurboUploadUrl,
	gqlTagNameRecord,
	MAX_CONCURRENT_ENTITY_FETCHES
} from '../utils/constants';
import { mapWithConcurrency } from '../utils/concurrency';
import { PrivateKeyData } from './private_key_data';
import {
	EID,
	ArweaveAddress,
	ByteCount,
	DataContentType,
	TxID,
	W,
	GQLEdgeInterface,
	GQLNodeInterface,
	DriveID,
	FolderID,
	RewardSettings,
	FileID,
	FileKey,
	TransactionID,
	CipherIV,
	ADDR,
	UploadStats
} from '../types';
import { keepLatestRevisions, fileFilter, folderFilter } from '../utils/filter_methods';
import { Wallet } from '../wallet';
import { ArFSTagSettings } from './arfs_tag_settings';
import { ArFSTagAssembler } from './tags/tag_assembler';
import { TxPreparer } from './tx/tx_preparer';
import { JWKWallet } from '../jwk_wallet';
import { ArweaveSigner } from '@dha-team/arbundles';
import { Turbo } from './turbo';
import {
	ArFSPrepareFolderParams,
	ArFSPrepareFolderResult,
	ArFSPrivateCreateFolderParams,
	ArFSPublicCreateFolderParams,
	ArFSPrepareDriveParams,
	ArFSPrepareDriveResult,
	ArFSCreatePublicDriveParams,
	ArFSCreatePrivateDriveParams,
	ArFSMoveParams,
	ArFSUploadPublicFileParams,
	ArFSUploadPrivateFileParams,
	ArFSAllPrivateFoldersOfDriveParams,
	ArFSGetPrivateChildFolderIdsParams,
	ArFSGetPublicChildFolderIdsParams,
	ArFSListPrivateFolderParams,
	ArFSTxResult,
	ArFSRenamePublicFileParams,
	ArFSRenamePrivateDriveParams,
	ArFSRenamePrivateFolderParams,
	ArFSRenamePublicDriveParams,
	ArFSRenamePublicFolderParams,
	ArFSRenamePrivateFileParams,
	ArFSHidePublicFileParams,
	ArFSHidePrivateFileParams,
	ArFSHidePublicFolderParams,
	ArFSHidePrivateFolderParams,
	ArFSPrepareFileParams,
	ArFSPrepareFileResult,
	CommunityTipSettings,
	PartialPrepareDriveParams,
	PartialPrepareFileParams,
	ArFSDownloadPrivateFolderParams,
	SeparatedFolderHierarchy,
	ArFSPrepareDataItemsParams,
	ArFSPrepareObjectBundleParams,
	ArFSPrepareObjectTransactionParams,
	ArFSRetryPublicFileUploadParams,
	ArFSFolderPrototypeFactory,
	ArFSPinPublicFileParams,
	PinnedTxInfo
} from '../types/arfsdao_types';
import {
	CalculatedUploadPlan,
	CreateDriveRewardSettings,
	CreateDriveV2TxRewardSettings,
	emptyV2TxPlans,
	isBundleRewardSetting
} from '../types/upload_planner_types';
import axios, { AxiosRequestConfig } from 'axios';
import { Readable } from 'stream';
import { join as joinPath } from 'path';
import { StreamDecrypt } from '../utils/stream_decrypt';
import { CipherIVQueryResult } from '../types/cipher_iv_query_result';
import { alphabeticalOrder } from '../utils/sort_functions';
import { gatewayUrlForArweave } from '../utils/common_browser';
import { MultiChunkTxUploader, MultiChunkTxUploaderConstructorParams } from './multi_chunk_tx_uploader';
import { GatewayAPI } from '../utils/gateway_api';
// Re-export ArFSTagSettings so incremental-sync DAOs can import it from './arfsdao'
export { ArFSTagSettings } from './arfs_tag_settings';
import {
	ArFSPublicFolderTransactionData,
	ArFSPublicDriveTransactionData,
	ArFSPrivateFolderTransactionData,
	ArFSPrivateDriveTransactionData,
	ArFSPublicFileMetadataTransactionData,
	ArFSPrivateFileMetadataTransactionData
} from './tx/arfs_tx_data_types';
import { assertDataRootsMatch, rePrepareV2Tx } from '../utils/arfsdao_utils';
import { TurboUploadDataItemResponse } from '@ardrive/turbo-sdk';
import { ArFSDataToUpload, ArFSFolderToUpload } from './arfs_file_wrapper';
import {
	DriveKey,
	EntityKey,
	getDriveKeyDerivation,
	getDriveSignatureType,
	withDriveKeyDerivation
} from '../types/entity_key';
import { DrivePrivacy } from '../types/type_guards';
import { DriveSignatureInfo, DriveSignatureType } from '../types/types';
import { errorMessage } from '../utils/error_message';
import { parseDriveSignatureType } from '../utils/common_browser';
import { openDriveWithPassword } from './drive_key_candidates';
import { DRIVE_KEY_ID_TAG, DriveKeyRing, driveKeyIdOf } from './drive_key_versions';
import {
	DriveKeyOutdatedError,
	DrivePasswordChangedError,
	RingDriveKey,
	driveStateProtectionFor,
	openWithDriveKey,
	fetchDriveKeyRecords,
	openDriveKeyRecordsWithPassword,
	withoutOrphanedRecords,
	rememberOrphanedRecords
} from './drive_key_ring_resolver';
import { DRIVE_KEY_ARGON2ID_V1 } from '../utils/drive_key_argon2id';
import { EntityDecryptionError, InvalidFileStateException } from '../types/exceptions';
import { privateEntitiesFromContents } from '../drive_state/drive_state_entities';
import { BuiltDriveState, buildDriveState } from '../drive_state/drive_state_builder';
import { ArFSDriveStatePrototype } from '../drive_state/drive_state_prototype';

/** How the key of a new private drive is made: ArFS 0.16 `argon2id-v1`, or the original `hkdf` */
export type NewDriveKeyDerivation = typeof DRIVE_KEY_ARGON2ID_V1 | 'hkdf';

/**
 * `hkdf` until ArDrive web 3.0, which reads `argon2id-v1`, is in production:
 * a drive made with it before then would not open on ardrive.io. Callers opt
 * in with `driveKeyDerivation: 'argon2id-v1'`. Reading both is always on.
 */
export const DEFAULT_NEW_DRIVE_KEY_DERIVATION: NewDriveKeyDerivation = 'hkdf';

/** Utility class for holding the driveId and driveKey of a new drive */
export class PrivateDriveKeyData {
	private constructor(
		readonly driveId: DriveID,
		readonly driveKey: DriveKey
	) {}

	/**
	 * Makes a new drive ID and the key for it.
	 *
	 * @param options.driveKeyDerivation how the key is made: `'hkdf'`, the original derivation every ArDrive
	 * version can read (the default, see DEFAULT_NEW_DRIVE_KEY_DERIVATION), or `'argon2id-v1'` (ArFS 0.16: the
	 * password is stretched with Argon2id first, and the drive entity carries `Drive-Key-Derivation: argon2id-v1`).
	 * With `argon2id-v1`, if Argon2id cannot run this throws; it never falls back to the original derivation.
	 */
	static async from(
		drivePassword: string,
		privateKey: JWKInterface,
		options: { driveKeyDerivation?: NewDriveKeyDerivation } = {}
	): Promise<PrivateDriveKeyData> {
		const driveId = uuidv4();
		const derivation = options.driveKeyDerivation ?? DEFAULT_NEW_DRIVE_KEY_DERIVATION;
		const driveKey = await deriveDriveKey({
			dataEncryptionKey: drivePassword,
			driveId,
			walletPrivateKey: JSON.stringify(privateKey),
			driveSignatureType: DriveSignatureType.v2,
			driveKeyDerivation: derivation === 'hkdf' ? undefined : derivation
		});
		return new PrivateDriveKeyData(EID(driveId), driveKey);
	}
}

export interface ArFSPrivateDriveCacheKey extends ArFSPublicDriveCacheKey {
	driveKey: DriveKey;
}

export interface ArFSPrivateFolderCacheKey {
	folderId: FolderID;
	owner: ArweaveAddress;
	driveKey: DriveKey;
}

export interface ArFSPrivateFileCacheKey {
	fileId: FileID;
	owner: ArweaveAddress;
	fileKey: FileKey;
}

export interface ArFSCache extends ArFSAnonymousCache {
	privateDriveCache: PromiseCache<ArFSPrivateDriveCacheKey, ArFSPrivateDrive>;
	privateFolderCache: PromiseCache<ArFSPrivateFolderCacheKey, ArFSPrivateFolder>;
	privateFileCache: PromiseCache<ArFSPrivateFileCacheKey, ArFSPrivateFile>;
	publicConflictCache: PromiseCache<ArFSPublicFolderCacheKey, NameConflictInfo>;
	privateConflictCache: PromiseCache<ArFSPrivateFolderCacheKey, NameConflictInfo>;
}

/**
 * Throws a clear "drive not found" error when a drive GQL query returns zero edges,
 * so callers get an actionable message instead of a `TypeError` from `edges[0]`.
 */
function assertDriveEdgesFound(driveId: DriveID, edges: GQLEdgeInterface[]): void {
	if (!edges.length) {
		throw new Error(
			`Drive with Drive-Id "${driveId}" not found (check the drive id and that the owner address is correct)`
		);
	}
}

export class ArFSDAO extends ArFSDAOAnonymous implements IArFSDAO {
	private readonly signer?: ArweaveSigner;

	// TODO: Can we abstract Arweave type(s)?
	public readonly anonymousIncSync?: ArFSDAOAnonymousIncrementalSync;

	constructor(
		private readonly wallet: Wallet | undefined,
		arweave: Arweave,
		private readonly dryRun = false,
		/** @deprecated App Name should be provided with ArFSTagSettings  */
		protected appName = DEFAULT_APP_NAME,
		/** @deprecated App Version should be provided with ArFSTagSettings  */
		protected appVersion = DEFAULT_APP_VERSION,
		protected readonly arFSTagSettings: ArFSTagSettings = new ArFSTagSettings({ appName, appVersion }),
		protected caches: ArFSCache = {
			...defaultArFSAnonymousCache,
			privateDriveCache: new PromiseCache<ArFSPrivateDriveCacheKey, ArFSPrivateDrive>(defaultCacheParams),
			privateFolderCache: new PromiseCache<ArFSPrivateFolderCacheKey, ArFSPrivateFolder>(defaultCacheParams),
			privateFileCache: new PromiseCache<ArFSPrivateFileCacheKey, ArFSPrivateFile>(defaultCacheParams),
			publicConflictCache: new PromiseCache<ArFSPublicFolderCacheKey, NameConflictInfo>(defaultCacheParams),
			privateConflictCache: new PromiseCache<ArFSPrivateFolderCacheKey, NameConflictInfo>(defaultCacheParams)
		},
		protected gatewayApi = new GatewayAPI({ gatewayUrl: gatewayUrlForArweave(arweave) }),
		signer?: ArweaveSigner, // Optional: for browser, use directly
		protected txPreparer = new TxPreparer({
			arweave: arweave,
			wallet: wallet as JWKWallet | undefined,
			signer: signer,
			arFSTagAssembler: new ArFSTagAssembler(arFSTagSettings)
		}),
		protected turbo = new Turbo({
			turboPaymentUrl: defaultTurboPaymentUrl,
			turboUploadUrl: defaultTurboUploadUrl,
			isDryRun: dryRun
		})
	) {
		super(arweave, undefined, undefined, caches);
		this.signer = signer;

		// The anonymousIncSync instance (declared above) is populated by the
		// ArFSDAOIncrementalSync subclass when incremental sync is configured.
	}

	private shouldProgressLog = process.env['ARDRIVE_PROGRESS_LOG'] === '1';

	/** Prepare an ArFS folder entity for upload */
	private async prepareFolder<T>({
		folderPrototypeFactory,
		prepareArFSObject
	}: ArFSPrepareFolderParams<T>): Promise<ArFSPrepareFolderResult<T>> {
		// Generate a new folder ID
		const folderId = EID(uuidv4());

		// Create a folder metadata transaction
		const folderMetadata = folderPrototypeFactory(folderId);

		// Prepare the ArFS folder transaction or dataItem
		const arFSObjects = [await prepareArFSObject(folderMetadata)];

		return { arFSObjects, folderId: folderMetadata.folderId };
	}

	/** Create a single folder as a V2 transaction */
	private async createAndUploadFolderAsV2Tx(
		folderPrototypeFactory: ArFSFolderPrototypeFactory,
		rewardSettings: RewardSettings
	): Promise<ArFSCreateFolderResult> {
		const { arFSObjects, folderId } = await this.prepareFolder<Transaction>({
			folderPrototypeFactory,
			prepareArFSObject: (folderMetaData: ArFSEntityMetaDataPrototype) =>
				this.txPreparer.prepareMetaDataTx({ objectMetaData: folderMetaData, rewardSettings })
		});
		const folderTx = arFSObjects[0] as Transaction;

		await this.sendTransactionsAsChunks([folderTx]);

		return { metaDataTxId: TxID(folderTx.id), metaDataTxReward: W(folderTx.reward), folderId };
	}

	/** Create a single private folder */
	public async createPrivateFolder({
		driveId,
		rewardSettings,
		parentFolderId,
		folderData,
		owner
	}: ArFSPrivateCreateFolderParams): Promise<ArFSCreateFolderResult> {
		// Encrypted already: refused unless with the drive's newest key, which a direct caller may not hold
		await this.assertWritingKey(driveId, folderData.driveKey, owner);
		const folderId = EID(v4());
		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			new ArFSPrivateFolderMetaDataPrototype(driveId, folderId, folderData, parentFolderId),
			rewardSettings
		);

		return {
			folderId,
			metaDataTxId: id,
			metaDataTxReward: rewardSettings?.reward,
			dataCaches,
			fastFinalityIndexes
		};
	}

	/** Create a single public folder */
	public async createPublicFolder({
		driveId,
		rewardSettings,
		parentFolderId,
		folderData
	}: ArFSPublicCreateFolderParams): Promise<ArFSCreateFolderResult> {
		const folderId = EID(v4());
		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			new ArFSPublicFolderMetaDataPrototype(folderData, driveId, folderId, parentFolderId),
			rewardSettings
		);

		return {
			folderId,
			metaDataTxId: id,
			metaDataTxReward: rewardSettings?.reward,
			dataCaches,
			fastFinalityIndexes
		};
	}

	/** Prepare an ArFS drive entity for upload */
	private async prepareDrive<T>({
		drivePrototypeFactory,
		prepareArFSObject,
		rootFolderPrototypeFactory,
		generateDriveIdFn
	}: ArFSPrepareDriveParams<T>): Promise<ArFSPrepareDriveResult<T>> {
		// Generate a new drive ID for the new drive
		const driveId = generateDriveIdFn();

		// Create ArFS root folder object
		const { arFSObjects, folderId: rootFolderId } = await this.prepareFolder<T>({
			folderPrototypeFactory: (folderId: FolderID) => rootFolderPrototypeFactory(folderId, driveId),
			prepareArFSObject
		});
		const rootFolderArFSObject = arFSObjects[0] as T;

		// Create ArFS drive object
		const driveMetaData = await drivePrototypeFactory(driveId, rootFolderId);
		const driveArFSObject = await prepareArFSObject(driveMetaData);

		return { arFSObjects: [rootFolderArFSObject, driveArFSObject], driveId, rootFolderId };
	}

	/** Create drive and root folder together as bundled transaction */
	private async createBundledDrive(
		sharedPrepDriveParams: PartialPrepareDriveParams,
		rewardSettings: RewardSettings
	): Promise<ArFSTxResult<ArFSCreateBundledDriveResult>> {
		const { arFSObjects, driveId, rootFolderId } = await this.prepareDrive({
			...sharedPrepDriveParams,
			prepareArFSObject: (objectMetaData) =>
				this.txPreparer.prepareMetaDataDataItem({
					objectMetaData
				})
		});

		// Pack data items into a bundle
		const bundledTx = await this.txPreparer.prepareBundleTx({ dataItems: arFSObjects, rewardSettings });

		const [rootFolderDataItem, driveDataItem] = arFSObjects;
		return {
			transactions: [bundledTx],
			result: {
				bundleTxId: TxID(bundledTx.id),
				bundleTxReward: W(bundledTx.reward),
				driveId,
				metaDataTxId: TxID(driveDataItem.id),
				rootFolderId,
				rootFolderTxId: TxID(rootFolderDataItem.id)
			}
		};
	}

	/** Create drive and root folder as separate V2 transactions */
	private async createV2TxDrive(
		sharedPrepDriveParams: PartialPrepareDriveParams,
		{ driveRewardSettings, rootFolderRewardSettings }: CreateDriveV2TxRewardSettings
	): Promise<ArFSTxResult<ArFSCreateDriveResult>> {
		const { arFSObjects, driveId, rootFolderId } = await this.prepareDrive({
			...sharedPrepDriveParams,
			prepareArFSObject: (objectMetaData) =>
				this.txPreparer.prepareMetaDataTx({
					objectMetaData,
					rewardSettings:
						// Type-check the metadata to conditionally pass correct reward setting
						objectMetaData instanceof ArFSDriveMetaDataPrototype
							? driveRewardSettings
							: rootFolderRewardSettings
				})
		});

		const [rootFolderTx, driveTx] = arFSObjects;
		return {
			transactions: arFSObjects,
			result: {
				metaDataTxId: TxID(driveTx.id),
				metaDataTxReward: W(driveTx.reward),
				driveId,
				rootFolderId,
				rootFolderTxId: TxID(rootFolderTx.id),
				rootFolderTxReward: W(rootFolderTx.reward)
			}
		};
	}

	private async makeBdi(dataItems: DataItem[]): Promise<DataItem> {
		// Use provided signer, or create from wallet
		const signer =
			this.signer || (this.wallet ? new ArweaveSigner((this.wallet as JWKWallet).getPrivateKey()) : undefined);
		if (!signer) {
			throw new Error('Either wallet or signer must be provided to create bundles');
		}

		const bundle = await bundleAndSignData(dataItems, signer);
		const bdi = createData(bundle.getRaw(), signer, {
			// baseBundleTags includes:  Bundle Format/Version, App Name/Version
			tags: this.arFSTagSettings.baseBundleTags
		});
		await bdi.sign(signer);
		return bdi;
	}

	/** Create drive and root folder together as bundled transaction */
	private async createDriveToTurbo(
		sharedPrepDriveParams: PartialPrepareDriveParams
	): Promise<ArFSCreateDriveToTurboResult> {
		const { arFSObjects, driveId, rootFolderId } = await this.prepareDrive<DataItem>({
			...sharedPrepDriveParams,
			prepareArFSObject: (objectMetaData: ArFSEntityMetaDataPrototype) =>
				this.txPreparer.prepareMetaDataDataItem({
					objectMetaData
				})
		});

		const bdi = await this.makeBdi(arFSObjects as DataItem[]);

		const { dataCaches, fastFinalityIndexes } = await this.turbo.sendDataItem(bdi);

		const [rootFolderDataItem, driveDataItem] = arFSObjects as DataItem[];

		return {
			driveId,
			metaDataTxId: TxID(driveDataItem.id),
			rootFolderId,
			rootFolderTxId: TxID(rootFolderDataItem.id),
			dataCaches,
			fastFinalityIndexes,
			bundleTxId: TxID(bdi.id)
		};
	}
	/**
	 * Create drive and root folder as a V2 transaction
	 * OR a direct to network bundled transaction
	 * OR upload data items to Turbo
	 *
	 * @remarks To bundle or to go to turbo is determined during cost estimation,
	 * and the provided rewardSettings will be type checked here to
	 * determine the result type
	 */
	private async createDrive(
		sharedPrepDriveParams: PartialPrepareDriveParams,
		rewardSettings: CreateDriveRewardSettings
	): Promise<ArFSCreateDriveResult | ArFSCreateBundledDriveResult> {
		if (rewardSettings === undefined) {
			return this.createDriveToTurbo(sharedPrepDriveParams);
		}

		const { transactions, result } = isBundleRewardSetting(rewardSettings)
			? await this.createBundledDrive(sharedPrepDriveParams, rewardSettings.bundleRewardSettings)
			: await this.createV2TxDrive(sharedPrepDriveParams, rewardSettings);

		// Upload all v2 transactions or direct to network bundles
		await this.sendTransactionsAsChunks(transactions);
		return result;
	}

	/** Create an ArFS public drive */
	public async createPublicDrive({
		driveName,
		rewardSettings
	}: ArFSCreatePublicDriveParams): Promise<ArFSCreatePublicDriveResult | ArFSCreatePublicBundledDriveResult> {
		const folderData = new ArFSPublicFolderTransactionData(driveName);

		const prepPublicDriveParams: PartialPrepareDriveParams = {
			rootFolderPrototypeFactory: (folderId: FolderID, driveId: DriveID) =>
				new ArFSPublicFolderMetaDataPrototype(folderData, driveId, folderId),
			generateDriveIdFn: () => EID(uuidv4()),
			drivePrototypeFactory: async (driveId: DriveID, rootFolderId: FolderID) =>
				Promise.resolve(
					new ArFSPublicDriveMetaDataPrototype(
						new ArFSPublicDriveTransactionData(driveName, rootFolderId),
						driveId
					)
				)
		};

		return this.createDrive(prepPublicDriveParams, rewardSettings);
	}

	/** Create an ArFS private drive */
	public async createPrivateDrive({
		driveName,
		rewardSettings,
		newDriveData
	}: ArFSCreatePrivateDriveParams): Promise<ArFSCreatePrivateDriveResult | ArFSCreatePrivateBundledDriveResult> {
		const folderData = await ArFSPrivateFolderTransactionData.from(driveName, newDriveData.driveKey);

		const prepPrivateDriveParams: PartialPrepareDriveParams = {
			rootFolderPrototypeFactory: (folderId: FolderID, driveId: DriveID) =>
				new ArFSPrivateFolderMetaDataPrototype(driveId, folderId, folderData),
			generateDriveIdFn: () => newDriveData.driveId,
			drivePrototypeFactory: async (driveId: DriveID, rootFolderId: FolderID) =>
				Promise.resolve(
					new ArFSPrivateDriveMetaDataPrototype(
						driveId,
						await ArFSPrivateDriveTransactionData.from(driveName, rootFolderId, newDriveData.driveKey)
					)
				)
		};

		return {
			...(await this.createDrive(prepPrivateDriveParams, rewardSettings)),
			driveKey: folderData.driveKey
		};
	}

	/**
	 * Uploads a single metadata prototype as a layer one tx or sends to turbo as a data item
	 *
	 * @remarks Uses an optional rewardSettings to determine whether to upload as layer one v2 or send as a data item to turbo
	 */
	private async uploadMetaData<P extends ArFSEntityMetaDataPrototype>(
		objectMetaData: P,
		rewardSettings?: RewardSettings
	): Promise<
		{ id: TransactionID } & Partial<Pick<TurboUploadDataItemResponse, 'dataCaches' | 'fastFinalityIndexes'>>
	> {
		if (rewardSettings) {
			const metaDataTx = await this.txPreparer.prepareMetaDataTx({
				objectMetaData,
				rewardSettings
			});
			await this.sendTransactionsAsChunks([metaDataTx]);

			return { id: TxID(metaDataTx.id) };
		}

		// Absence of the rewardSettings implies we will send to turbo
		const metaDataDataItem = await this.txPreparer.prepareMetaDataDataItem({
			objectMetaData
		});
		const { dataCaches, fastFinalityIndexes } = await this.turbo.sendDataItem(metaDataDataItem);

		return { id: TxID(metaDataDataItem.id), dataCaches, fastFinalityIndexes };
	}

	async movePublicFile({
		metaDataBaseReward,
		originalMetaData,
		transactionData,
		newParentFolderId
	}: ArFSMoveParams<ArFSPublicFile, ArFSPublicFileMetadataTransactionData>): Promise<ArFSMovePublicFileResult> {
		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			new ArFSPublicFileMetaDataPrototype(
				transactionData,
				originalMetaData.driveId,
				originalMetaData.fileId,
				newParentFolderId,
				originalMetaData.customMetaDataGqlTags
			),
			metaDataBaseReward
		);
		const owner = await this.getDriveOwnerForFolderId(originalMetaData.entityId);
		this.caches.publicFileCache.remove({ fileId: originalMetaData.entityId, owner });

		return {
			dataTxId: originalMetaData.dataTxId,
			metaDataTxId: id,
			metaDataTxReward: metaDataBaseReward?.reward,
			dataCaches,
			fastFinalityIndexes
		};
	}

	/**
	 * Looks up the owner, byte size and content type of an EXISTING data transaction so it can
	 * be pinned. Mirrors ardrive-web's `getInfoOfTxToBePinned` (arweave_service.dart). The
	 * owner address becomes the pin's `pinnedDataOwner` (the recognition key, PINNING-PLAN §0.3).
	 *
	 * @remarks Content type is taken from GQL `data.type`; if the gateway does not report one it
	 * falls back to the tx's own `Content-Type` tag (GQL already returns decoded tags), and finally
	 * to `application/octet-stream`. No data bytes are fetched.
	 */
	public async getInfoOfTxToBePinned(dataTxId: TransactionID): Promise<PinnedTxInfo> {
		const gqlQuery: GQLQuery = {
			query: `query {
				transactions(ids: ["${dataTxId}"], first: 1) {
					edges {
						node {
							id
							owner { address }
							data { size type }
							tags { name value }
						}
					}
				}
			}`
		};

		const transactions = await this.gatewayApi.gqlRequest(gqlQuery);
		const edges: GQLEdgeInterface[] = transactions.edges;

		if (!edges.length) {
			throw new Error(`The data transaction to be pinned ("${dataTxId}") could not be found on the gateway!`);
		}

		const node = edges[0].node;

		// A valid pin REQUIRES a resolvable owner (it is the recognition key). Fail loudly if absent.
		if (!node.owner?.address) {
			throw new Error(`The data transaction to be pinned ("${dataTxId}") has no resolvable owner address!`);
		}
		const pinnedDataOwner = new ArweaveAddress(node.owner.address);

		// The Arweave GraphQL gateway returns `data.size` as a JSON STRING (schema `String!`, e.g. "747"),
		// even though our GQLMetaDataInterface types it as `number`. ByteCount rejects non-integers, so
		// coerce first and fail with a CLEAR error (rather than a cryptic ByteCount throw) if the gateway
		// did not report a usable size.
		const rawSize: unknown = node.data?.size;
		const coercedSize = Number(rawSize);
		if (
			rawSize === null ||
			rawSize === undefined ||
			rawSize === '' ||
			!Number.isInteger(coercedSize) ||
			coercedSize < 0
		) {
			throw new Error(
				`Could not resolve the size of the source data tx to be pinned ("${dataTxId}") (gateway returned: ${JSON.stringify(
					rawSize
				)})`
			);
		}
		const size = new ByteCount(coercedSize);

		let dataContentType: DataContentType = node.data.type;
		if (!dataContentType) {
			dataContentType = node.tags.find((tag) => tag.name === 'Content-Type')?.value ?? 'application/octet-stream';
		}

		return { pinnedDataOwner, size, dataContentType };
	}

	/**
	 * Posts a metadata-only "pin": a NEW public file entity whose `dataTxId` reuses an existing
	 * data transaction (no data bytes are uploaded). Mirrors {@link movePublicFile} — it builds a
	 * public file-metadata prototype and routes it through {@link uploadMetaData} (AR v2 when a
	 * reward is supplied, otherwise Turbo) — but mints a FRESH fileId (never the source's) and
	 * carries the pin tags/JSON via {@link ArFSPublicFilePinMetaDataPrototype}. The caller builds
	 * `transactionData` from {@link getInfoOfTxToBePinned}. Public destinations only (the ArDrive
	 * layer asserts this).
	 */
	async pinPublicFile({
		transactionData,
		dataTxId,
		driveId,
		parentFolderId,
		metaDataBaseReward
	}: ArFSPinPublicFileParams): Promise<ArFSPinPublicFileResult> {
		// Mint a NEW file ID — a pin is a new ArFS entity, never a revision of the source (cf. createPublicFolder).
		const fileId = EID(uuidv4());

		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			new ArFSPublicFilePinMetaDataPrototype(transactionData, driveId, fileId, parentFolderId, dataTxId),
			metaDataBaseReward
		);

		return {
			fileId,
			// The pinned data tx is reused verbatim — no bytes re-uploaded.
			dataTxId,
			metaDataTxId: id,
			metaDataTxReward: metaDataBaseReward?.reward,
			dataCaches,
			fastFinalityIndexes
		};
	}

	async movePrivateFile({
		metaDataBaseReward,
		originalMetaData,
		transactionData,
		newParentFolderId
	}: ArFSMoveParams<ArFSPrivateFile, ArFSPrivateFileMetadataTransactionData>): Promise<ArFSMovePrivateFileResult> {
		const owner = await this.getDriveOwnerForFileId(originalMetaData.entityId);
		// Encrypted already, and file metadata carries no drive key: its file key and key ID must be the
		// ones the drive's newest key makes, which the key the file was read with leads to
		const writing = await this.driveKeyForWriting(originalMetaData.driveId, originalMetaData.driveKey, owner);
		const fileKey = await deriveFileKey(`${originalMetaData.fileId}`, writing);
		if (
			!fileKey.keyData.equals(transactionData.fileKey.keyData) ||
			driveKeyIdOf(writing) !== transactionData.driveKeyId
		) {
			throw new DriveKeyOutdatedError(`${originalMetaData.driveId}`);
		}
		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			new ArFSPrivateFileMetaDataPrototype(
				transactionData,
				originalMetaData.driveId,
				originalMetaData.fileId,
				newParentFolderId,
				originalMetaData.customMetaDataGqlTags
			),
			metaDataBaseReward
		);
		await this.forgetPrivateFile(originalMetaData.entityId, owner, originalMetaData.driveKey, [
			transactionData.fileKey,
			originalMetaData.fileKey
		]);

		return {
			dataTxId: originalMetaData.dataTxId,
			metaDataTxId: id,
			metaDataTxReward: metaDataBaseReward?.reward,
			// The key that opens the data, which an edit keeps: not the one the new metadata is under
			fileKey: originalMetaData.fileKey ?? transactionData.fileKey,
			dataCaches,
			fastFinalityIndexes
		};
	}

	async movePublicFolder({
		metaDataBaseReward,
		originalMetaData,
		transactionData,
		newParentFolderId
	}: ArFSMoveParams<ArFSPublicFolder, ArFSPublicFolderTransactionData>): Promise<ArFSMovePublicFolderResult> {
		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			new ArFSPublicFolderMetaDataPrototype(
				transactionData,
				originalMetaData.driveId,
				originalMetaData.entityId,
				newParentFolderId,
				originalMetaData.customMetaDataGqlTags
			),
			metaDataBaseReward
		);
		const owner = await this.getDriveOwnerForFolderId(originalMetaData.entityId);
		this.caches.publicFolderCache.remove({ folderId: originalMetaData.entityId, owner });

		return { metaDataTxId: id, metaDataTxReward: metaDataBaseReward?.reward, dataCaches, fastFinalityIndexes };
	}

	async movePrivateFolder({
		metaDataBaseReward,
		originalMetaData,
		transactionData,
		newParentFolderId
	}: ArFSMoveParams<ArFSPrivateFolder, ArFSPrivateFolderTransactionData>): Promise<ArFSMovePrivateFolderResult> {
		const owner = await this.getDriveOwnerForFolderId(originalMetaData.entityId);
		// Encrypted already: refused unless with the drive's newest key, which a direct caller may not hold
		await this.assertWritingKey(originalMetaData.driveId, transactionData.driveKey, owner);
		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			new ArFSPrivateFolderMetaDataPrototype(
				originalMetaData.driveId,
				originalMetaData.entityId,
				transactionData,
				newParentFolderId,
				originalMetaData.customMetaDataGqlTags
			),
			metaDataBaseReward
		);
		this.caches.privateFolderCache.remove({
			folderId: originalMetaData.entityId,
			owner,
			driveKey: transactionData.driveKey
		});

		return {
			metaDataTxId: id,
			metaDataTxReward: metaDataBaseReward?.reward,
			driveKey: transactionData.driveKey,
			dataCaches,
			fastFinalityIndexes
		};
	}

	async prepareFile<T extends DataItem | Transaction, U extends DataItem | Transaction>({
		wrappedFile,
		dataPrototypeFactoryFn,
		metadataTxDataFactoryFn,
		prepareArFSObject,
		prepareMetaDataArFSObject
	}: ArFSPrepareFileParams<T, U>): Promise<ArFSPrepareFileResult<T, U>> {
		// Use existing file ID (create a revision) or generate new file ID
		const fileId = wrappedFile.existingId ?? EID(uuidv4());

		// Read file data into memory
		const fileData = wrappedFile.getFileDataBuffer();

		// Build file data transaction or dataItem
		const fileDataPrototype = await dataPrototypeFactoryFn(fileData, fileId);
		const dataArFSObject = await prepareArFSObject(fileDataPrototype);

		const metaDataPrototype = await metadataTxDataFactoryFn(fileId, TxID(dataArFSObject.id));
		const metaDataArFSObject = await prepareMetaDataArFSObject(metaDataPrototype);

		// Always preserve file key here for private files
		let fileKey: FileKey | undefined = undefined;
		if (metaDataPrototype instanceof ArFSPrivateFileMetaDataPrototype) {
			fileKey = metaDataPrototype.objectData.fileKey;
		}

		return { arFSObjects: [dataArFSObject, metaDataArFSObject], fileId, fileKey };
	}

	/** @deprecated -- Now uses the uploadAllEntities method internally. Will be removed in a future major release */
	async uploadPublicFile({
		parentFolderId: destFolderId,
		wrappedFile: wrappedEntity,
		driveId: destDriveId,
		rewardSettings,
		communityTipSettings
	}: ArFSUploadPublicFileParams): Promise<ArFSUploadEntitiesResult> {
		const owner = await this.getDriveOwnerForFolderId(destDriveId);

		const uploadPlan: CalculatedUploadPlan = ((): CalculatedUploadPlan => {
			if (isBundleRewardSetting(rewardSettings)) {
				return {
					bundlePlans: [
						{
							bundleRewardSettings: rewardSettings.bundleRewardSettings,
							uploadStats: [
								{
									wrappedEntity,
									destDriveId,
									destFolderId,
									owner
								}
							],
							communityTipSettings,
							metaDataDataItems: []
						}
					],
					v2TxPlans: emptyV2TxPlans
				};
			}

			return {
				bundlePlans: [],
				v2TxPlans: {
					...emptyV2TxPlans,
					fileAndMetaDataPlans: [
						{
							uploadStats: { destDriveId, destFolderId, wrappedEntity, owner },
							dataTxRewardSettings: rewardSettings.dataTxRewardSettings,
							metaDataRewardSettings: rewardSettings.metaDataRewardSettings,
							// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
							communityTipSettings: communityTipSettings!
						}
					]
				}
			};
		})();

		return this.uploadAllEntities(uploadPlan);
	}

	/** @deprecated -- Now uses the uploadAllEntities method internally. Will be removed in a future major release */
	async uploadPrivateFile({
		parentFolderId: destFolderId,
		wrappedFile: wrappedEntity,
		driveId: destDriveId,
		driveKey,
		rewardSettings,
		communityTipSettings
	}: ArFSUploadPrivateFileParams): Promise<ArFSUploadEntitiesResult> {
		const owner = await this.getDriveOwnerForFolderId(destDriveId);

		const uploadPlan: CalculatedUploadPlan = ((): CalculatedUploadPlan => {
			if (isBundleRewardSetting(rewardSettings)) {
				return {
					bundlePlans: [
						{
							bundleRewardSettings: rewardSettings.bundleRewardSettings,
							uploadStats: [
								{
									wrappedEntity,
									destDriveId,
									destFolderId,
									driveKey,
									owner
								}
							],
							communityTipSettings,
							metaDataDataItems: []
						}
					],
					v2TxPlans: emptyV2TxPlans
				};
			}

			return {
				bundlePlans: [],
				v2TxPlans: {
					...emptyV2TxPlans,
					fileAndMetaDataPlans: [
						{
							uploadStats: { destDriveId, destFolderId, wrappedEntity, owner, driveKey },
							dataTxRewardSettings: rewardSettings.dataTxRewardSettings,
							metaDataRewardSettings: rewardSettings.metaDataRewardSettings,
							// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
							communityTipSettings: communityTipSettings!
						}
					]
				}
			};
		})();

		return this.uploadAllEntities(uploadPlan);
	}

	private async uploadFileAndMetaDataAsV2(
		prepFileParams: PartialPrepareFileParams,
		dataTxRewardSettings: RewardSettings,
		metaDataRewardSettings: RewardSettings,
		communityTipSettings?: CommunityTipSettings
	): Promise<FileResult> {
		const { arFSObjects, fileId, fileKey } = await this.prepareFile({
			...prepFileParams,
			prepareArFSObject: (objectMetaData) =>
				this.txPreparer.prepareFileDataTx({
					objectMetaData,
					rewardSettings: dataTxRewardSettings,
					communityTipSettings
				}),
			prepareMetaDataArFSObject: (objectMetaData) =>
				this.txPreparer.prepareMetaDataTx({
					objectMetaData,
					rewardSettings: metaDataRewardSettings
				})
		});

		// Send both v2 transactions
		await this.sendTransactionsAsChunks(arFSObjects);

		const [dataTx, metaDataTx] = arFSObjects;
		const { sourceUri, destinationBaseName } = prepFileParams.wrappedFile;
		return {
			sourceUri,
			entityName: destinationBaseName,
			fileDataTxId: TxID(dataTx.id),
			fileDataReward: W(dataTx.reward),
			entityId: fileId,
			metaDataTxId: TxID(metaDataTx.id),
			fileMetaDataReward: W(metaDataTx.reward),
			fileKey,
			communityTipSettings
		};
	}

	private async uploadOnlyFileAsV2(
		prepFileParams: PartialPrepareFileParams,
		dataTxRewardSettings: RewardSettings,
		communityTipSettings?: CommunityTipSettings
	): Promise<{ fileResult: FileResult; metaDataDataItem: DataItem }> {
		const { arFSObjects, fileId, fileKey } = await this.prepareFile({
			...prepFileParams,
			prepareArFSObject: (objectMetaData) =>
				this.txPreparer.prepareFileDataTx({
					objectMetaData,
					rewardSettings: dataTxRewardSettings,
					communityTipSettings
				}),
			prepareMetaDataArFSObject: (objectMetaData) =>
				this.txPreparer.prepareMetaDataDataItem({
					objectMetaData
				})
		});

		const [dataTx, metaDataDataItem] = arFSObjects;

		// Send only file data as v2 transaction
		await this.sendTransactionsAsChunks([dataTx]);

		const { sourceUri, destinationBaseName } = prepFileParams.wrappedFile;
		return {
			fileResult: {
				sourceUri,
				entityName: destinationBaseName,
				fileDataTxId: TxID(dataTx.id),
				fileDataReward: W(dataTx.reward),
				entityId: fileId,
				metaDataTxId: TxID(metaDataDataItem.id),
				fileKey,
				communityTipSettings
			},
			// Return the meta data data item
			metaDataDataItem
		};
	}

	/**
	 * Uploads each file and recursive folder within the upload stats up to Turbo
	 *
	 * @remarks when one of the uploads fail, this method will continue to upload the rest of the files and folders
	 */
	public async uploadAllEntitiesToTurbo(stats: UploadStats[]): Promise<ArFSUploadEntitiesResult> {
		const uploadStats = await this.withWritingKeys(stats);
		const results: ArFSUploadEntitiesResult = { fileResults: [], folderResults: [], bundleResults: [] };

		const totalContentCountsToUpload: { numFiles: number; numFolders: number } = uploadStats.reduce(
			({ numFiles, numFolders }, { wrappedEntity }) => {
				if (wrappedEntity.entityType === 'file') {
					return { numFiles: numFiles + 1, numFolders };
				}
				const { numFiles: subFiles, numFolders: subFolders } = wrappedEntity.getContentToUploadCounts();
				return {
					numFiles: numFiles + subFiles,
					numFolders: numFolders + subFolders
				};
			},
			{ numFiles: 0, numFolders: 0 }
		);
		const { numFiles: totalNumFiles, numFolders: totalNumFolders } = totalContentCountsToUpload;
		const contentCountUploaded = { numFiles: 0, numFolders: 0 };

		if (this.shouldProgressLog) {
			console.error(`\nUploading to Turbo at...\n`);
		}

		const logProgress = (entityType?: 'file' | 'folder') => {
			if (entityType === 'file') {
				contentCountUploaded.numFiles++;
			} else if (entityType === 'folder') {
				contentCountUploaded.numFolders++;
			}

			if (this.shouldProgressLog && totalNumFiles + totalNumFolders > 1) {
				console.error(
					`Upload Progress: ${contentCountUploaded.numFiles}/${totalNumFiles} Files${
						totalNumFolders > 0 ? `, ${contentCountUploaded.numFolders}/${totalNumFolders} Folders...` : ``
					}`
				);
			}
		};
		logProgress();

		for (const { wrappedEntity, destDriveId, owner, destFolderId, driveKey } of uploadStats) {
			if (wrappedEntity.entityType === 'folder') {
				const recursiveFolderResults = await this.recursivelyUploadFolderToTurbo(
					{
						wrappedEntity,
						destDriveId,
						destFolderId,
						owner,
						driveKey
					},
					logProgress
				);
				results.fileResults.push(...recursiveFolderResults.fileResults);
				results.folderResults.push(...recursiveFolderResults.folderResults);
				results.bundleResults.push(...recursiveFolderResults.bundleResults);
			} else {
				try {
					const fileResult = await this.uploadFileToTurbo({
						destDriveId,
						destFolderId,
						wrappedEntity,
						owner,
						driveKey
					});

					results.fileResults.push(fileResult);
					if (fileResult.bundledIn) {
						results.bundleResults.push({ bundleTxId: fileResult.bundledIn });
					}
				} catch (error) {
					console.error(`Error uploading file ${wrappedEntity.sourceUri}: ${error}`);
					console.error(`Skipping and continuing...`);
				}
				contentCountUploaded.numFiles++;
			}
			logProgress('file');
		}

		return results;
	}

	private async recursivelyUploadFolderToTurbo(
		{ wrappedEntity, destDriveId, owner, destFolderId, driveKey }: UploadStats<ArFSFolderToUpload>,
		progressCallback?: (entityType: 'file' | 'folder') => void
	): Promise<ArFSUploadEntitiesResult> {
		const results: ArFSUploadEntitiesResult = {
			folderResults: [],
			fileResults: [],
			bundleResults: []
		};

		if (!wrappedEntity.existingId) {
			// Create the folder data item if it does not exist
			wrappedEntity.existingId = EID(v4());
			try {
				const folderResult = await this.uploadFolderToTurbo({
					destDriveId,
					owner,
					destFolderId,
					driveKey,
					wrappedEntity
				});
				results.folderResults.push(folderResult);
				progressCallback?.('folder');
			} catch (error) {
				console.error(`Error uploading folder ${wrappedEntity.sourceUri}: ${error}`);
				console.error(`Skipping its contents and continuing...`);
				return results;
			}
		}

		const fileDestFolderId = wrappedEntity.existingId;

		for (const file of wrappedEntity.files) {
			try {
				const fileResult = await this.uploadFileToTurbo({
					destDriveId,
					destFolderId: fileDestFolderId,
					wrappedEntity: file,
					owner,
					driveKey
				});

				results.fileResults.push(fileResult);
				progressCallback?.('file');
				if (fileResult.bundledIn) {
					results.bundleResults.push({ bundleTxId: fileResult.bundledIn });
				}
			} catch (error) {
				console.error(`Error uploading file ${file.sourceUri}: ${error}`);
				console.error(`Skipping and continuing...`);
			}
		}

		for (const folder of wrappedEntity.folders) {
			const recursiveFolderResults = await this.recursivelyUploadFolderToTurbo(
				{
					destDriveId,
					destFolderId: fileDestFolderId,
					wrappedEntity: folder,
					owner,
					driveKey
				},
				progressCallback
			);

			results.fileResults.push(...recursiveFolderResults.fileResults);
			results.folderResults.push(...recursiveFolderResults.folderResults);
			results.bundleResults.push(...recursiveFolderResults.bundleResults);
		}

		return results;
	}

	private async uploadFolderToTurbo(uploadStats: UploadStats<ArFSFolderToUpload>): Promise<FolderResult> {
		const { arFSObjects, folderId } = await this.prepareFolder({
			folderPrototypeFactory: await getPrepFolderFactoryParams({
				...uploadStats,
				wrappedEntity: uploadStats.wrappedEntity
			}),
			prepareArFSObject: (objectMetaData: ArFSEntityMetaDataPrototype) =>
				this.txPreparer.prepareMetaDataDataItem({
					objectMetaData
				})
		});
		const folderDataItem = arFSObjects[0] as DataItem;
		const { dataCaches, fastFinalityIndexes } = await this.turbo.sendDataItem(folderDataItem);
		return {
			entityId: folderId,
			folderTxId: TxID(folderDataItem.id),
			driveKey: uploadStats.driveKey,
			entityName: uploadStats.wrappedEntity.destinationBaseName,
			sourceUri: uploadStats.wrappedEntity.sourceUri,
			dataCaches,
			fastFinalityIndexes
		};
	}

	private async uploadFileToTurbo({
		wrappedEntity,
		destDriveId,
		destFolderId,
		owner,
		driveKey
	}: UploadStats<ArFSDataToUpload>): Promise<FileResult> {
		// eslint-disable-next-line prettier/prettier
		const {
			arFSObjects: dataItems,
			fileId,
			fileKey
		} = await this.prepareFile({
			...getPrepFileParams({
				wrappedEntity,
				destFolderId,
				destDriveId,
				owner,
				driveKey
			}),
			prepareArFSObject: (objectMetaData) =>
				this.txPreparer.prepareFileDataDataItem({
					objectMetaData
				}),
			prepareMetaDataArFSObject: (objectMetaData) =>
				this.txPreparer.prepareMetaDataDataItem({
					objectMetaData
				})
		});

		const bdi = await this.makeBdi(dataItems);
		const { dataCaches, fastFinalityIndexes } = await this.turbo.sendDataItem(bdi);

		const [fileDataDataItem, metaDataDataItem] = dataItems;

		return {
			sourceUri: wrappedEntity.sourceUri,
			entityName: wrappedEntity.destinationBaseName,
			fileDataTxId: TxID(fileDataDataItem.id),
			entityId: fileId,
			metaDataTxId: TxID(metaDataDataItem.id),
			fileKey,
			dataCaches,
			fastFinalityIndexes,
			bundledIn: TxID(bdi.id)
		};
	}

	/** The stats with a private entity's drive key replaced by the drive's newest (idempotent) */
	private async withWritingKey<S extends UploadStats>(stats: S): Promise<S> {
		if (!stats.driveKey) {
			return stats;
		}
		const driveKey = await this.driveKeyForWriting(stats.destDriveId, stats.driveKey, stats.owner);
		return driveKey === stats.driveKey ? stats : { ...stats, driveKey };
	}

	private async withWritingKeys<S extends UploadStats>(stats: S[]): Promise<S[]> {
		return Promise.all(stats.map((s) => this.withWritingKey(s)));
	}

	public async uploadAllEntities(uploadPlan: CalculatedUploadPlan): Promise<ArFSUploadEntitiesResult> {
		const bundlePlans = await Promise.all(
			uploadPlan.bundlePlans.map(async (plan) => ({
				...plan,
				uploadStats: await this.withWritingKeys(plan.uploadStats)
			}))
		);
		const keyed = async <P extends { uploadStats: UploadStats }>(plans: P[]): Promise<P[]> =>
			Promise.all(
				plans.map(async (plan) => ({ ...plan, uploadStats: await this.withWritingKey(plan.uploadStats) }))
			);
		const v2TxPlans: CalculatedUploadPlan['v2TxPlans'] = {
			fileAndMetaDataPlans: await keyed(uploadPlan.v2TxPlans.fileAndMetaDataPlans),
			fileDataOnlyPlans: await keyed(uploadPlan.v2TxPlans.fileDataOnlyPlans),
			folderMetaDataPlans: await keyed(uploadPlan.v2TxPlans.folderMetaDataPlans)
		};
		const results: ArFSUploadEntitiesResult = { fileResults: [], folderResults: [], bundleResults: [] };
		const { fileAndMetaDataPlans, fileDataOnlyPlans, folderMetaDataPlans: folderMetaDataPlan } = v2TxPlans;

		const totalFileAndBundleUploads = fileAndMetaDataPlans.length + fileDataOnlyPlans.length + bundlePlans.length;
		let uploadsCompleted = 0;

		const logProgress = () => {
			if (this.shouldProgressLog && totalFileAndBundleUploads > 1) {
				console.error(
					`Uploading file transaction ${
						uploadsCompleted + 1
					} of total ${totalFileAndBundleUploads} transactions...`
				);
			}
		};

		// First, we must upload all planned v2 transactions so we can preserve any file metaData data items
		for (const {
			dataTxRewardSettings,
			uploadStats,
			communityTipSettings,
			metaDataBundleIndex
		} of fileDataOnlyPlans) {
			logProgress();

			const { fileResult, metaDataDataItem } = await this.uploadOnlyFileAsV2(
				getPrepFileParams(uploadStats),
				dataTxRewardSettings,
				communityTipSettings
			);

			uploadsCompleted++;
			results.fileResults.push(fileResult);

			// Add data item to its intended bundle plan
			bundlePlans[metaDataBundleIndex].metaDataDataItems.push(metaDataDataItem);
		}
		v2TxPlans.fileDataOnlyPlans = [];

		for (const {
			dataTxRewardSettings,
			metaDataRewardSettings,
			uploadStats,
			communityTipSettings
		} of fileAndMetaDataPlans) {
			logProgress();

			const fileResult = await this.uploadFileAndMetaDataAsV2(
				getPrepFileParams({
					...uploadStats
				}),
				dataTxRewardSettings,
				metaDataRewardSettings,
				communityTipSettings
			);

			uploadsCompleted++;
			results.fileResults.push(fileResult);
		}
		v2TxPlans.fileAndMetaDataPlans = [];

		for (const { metaDataRewardSettings, uploadStats } of folderMetaDataPlan) {
			// Send this folder metadata up as a v2 tx
			const { folderId, metaDataTxId, metaDataTxReward } = await this.createAndUploadFolderAsV2Tx(
				await getPrepFolderFactoryParams(uploadStats),
				metaDataRewardSettings
			);

			results.folderResults.push({
				entityId: folderId,
				entityName: uploadStats.wrappedEntity.destinationBaseName,
				folderTxId: metaDataTxId,
				folderMetaDataReward: metaDataTxReward,
				driveKey: uploadStats.driveKey,
				sourceUri: uploadStats.wrappedEntity.sourceUri
			});
		}
		v2TxPlans.folderMetaDataPlans = [];

		for (const { uploadStats, bundleRewardSettings, metaDataDataItems, communityTipSettings } of bundlePlans) {
			// The upload planner has planned to upload bundles, proceed with bundling
			let dataItems: DataItem[] = [];

			// We accumulate results from the current bundle in order to add on the
			// bundledIn field after we have the bundleTxId from signing bundle
			const currentBundleResults: { folderResults: FolderResult[]; fileResults: FileResult[] } = {
				folderResults: [],
				fileResults: []
			};

			logProgress();

			for (const uploadStat of uploadStats) {
				const { wrappedEntity, driveKey } = uploadStat;

				if (wrappedEntity.entityType === 'folder') {
					if (uploadStats.length === 1 && metaDataDataItems.length < 1) {
						throw new Error('Invalid bundle plan, a single metadata transaction can not be bundled alone!');
					}

					// Prepare folder data item and results
					const { arFSObjects, folderId } = await this.prepareFolder<DataItem>({
						folderPrototypeFactory: await getPrepFolderFactoryParams({
							...uploadStat,
							wrappedEntity
						}),
						prepareArFSObject: (objectMetaData: ArFSEntityMetaDataPrototype) =>
							this.txPreparer.prepareMetaDataDataItem({
								objectMetaData
							})
					});
					const folderDataItem = arFSObjects[0] as DataItem;

					dataItems.push(folderDataItem);
					currentBundleResults.folderResults.push({
						entityId: folderId,
						folderTxId: TxID(folderDataItem.id),
						driveKey,
						entityName: wrappedEntity.destinationBaseName,
						sourceUri: wrappedEntity.sourceUri
					});
				} else {
					if (!communityTipSettings) {
						console.warn('There are no community tip settings for this file upload...');
					}

					// Prepare file data item and results
					const prepFileParams = getPrepFileParams({
						...uploadStat,
						wrappedEntity
					});

					const { arFSObjects, fileId, fileKey } = await this.prepareFile({
						...prepFileParams,
						prepareArFSObject: (objectMetaData) =>
							this.txPreparer.prepareFileDataDataItem({
								objectMetaData
							}),
						prepareMetaDataArFSObject: (objectMetaData) =>
							this.txPreparer.prepareMetaDataDataItem({
								objectMetaData
							})
					});

					const [fileDataItem, metaDataItem] = arFSObjects;

					dataItems.push(...arFSObjects);
					currentBundleResults.fileResults.push({
						entityId: fileId,
						fileDataTxId: TxID(fileDataItem.id),
						metaDataTxId: TxID(metaDataItem.id),
						fileKey,
						entityName: wrappedEntity.destinationBaseName,
						sourceUri: wrappedEntity.sourceUri
					});
				}
			}

			// Add any metaData data items from over-sized files sent as v2
			dataItems.push(...metaDataDataItems);

			const bundleTx = await this.prepareArFSObjectBundle({
				dataItems,
				rewardSettings: bundleRewardSettings,
				communityTipSettings
			});

			// Drop data items from memory immediately after the bundle has been assembled
			dataItems = [];

			// This bundle is now complete, send it off before starting a new one
			await this.sendTransactionsAsChunks([bundleTx]);

			uploadsCompleted++;

			for (const res of currentBundleResults.fileResults) {
				res.bundledIn = TxID(bundleTx.id);
				results.fileResults.push(res);
			}
			for (const res of currentBundleResults.folderResults) {
				res.bundledIn = TxID(bundleTx.id);
				results.folderResults.push(res);
			}
			results.bundleResults.push({
				bundleTxId: TxID(bundleTx.id),
				communityTipSettings,
				bundleReward: W(bundleTx.reward)
			});
		}

		return results;
	}

	/** @deprecated -- Logic has been moved from ArFSDAO, use TxPreparer methods instead */
	async prepareArFSDataItem({
		objectMetaData,
		excludedTagNames = []
	}: ArFSPrepareDataItemsParams): Promise<DataItem> {
		return excludedTagNames.includes('ArFS')
			? this.txPreparer.prepareFileDataDataItem({
					objectMetaData: objectMetaData as ArFSFileDataPrototype
				})
			: this.txPreparer.prepareMetaDataDataItem({
					objectMetaData: objectMetaData as ArFSEntityMetaDataPrototype
				});
	}

	/** @deprecated -- Logic has been moved from ArFSDAO, use TxPreparer methods instead */
	async prepareArFSObjectBundle({
		dataItems,
		rewardSettings = {},
		communityTipSettings
	}: ArFSPrepareObjectBundleParams): Promise<Transaction> {
		return this.txPreparer.prepareBundleTx({ dataItems, communityTipSettings, rewardSettings });
	}

	/** @deprecated -- Logic has been moved from ArFSDAO, use TxPreparer methods instead */
	async prepareArFSObjectTransaction({
		objectMetaData,
		rewardSettings = {},
		communityTipSettings,
		excludedTagNames = []
	}: ArFSPrepareObjectTransactionParams): Promise<Transaction> {
		return excludedTagNames.includes('ArFS')
			? this.txPreparer.prepareFileDataTx({
					objectMetaData: objectMetaData as ArFSFileDataPrototype,
					rewardSettings,
					communityTipSettings
				})
			: this.txPreparer.prepareMetaDataTx({
					objectMetaData: objectMetaData as ArFSEntityMetaDataPrototype,
					rewardSettings
				});
	}

	async sendTransactionsAsChunks(transactions: Transaction[], resumeChunkUpload = false): Promise<void> {
		// Execute the uploads
		if (!this.dryRun) {
			for (const transaction of transactions) {
				if (!resumeChunkUpload) {
					// Resumed uploads will already have their chunks prepared in order to assert that the data_root is consistent
					await transaction.prepareChunks(transaction.data);
				}

				// Only log progress if total chunks of transaction is greater than the max concurrent chunks setting
				const shouldProgressLog =
					// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
					this.shouldProgressLog && transaction.chunks!.chunks.length > defaultMaxConcurrentChunks;

				const uploaderParams: MultiChunkTxUploaderConstructorParams = {
					transaction,
					gatewayApi: this.gatewayApi,
					progressCallback: shouldProgressLog
						? (pct: number) => {
								// TODO: Test if this is still progress logging, otherwise lift this var into above scope 👍
								let progressLogDebounce = false;

								if (!progressLogDebounce || pct === 100) {
									console.error(`Transaction ${transaction.id} Upload Progress: ${pct}%`);
									progressLogDebounce = true;

									setTimeout(() => {
										progressLogDebounce = false;
									}, 500); // .5 sec debounce
								}
							}
						: undefined
				};

				const transactionUploader = resumeChunkUpload
					? MultiChunkTxUploader.resumeChunkUpload(uploaderParams)
					: new MultiChunkTxUploader(uploaderParams);

				await transactionUploader.batchUploadChunks();
			}
		}
	}

	public async retryV2ArFSPublicFileTransaction({
		wrappedFile,
		arFSDataTxId,
		createMetaDataPlan
	}: ArFSRetryPublicFileUploadParams): Promise<ArFSV2PublicRetryResult> {
		const arFSDataTx = await this.gatewayApi.getTransaction(arFSDataTxId);

		const newMetaDataInfo = createMetaDataPlan
			? await this.createV2PublicFileMetaData({
					wrappedFile,
					arFSDataTxId,
					createMetaDataPlan
				})
			: undefined;

		await this.reSeedV2FileTransaction(wrappedFile, arFSDataTx);

		return {
			communityTipSettings: {
				communityTipTarget: ADDR(arFSDataTx.target),
				communityWinstonTip: W(arFSDataTx.quantity)
			},
			fileDataReward: W(arFSDataTx.reward),
			newMetaDataInfo
		};
	}

	private async createV2PublicFileMetaData({
		createMetaDataPlan,
		wrappedFile,
		arFSDataTxId
	}: Required<ArFSRetryPublicFileUploadParams>): Promise<NewFileMetaDataCreated> {
		const { destinationFolderId, rewardSettings } = createMetaDataPlan;
		const fileId = createMetaDataPlan.fileId ?? EID(v4());

		const fileMetaDataPrototype = ArFSPublicFileMetaDataPrototype.fromFile({
			wrappedFile,
			parentFolderId: destinationFolderId,
			fileId,
			driveId: await this.getDriveIdForFolderId(destinationFolderId),
			dataTxId: arFSDataTxId
		});

		const fileMetaDataTransaction = await this.prepareArFSObjectTransaction({
			objectMetaData: fileMetaDataPrototype,
			rewardSettings
		});

		await this.sendTransactionsAsChunks([fileMetaDataTransaction]);

		return {
			fileId,
			fileMetaDataReward: W(fileMetaDataTransaction.reward),
			metaDataTxId: TxID(fileMetaDataTransaction.id)
		};
	}

	// Retry a single public file transaction
	private async reSeedV2FileTransaction(wrappedFile: ArFSFileToUpload, transaction: Transaction): Promise<void> {
		const dataRootFromGateway = transaction.data_root;

		transaction = await rePrepareV2Tx(transaction, wrappedFile.getFileDataBuffer());
		assertDataRootsMatch(transaction, dataRootFromGateway);

		await this.sendTransactionsAsChunks([transaction], true);
	}

	public async getDriveSignatureInfo(driveId: DriveID, address: ArweaveAddress): Promise<DriveSignatureInfo> {
		const gqlDriveQuery = buildQuery({
			tags: [
				{ name: 'Drive-Id', value: `${driveId}` },
				{ name: 'Entity-Type', value: 'drive' }
			],
			owner: address,
			sort: DESCENDING_ORDER
		});

		const driveTransactions = await this.gatewayApi.gqlRequest(gqlDriveQuery);

		assertDriveEdgesFound(driveId, driveTransactions.edges);

		const drivePrivacyFromTag = driveTransactions.edges[0].node.tags.find(
			(t) => t.name === gqlTagNameRecord.drivePrivacy
		);

		if (drivePrivacyFromTag?.value === 'public') {
			throw new Error('Drive is public');
		}

		const driveSignatureTypeTagData = driveTransactions.edges[0].node.tags.find(
			(t) => t.name === gqlTagNameRecord.signatureType
		);

		const driveSignatureType = driveSignatureTypeTagData?.value
			? parseDriveSignatureType(driveSignatureTypeTagData.value)
			: DriveSignatureType.v1;

		let encryptedSignatureData: { cipherIV: string; encryptedData: Buffer } | undefined;

		if (driveSignatureType === DriveSignatureType.v1) {
			const gqlQuery = buildQuery({
				tags: [
					{ name: 'Entity-Type', value: 'drive-signature' },
					{ name: 'Drive-Id', value: `${driveId}` }
				],
				owner: address,
				sort: DESCENDING_ORDER
			});

			const transactions = await this.gatewayApi.gqlRequest(gqlQuery);

			if (transactions.edges.length > 0) {
				const txId = transactions.edges[0].node.id;
				const cipherIV = transactions.edges[0].node.tags.find((t) => t.name === gqlTagNameRecord.cipherIv);
				const dataTxUrl = `${gatewayUrlForArweave(this.arweave).href}${txId}`;
				const requestConfig: AxiosRequestConfig = {
					method: 'get',
					url: dataTxUrl,
					responseType: 'arraybuffer'
				};
				const response = await axios(requestConfig);
				if (cipherIV) {
					encryptedSignatureData = {
						cipherIV: cipherIV.value,
						encryptedData: Buffer.from(response.data)
					};
				}
			}
		}

		return {
			driveSignatureType,
			encryptedSignatureData
		};
	}

	// Convenience function for known-private use cases
	async getPrivateDrive(driveId: DriveID, driveKey: DriveKey, owner: ArweaveAddress): Promise<ArFSPrivateDrive> {
		const cacheKey = { driveId, driveKey, owner };
		const cachedDrive = this.caches.privateDriveCache.get(cacheKey);
		if (cachedDrive) {
			return cachedDrive;
		}

		const driveSignatureInfo = await this.getDriveSignatureInfo(driveId, owner);
		return this.caches.privateDriveCache.put(
			cacheKey,
			new ArFSPrivateDriveBuilder({
				entityId: driveId,
				key: driveKey,
				owner,
				gatewayApi: this.gatewayApi,
				driveSignatureType: driveSignatureInfo?.driveSignatureType ?? DriveSignatureType.v1
			}).build()
		);
	}

	// Convenience function for known-private use cases
	async getPrivateFolder(folderId: FolderID, driveKey: DriveKey, owner: ArweaveAddress): Promise<ArFSPrivateFolder> {
		const cacheKey = { folderId, driveKey, owner };
		const cachedFolder = this.caches.privateFolderCache.get(cacheKey);
		if (cachedFolder) {
			return cachedFolder;
		}
		return this.caches.privateFolderCache.put(
			cacheKey,
			new ArFSPrivateFolderBuilder(folderId, this.gatewayApi, driveKey, owner).build()
		);
	}

	/**
	 * Drops a file from the cache under every key it may have been put with. Reads put it under the file key
	 * made from the drive key they were given (a metadata key), which is not the file's own key once its
	 * metadata is under a newer drive key than its data, so `fileKey` alone would leave a stale entry.
	 */
	private async forgetPrivateFile(
		fileId: FileID,
		owner: ArweaveAddress,
		driveKey: DriveKey,
		fileKeys: (FileKey | undefined)[] = []
	): Promise<void> {
		const keys: (FileKey | undefined)[] = [...fileKeys];
		const driveKeys: DriveKey[] = [driveKey];
		if (driveKey instanceof RingDriveKey) {
			driveKeys.push(...driveKey.ring.keys.map((v) => new EntityKey(Buffer.from(v.bytes))));
		}
		for (const key of driveKeys) {
			keys.push(await deriveFileKey(`${fileId}`, key));
		}
		for (const fileKey of keys) {
			if (fileKey) {
				this.caches.privateFileCache.remove({ fileId, owner, fileKey });
			}
		}
	}

	async getPrivateFile(fileId: FileID, driveKey: DriveKey, owner: ArweaveAddress): Promise<ArFSPrivateFile> {
		const fileKey = await deriveFileKey(`${fileId}`, driveKey);
		const cacheKey = { fileId, owner, fileKey };
		const cachedFile = this.caches.privateFileCache.get(cacheKey);
		if (cachedFile) {
			return cachedFile;
		}
		return this.caches.privateFileCache.put(
			cacheKey,
			new ArFSPrivateFileBuilder(fileId, this.gatewayApi, driveKey, owner).build()
		);
	}

	async getAllFoldersOfPrivateDrive({
		driveId,
		driveKey,
		owner,
		latestRevisionsOnly = false
	}: ArFSAllPrivateFoldersOfDriveParams): Promise<ArFSPrivateFolder[]> {
		let cursor = '';
		let hasNextPage = true;
		const allFolders: ArFSPrivateFolder[] = [];

		while (hasNextPage) {
			const gqlQuery = buildQuery({
				tags: [
					{ name: 'Drive-Id', value: `${driveId}` },
					{ name: 'Entity-Type', value: 'folder' }
				],
				cursor,
				owner
			});

			const transactions = await this.gatewayApi.gqlRequest(gqlQuery);
			const { edges } = transactions;
			hasNextPage = transactions.pageInfo.hasNextPage;

			// Bounded fan-out: build at most MAX_CONCURRENT_ENTITY_FETCHES folders at a time so a
			// full (1000-edge) page does not put ~1000 metadata GETs on the gateway at once
			// [CORE-9]. Order-preserving and skip-on-broken semantics unchanged.
			const folders = await mapWithConcurrency(
				edges,
				MAX_CONCURRENT_ENTITY_FETCHES,
				async (edge: GQLEdgeInterface) => {
					try {
						cursor = edge.cursor;
						const { node } = edge;
						const folderBuilder = ArFSPrivateFolderBuilder.fromArweaveNode(node, this.gatewayApi, driveKey);
						// Build the folder so that we don't add something invalid to the cache
						const folder = await folderBuilder.build(node);
						const cacheKey = { folderId: folder.entityId, owner, driveKey };
						return this.caches.privateFolderCache.put(cacheKey, Promise.resolve(folder));
					} catch (e) {
						// If the folder is broken, skip it
						if (e instanceof SyntaxError) {
							console.error(`Error building folder. Skipping... Error: ${e}`);
							return null;
						}

						// [decrypt-failed] Honest, distinct reporting of a genuine decryption failure
						// (replaces the old silent skip that masqueraded as invalid metadata via the
						// `Buffer.from('Error')` sentinel). The folder's data could not be decrypted with
						// this drive key. Surface it as a decrypt failure and exclude it from the listing
						// rather than aborting the whole drive listing or emitting a bogus buffer. With
						// AES256-CTR interop in place, only genuinely corrupt / wrong-key folders reach here.
						if (e instanceof EntityDecryptionError) {
							console.error(`[decrypt-failed] Excluding undecryptable folder from listing: ${e.message}`);
							return null;
						}

						throw e;
					}
				}
			);

			// Filter out null values
			const validFolders = folders.filter((f) => f !== null) as ArFSPrivateFolder[];
			allFolders.push(...(await Promise.all(validFolders)));
		}

		return latestRevisionsOnly ? keepLatestRevisions(allFolders) : allFolders;
	}

	async getPrivateFilesWithParentFolderIds(
		folderIDs: FolderID[],
		driveKey: DriveKey,
		owner: ArweaveAddress,
		driveId: DriveID,
		latestRevisionsOnly = false
	): Promise<ArFSPrivateFile[]> {
		let cursor = '';
		let hasNextPage = true;
		const allFiles: ArFSPrivateFile[] = [];

		while (hasNextPage) {
			const gqlQuery = buildQuery({
				tags: [
					{ name: 'Drive-Id', value: `${driveId}` },
					{ name: 'Parent-Folder-Id', value: folderIDs.map((fid) => fid.toString()) },
					{ name: 'Entity-Type', value: 'file' }
				],
				cursor,
				owner
			});

			const transactions = await this.gatewayApi.gqlRequest(gqlQuery);
			const { edges } = transactions;
			hasNextPage = transactions.pageInfo.hasNextPage;
			// Bounded fan-out: build at most MAX_CONCURRENT_ENTITY_FETCHES files at a time so a
			// full (1000-edge) page does not put ~1000 metadata GETs on the gateway at once
			// [CORE-9]. Order-preserving and skip-on-broken semantics unchanged.
			const files = await mapWithConcurrency(
				edges,
				MAX_CONCURRENT_ENTITY_FETCHES,
				async (edge: GQLEdgeInterface) => {
					try {
						const { node } = edge;
						cursor = edge.cursor;
						const fileBuilder = ArFSPrivateFileBuilder.fromArweaveNode(node, this.gatewayApi, driveKey);
						// Build the file so that we don't add something invalid to the cache
						const file = await fileBuilder.build(node);
						const fileKey: FileKey = await deriveFileKey(`${file.fileId}`, driveKey);
						const cacheKey = {
							fileId: file.fileId,
							owner,
							fileKey
						};
						return this.caches.privateFileCache.put(cacheKey, Promise.resolve(file));
					} catch (e) {
						// CORE-6: Tolerate individual broken private files instead of aborting the
						// whole drive listing, so one undecryptable/incomplete file never kills the
						// entire private-drive reconstruction. Three tolerated, per-entity cases:
						//   - EntityDecryptionError: the data could not be decrypted (wrong key /
						//     corrupt / unknown cipher). fileDecrypt() now throws this honest, typed
						//     error instead of returning the old "Error" sentinel buffer (handled just
						//     below in the EntityDecryptionError branch).
						//   - SyntaxError: the data decrypted but the plaintext is not valid JSON.
						//   - InvalidFileStateException: metadata missing required properties.
						// Any other error is re-thrown so genuine/unexpected failures are not masked.
						if (e instanceof SyntaxError) {
							console.error(`Error building file. Skipping... Error: ${e}`);
							return null;
						}

						if (e instanceof InvalidFileStateException) {
							console.error(`Error building file. Skipping... Error: ${e}`);
							return null;
						}

						// [decrypt-failed] Honest, distinct reporting of a genuine decryption failure
						// (replaces the old silent skip that masqueraded as invalid metadata via the
						// `Buffer.from('Error')` sentinel). The file's data could not be decrypted with
						// this drive key. Surface it as a decrypt failure and exclude it from the listing
						// rather than aborting the whole drive listing or emitting a bogus buffer. With
						// AES256-CTR interop in place, only genuinely corrupt / wrong-key files reach here.
						if (e instanceof EntityDecryptionError) {
							console.error(`[decrypt-failed] Excluding undecryptable file from listing: ${e.message}`);
							return null;
						}

						throw e;
					}
				}
			);
			const validFiles = files.filter((f) => f !== null) as ArFSPrivateFile[];
			allFiles.push(...validFiles);
		}
		return latestRevisionsOnly ? keepLatestRevisions(allFiles) : allFiles;
	}

	async getEntitiesInFolder<T extends ArFSFileOrFolderEntity<'file'> | ArFSFileOrFolderEntity<'folder'>>(
		parentFolderId: FolderID,
		owner: ArweaveAddress,
		builder: (
			node: GQLNodeInterface,
			entityType: 'file' | 'folder'
		) =>
			| ArFSFileOrFolderBuilder<'file', ArFSFileOrFolderEntity<'file'>>
			| ArFSFileOrFolderBuilder<'folder', ArFSFileOrFolderEntity<'folder'>>,
		driveId: DriveID,
		latestRevisionsOnly = true,
		filterOnOwner = true
	): Promise<T[]> {
		let cursor = '';
		let hasNextPage = true;
		const allEntities: T[] = [];

		while (hasNextPage) {
			const gqlQuery = buildQuery({
				tags: [
					{ name: 'Drive-Id', value: `${driveId}` },
					{ name: 'Parent-Folder-Id', value: `${parentFolderId}` },
					{ name: 'Entity-Type', value: ['file', 'folder'] }
				],
				cursor,
				owner: filterOnOwner ? owner : undefined
			});

			const transactions = await this.gatewayApi.gqlRequest(gqlQuery);
			const { edges } = transactions;
			hasNextPage = transactions.pageInfo.hasNextPage;

			// Bounded fan-out: build at most MAX_CONCURRENT_ENTITY_FETCHES entities at a time so a
			// full (1000-edge) page does not put ~1000 metadata GETs on the gateway at once
			// [CORE-9]. Order-preserving and reject-on-any-failure semantics unchanged.
			const folders = (await mapWithConcurrency(
				edges,
				MAX_CONCURRENT_ENTITY_FETCHES,
				async (edge: GQLEdgeInterface) => {
					const { node } = edge;
					cursor = edge.cursor;
					const { tags } = node;

					// Check entityType to determine which builder to use
					const entityType = tags.find((t) => t.name === 'Entity-Type')?.value;
					if (!entityType || (entityType !== 'file' && entityType !== 'folder')) {
						throw new Error('Entity-Type tag is missing or invalid!');
					}

					return builder(node, entityType).build(node);
				}
			)) as T[];

			allEntities.push(...folders);
		}
		return latestRevisionsOnly ? keepLatestRevisions(allEntities) : allEntities;
	}

	async getPrivateEntitiesInFolder(
		parentFolderId: FolderID,
		owner: ArweaveAddress,
		driveKey: DriveKey,
		driveId: DriveID,
		latestRevisionsOnly = true
	): Promise<(ArFSPrivateFile | ArFSPrivateFolder)[]> {
		return this.getEntitiesInFolder(
			parentFolderId,
			owner,
			(node, entityType) =>
				entityType === 'folder'
					? ArFSPrivateFolderBuilder.fromArweaveNode(node, this.gatewayApi, driveKey)
					: ArFSPrivateFileBuilder.fromArweaveNode(node, this.gatewayApi, driveKey),
			driveId,
			latestRevisionsOnly
		);
	}

	async getPublicEntitiesInFolder(
		parentFolderId: FolderID,
		owner: ArweaveAddress,
		driveId: DriveID,
		latestRevisionsOnly = true
	): Promise<(ArFSPublicFile | ArFSPublicFolder)[]> {
		return this.getEntitiesInFolder(
			parentFolderId,
			owner,
			(node, entityType) =>
				entityType === 'folder'
					? ArFSPublicFolderBuilder.fromArweaveNode(node, this.gatewayApi)
					: ArFSPublicFileBuilder.fromArweaveNode(node, this.gatewayApi),
			driveId,
			latestRevisionsOnly
		);
	}

	async getChildrenFolderIds(
		folderId: FolderID,
		allFolderEntitiesOfDrive: ArFSFileOrFolderEntity<'folder'>[]
	): Promise<FolderID[]> {
		const hierarchy = FolderHierarchy.newFromEntities(allFolderEntitiesOfDrive);
		return hierarchy.folderIdSubtreeFromFolderId(folderId, Number.MAX_SAFE_INTEGER);
	}

	async getPrivateEntityNamesInFolder(
		folderId: FolderID,
		owner: ArweaveAddress,
		driveKey: DriveKey,
		driveId: DriveID
	): Promise<string[]> {
		const childrenOfFolder = await this.getPrivateEntitiesInFolder(folderId, owner, driveKey, driveId, true);
		return childrenOfFolder.map(entityToNameMap);
	}

	async getPublicEntityNamesInFolder(folderId: FolderID, owner: ArweaveAddress, driveId: DriveID): Promise<string[]> {
		const childrenOfFolder = await this.getPublicEntitiesInFolder(folderId, owner, driveId, true);
		return childrenOfFolder.map(entityToNameMap);
	}

	async getPublicNameConflictInfoInFolder(
		folderId: FolderID,
		owner: ArweaveAddress,
		driveId: DriveID
	): Promise<NameConflictInfo> {
		const cacheKey = { folderId, owner };
		const cachedConflictInfo = this.caches.publicConflictCache.get(cacheKey);
		if (cachedConflictInfo) {
			return cachedConflictInfo;
		}

		return this.caches.publicConflictCache.put(
			cacheKey,
			(async () => {
				const childrenOfFolder = await this.getPublicEntitiesInFolder(folderId, owner, driveId, true);
				return {
					files: childrenOfFolder.filter(fileFilter).map(fileConflictInfoMap),
					folders: childrenOfFolder.filter(folderFilter).map(folderToNameAndIdMap)
				};
			})()
		);
	}

	async getPrivateNameConflictInfoInFolder(
		folderId: FolderID,
		owner: ArweaveAddress,
		driveKey: DriveKey,
		driveId: DriveID
	): Promise<NameConflictInfo> {
		const cacheKey = { folderId, owner, driveKey };
		const cachedConflictInfo = this.caches.privateConflictCache.get(cacheKey);
		if (cachedConflictInfo) {
			return cachedConflictInfo;
		}

		return this.caches.privateConflictCache.put(
			cacheKey,
			(async () => {
				const childrenOfFolder = await this.getPrivateEntitiesInFolder(
					folderId,
					owner,
					driveKey,
					driveId,
					true
				);
				// Hack to deal with potential typescript bug
				const files = childrenOfFolder.filter(fileFilter) as ArFSPrivateFile[];
				const folders = childrenOfFolder.filter(folderFilter) as ArFSPrivateFolder[];
				return {
					files: files.map(fileConflictInfoMap),
					folders: folders.map(folderToNameAndIdMap)
				};
			})()
		);
	}

	async getPrivateChildrenFolderIds({
		folderId,
		driveId,
		driveKey,
		owner
	}: ArFSGetPrivateChildFolderIdsParams): Promise<FolderID[]> {
		return this.getChildrenFolderIds(
			folderId,
			await this.getAllFoldersOfPrivateDrive({ driveId, driveKey, owner, latestRevisionsOnly: true })
		);
	}

	async getPublicChildrenFolderIds({
		folderId,
		owner,
		driveId
	}: ArFSGetPublicChildFolderIdsParams): Promise<FolderID[]> {
		return this.getChildrenFolderIds(
			folderId,
			await this.getAllFoldersOfPublicDrive({ driveId, owner, latestRevisionsOnly: true })
		);
	}

	public async isPublicDrive(driveId: DriveID, address: ArweaveAddress): Promise<boolean> {
		const gqlQuery = buildQuery({
			tags: [
				{ name: 'Entity-Type', value: 'drive' },
				{ name: 'Drive-Id', value: `${driveId}` }
			],
			owner: address,
			sort: DESCENDING_ORDER
		});

		const transactions = await this.gatewayApi.gqlRequest(gqlQuery);

		assertDriveEdgesFound(driveId, transactions.edges);

		const drivePrivacyFromTag = transactions.edges[0].node.tags.find(
			(t) => t.name === gqlTagNameRecord.drivePrivacy
		);

		return drivePrivacyFromTag?.value === 'public';
	}

	public async assertDrivePrivacy(driveId: DriveID, address: ArweaveAddress, driveKey?: DriveKey): Promise<void> {
		const _isPublicDrive = await this.isPublicDrive(driveId, address);

		// Private drive uploads require a drive key
		if (!_isPublicDrive && !driveKey) {
			throw new Error(errorMessage.privateDriveRequiresDriveKey);
		}

		if (_isPublicDrive && driveKey) {
			throw new Error(errorMessage.publicDriveDoesNotRequireDriveKey);
		}
	}

	public async getOwnerAndAssertDrive(driveId: DriveID, driveKey?: DriveKey): Promise<ArweaveAddress> {
		const cachedOwner = this.caches.ownerCache.get(driveId);
		if (cachedOwner) {
			return cachedOwner;
		}

		return this.caches.ownerCache.put(
			driveId,
			(async () => {
				const gqlQuery = buildQuery({
					tags: [
						{ name: 'Entity-Type', value: 'drive' },
						{ name: 'Drive-Id', value: `${driveId}` }
					],
					sort: ASCENDING_ORDER
				});
				const transactions = await this.gatewayApi.gqlRequest(gqlQuery);
				const edges: GQLEdgeInterface[] = transactions.edges;

				if (!edges.length) {
					throw new Error(`Could not find a transaction with "Drive-Id": ${driveId}`);
				}

				const edgeOfFirstDrive = edges[0];
				const driveOwnerAddress = edgeOfFirstDrive.node.owner.address;
				const driveOwner = new ArweaveAddress(driveOwnerAddress);

				const drivePrivacy: DrivePrivacy = driveKey ? 'private' : 'public';
				const drivePrivacyFromTag = edgeOfFirstDrive.node.tags.find((t) => t.name === 'Drive-Privacy');

				if (!drivePrivacyFromTag) {
					throw new Error('Target drive has no "Drive-Privacy" tag!');
				}

				if (drivePrivacyFromTag.value !== drivePrivacy) {
					throw new Error(`Target drive is not a ${drivePrivacy} drive!`);
				}

				if (driveKey) {
					const cipherIVFromTag = edgeOfFirstDrive.node.tags.find((t) => t.name === 'Cipher-IV');
					if (!cipherIVFromTag) {
						throw new Error('Target private drive has no "Cipher-IV" tag!');
					}

					const driveDataBuffer = await this.gatewayApi.getTxData(TxID(edgeOfFirstDrive.node.id));
					try {
						// Attempt to decrypt drive to assert drive key is correct
						await driveDecrypt(cipherIVFromTag.value, driveKey, driveDataBuffer);
					} catch {
						throw new Error('Provided drive key or password could not decrypt target private drive!');
					}
				}

				return driveOwner;
			})()
		);
	}

	/**
	 * Lists the children of certain private folder
	 * @param {FolderID} folderId the folder ID to list children of
	 * @param {DriveKey} driveKey the drive key used for drive and folder data decryption and file key derivation
	 * @param {number} maxDepth a non-negative integer value indicating the depth of the folder tree to list where 0 = this folder's contents only
	 * @param {boolean} includeRoot whether or not folderId's folder data should be included in the listing
	 * @param {ArweaveAddress} owner the arweave address of the wallet which owns the drive
	 * @param withPathsFactory a factory function used to map the returned entities into
	 * @returns {Promise<(ArFSPrivateFolderWithPaths | ArFSPrivateFileWithPaths)[]>} an array representation of the children and parent folder
	 */
	async listPrivateFolder({
		folderId,
		driveKey,
		maxDepth,
		includeRoot,
		owner,
		useSnapshots,
		useDriveState,
		withPathsFactory = privateEntityWithPathsKeylessFactory
	}: ArFSListPrivateFolderParams): Promise<(ArFSPrivateFolderWithPaths | ArFSPrivateFileWithPaths)[]> {
		if (!Number.isInteger(maxDepth) || maxDepth < 0) {
			throw new Error('maxDepth should be a non-negative integer!');
		}

		const folder = await this.getPrivateFolder(folderId, driveKey, owner);

		// Fetch all of the folder entities within the drive
		const { hierarchy, childFiles, childFolders } = await this.separatedHierarchyOfFolder(
			folder,
			owner,
			driveKey,
			maxDepth,
			useSnapshots,
			useDriveState
		);

		if (includeRoot) {
			childFolders.unshift(folder);
		}

		const children: (ArFSPrivateFolder | ArFSPrivateFile)[] = [];
		for (const en of childFolders) {
			children.push(en);
		}
		for (const en of childFiles) {
			children.push(en);
		}

		const entitiesWithPath = children.map((entity) => withPathsFactory(entity, hierarchy, driveKey));
		return entitiesWithPath;
	}

	/**
	 * The right key for a private drive and a password: fetches the drive's metadata and tries each key the
	 * password can make (the original HKDF key, then ArFS 0.16 `argon2id-v1` for Signature-Type 2 drives) until
	 * one decrypts it. The `Drive-Key-Derivation` tag is only a hint and is not required. Pass the result as the
	 * `driveKey` of any private drive operation; it carries the drive's key derivation so renames keep the tag.
	 *
	 * @throws when the password is wrong, or (DrivePasswordHashError) when Argon2id could not run
	 */
	async getPrivateDriveKey(driveId: DriveID, password: string, owner?: ArweaveAddress): Promise<DriveKey> {
		if (!this.wallet) {
			throw new Error('Wallet is required to derive a drive key from a password');
		}
		const wallet = this.wallet as JWKWallet;
		owner = owner ?? (await wallet.getAddress());

		const driveTransactions = await this.gatewayApi.gqlRequest(
			buildQuery({
				tags: [
					{ name: 'Drive-Id', value: `${driveId}` },
					{ name: 'Entity-Type', value: 'drive' }
				],
				owner,
				sort: DESCENDING_ORDER
			})
		);
		assertDriveEdgesFound(driveId, driveTransactions.edges);

		const { node } = driveTransactions.edges[0];
		const tag = (name: string) => node.tags.find((t) => t.name === name)?.value;
		if (tag(gqlTagNameRecord.drivePrivacy) === 'public') {
			throw new Error('Drive is public');
		}
		let cipherIV = tag(gqlTagNameRecord.cipherIv);
		if (!cipherIV) {
			throw new Error('Target private drive has no "Cipher-IV" tag!');
		}
		let cipher = tag('Cipher') ?? undefined;

		const signatureInfo = await this.getDriveSignatureInfo(driveId, owner);

		// A drive whose password was changed: the password opens its drive-key records, and so every key.
		// Records the user named to ignore are left out, as if the drive didn't have them.
		const fetched = await fetchDriveKeyRecords(
			this.gatewayApi,
			`${driveId}`,
			`${owner}`,
			this.ignoredRecordsSnapshot()
		);
		const ringKey = await openDriveKeyRecordsWithPassword({
			password,
			wallet,
			driveId: `${driveId}`,
			records: fetched
		});
		// The records of a password change given up count for nothing (ArweaveFS.md, "Orphaned records")
		const records = await withoutOrphanedRecords({
			gatewayApi: this.gatewayApi,
			driveId: `${driveId}`,
			owner: `${owner}`,
			records: fetched,
			held: (keyId) => ringKey?.ring.byId(keyId) !== undefined,
			// The newest drive entity, read above, names a key in use: its records stay, whatever the lookup says
			inUse: [tag(DRIVE_KEY_ID_TAG)],
			// Kept for later writes only once the password is found right, below
			remember: false
		});
		// Kept on the key: a write checks them again, and refuses if any is no longer listed as given up
		const orphaned = fetched.filter((r) => !records.includes(r)).map((r) => r.txId);
		const orphanParams = { gatewayApi: this.gatewayApi, owner: `${owner}`, driveId: `${driveId}` };
		if (ringKey) {
			// The password opened a record: it is right
			rememberOrphanedRecords(orphanParams, orphaned);
			// Records it doesn't open (another password's, or junk) don't stop it reading: the key is not
			// whole, so writes refuse until the user opens or ignores them (ArweaveFS.md, "Rules for a reader")
			const unopened = ringKey.unopenedTxIds.filter((id) => records.some((r) => r.txId === id));
			return orphaned.length === 0
				? ringKey
				: new RingDriveKey(
						ringKey.ring,
						unopened.length === 0,
						getDriveSignatureType(ringKey),
						getDriveKeyDerivation(ringKey),
						unopened,
						orphaned
					);
		}

		// Its first entry is under the original key whatever was written since: an old password opens that
		// one, and is told the password changed rather than that it is wrong.
		let data: Buffer;
		if (records.length > 0) {
			const earliest = await this.gatewayApi.gqlRequest(
				buildQuery({
					tags: [
						{ name: 'Drive-Id', value: `${driveId}` },
						{ name: 'Entity-Type', value: 'drive' }
					],
					owner,
					sort: ASCENDING_ORDER,
					first: 1
				})
			);
			assertDriveEdgesFound(driveId, earliest.edges);
			const first = earliest.edges[0].node;
			const firstTag = (name: string) => first.tags.find((t) => t.name === name)?.value;
			cipherIV = firstTag(gqlTagNameRecord.cipherIv) ?? cipherIV;
			cipher = firstTag('Cipher') ?? undefined;
			data = await this.gatewayApi.getTxData(TxID(first.id));
		} else {
			data = await this.gatewayApi.getTxData(TxID(node.id));
		}

		// The drive entity the password is tried on is GCM only: any other tag is not a verdict on the password.
		// Checked here, not up front: a drive whose password was changed opens through its records above, so a
		// relabelled newest entity can't stop it.
		assertDriveCipher(cipher);
		const opened = await openDriveWithPassword({
			password,
			wallet,
			driveId,
			driveSignatureType: signatureInfo.driveSignatureType,
			encryptedSignatureData: signatureInfo.encryptedSignatureData,
			attempt: async (key) => {
				await driveDecrypt(cipherIV, key, data, cipher);
				return true;
			}
		});
		if (!opened) {
			throw new Error('Incorrect password: it could not decrypt the target private drive!');
		}
		rememberOrphanedRecords(orphanParams, orphaned);
		if (records.length > 0) {
			// The password makes the original key but opens no record: it was changed. The original key
			// reads what was written before the change and never writes.
			throw new DrivePasswordChangedError(
				`${driveId}`,
				opened.driveKey,
				records.map((r) => r.txId),
				orphaned
			);
		}
		if (orphaned.length > 0) {
			return new RingDriveKey(
				DriveKeyRing.original(opened.driveKey.keyData),
				true,
				getDriveSignatureType(opened.driveKey),
				getDriveKeyDerivation(opened.driveKey),
				[],
				orphaned
			);
		}
		return opened.driveKey;
	}

	async assertValidPassword(password: string): Promise<void> {
		if (!this.wallet) {
			throw new Error('Wallet is required for password validation');
		}
		const wallet = this.wallet;
		const walletAddress = await wallet.getAddress();
		const query = buildQuery({
			tags: [
				{ name: 'Entity-Type', value: 'drive' },
				{ name: 'Drive-Privacy', value: 'private' }
			],
			owner: walletAddress,
			sort: ASCENDING_ORDER
		});
		const transactions = await this.gatewayApi.gqlRequest(query);
		const { edges } = transactions;
		if (!edges.length) {
			// No drive has been created for this wallet
			return;
		}
		const { node }: { node: GQLNodeInterface } = edges[0];
		const safeDriveBuilder = SafeArFSDriveBuilder.fromArweaveNode(
			node,
			this.gatewayApi,
			new PrivateKeyData({ password, wallet: this.wallet as JWKWallet })
		);
		const safelyBuiltDrive = await safeDriveBuilder.build();
		if (
			safelyBuiltDrive.name === ENCRYPTED_DATA_PLACEHOLDER ||
			`${safelyBuiltDrive.rootFolderId}` === ENCRYPTED_DATA_PLACEHOLDER
		) {
			throw new Error(`Invalid password! Please type the same as your other private drives!`);
		}
	}

	async getPrivateTransactionCipherIV(txId: TransactionID): Promise<CipherIV> {
		const results = await this.getCipherIVOfPrivateTransactionIDs([txId]);
		if (results.length !== 1) {
			throw new Error(`Could not fetch the CipherIV for transaction with id: ${txId}`);
		}
		const [fileCipherIvResult] = results;
		return fileCipherIvResult.cipherIV;
	}

	async getCipherIVOfPrivateTransactionIDs(txIDs: TransactionID[]): Promise<CipherIVQueryResult[]> {
		if (!this.wallet) {
			throw new Error('Wallet is required for fetching private transaction CipherIVs');
		}
		const result: CipherIVQueryResult[] = [];
		const wallet = this.wallet;
		const walletAddress = await wallet.getAddress();
		let cursor = '';
		let hasNextPage = true;
		while (hasNextPage) {
			const query = buildQuery({
				tags: [],
				owner: walletAddress,
				ids: txIDs,
				cursor
			});
			const transactions = await this.gatewayApi.gqlRequest(query);
			const { edges } = transactions;
			hasNextPage = transactions.pageInfo.hasNextPage;
			if (!edges.length) {
				throw new Error(`No such private transactions with IDs: "${txIDs}"`);
			}
			edges.forEach((edge) => {
				cursor = edge.cursor;
				const { node } = edge;
				const { tags } = node;
				const txId = TxID(node.id);
				const cipherIVTag = tags.find((tag) => tag.name === 'Cipher-IV');
				if (!cipherIVTag) {
					throw new Error("The private file doesn't have a valid Cipher-IV");
				}
				const cipherIV = cipherIVTag.value;
				// Read the data transaction's own Cipher tag so streaming decryption can branch
				// GCM (auth tag) vs CTR (no auth tag). ardrive-web writes AES256-CTR for streamed
				// (large) file data even though the file's METADATA is AES256-GCM, so this must
				// come from the data tx, not the metadata entity. Absent => GCM default.
				const cipher = tags.find((tag) => tag.name === 'Cipher')?.value;
				const driveKeyId = tags.find((tag) => tag.name === DRIVE_KEY_ID_TAG)?.value;
				result.push({ txId, cipherIV, cipher, driveKeyId });
			});
		}
		return result;
	}

	/**
	 * Returns the data stream of a private file
	 * @param privateFile - the entity of the data to be download
	 * @returns {Promise<Readable>}
	 */
	async getPrivateDataStream(privateFile: ArFSPrivateFile): Promise<Readable> {
		// Range-calc note (CTR safety): `encryptedDataSize` = plaintextSize + authTagLength (it
		// models a trailing GCM auth tag), and this range subtracts `authTagLength` back off — so the
		// requested range is exactly [0, plaintextSize). For GCM that is the ciphertext MINUS its
		// trailing tag (fetched separately by getAuthTagForPrivateFile). For CTR the +authTagLength in
		// `encryptedDataSize` and the -authTagLength here CANCEL: a CTR tx has no tag and its
		// ciphertext length == plaintextSize, so this range spans the FULL CTR ciphertext. The
		// cancellation is deliberate and load-bearing — do NOT "simplify" it away.
		const dataLength = privateFile.encryptedDataSize;
		const authTagIndex = +dataLength - authTagLength;
		const dataTxUrl = `${gatewayUrlForArweave(this.arweave).href}${privateFile.dataTxId}`;
		const requestConfig: AxiosRequestConfig = {
			method: 'get',
			url: dataTxUrl,
			responseType: 'stream',
			headers: {
				Range: `bytes=0-${+authTagIndex - 1}`
			}
		};
		const response = await axios(requestConfig);
		return response.data;
	}

	async getAuthTagForPrivateFile(privateFile: ArFSPrivateFile): Promise<Buffer> {
		const dataLength = privateFile.encryptedDataSize;
		const authTagIndex = +dataLength - authTagLength;
		const response = await axios({
			method: 'GET',
			url: `${gatewayUrlForArweave(this.arweave).href}${privateFile.dataTxId}`,
			headers: {
				Range: `bytes=${authTagIndex}-${+dataLength - 1}`
			},
			responseType: 'arraybuffer'
		});
		const { data }: { data: Buffer } = response;
		if (data.length === authTagLength) {
			return data;
		}
		throw new Error(
			`The retrieved auth tag does not have the length of ${authTagLength} bytes, but instead: ${data.length}`
		);
	}

	public async renamePublicFile({
		file,
		newName,
		metadataRewardSettings
	}: ArFSRenamePublicFileParams): Promise<ArFSRenamePublicFileResult> {
		const entityId = file.fileId;
		const objectMetaData = new ArFSPublicFileMetaDataPrototype(
			new ArFSPublicFileMetadataTransactionData(
				newName,
				file.size,
				file.lastModifiedDate,
				file.dataTxId,
				file.dataContentType,
				file.customMetaDataJson
			),
			file.driveId,
			entityId,
			file.parentFolderId,
			file.customMetaDataGqlTags
		);

		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			objectMetaData,
			metadataRewardSettings
		);

		// Invalidate any cached entry
		const owner = await this.getDriveOwnerForFileId(entityId);
		this.caches.publicFileCache.remove({ fileId: entityId, owner });

		return {
			entityId,
			metaDataTxId: id,
			metaDataTxReward: metadataRewardSettings?.reward,
			dataCaches,
			fastFinalityIndexes
		};
	}

	public async renamePrivateFile({
		file,
		newName,
		metadataRewardSettings,
		driveKey
	}: ArFSRenamePrivateFileParams): Promise<ArFSRenamePrivateFileResult> {
		const entityId = file.fileId;
		driveKey = await this.driveKeyForWriting(file.driveId, driveKey);
		const objectMetaData = new ArFSPrivateFileMetaDataPrototype(
			await ArFSPrivateFileMetadataTransactionData.from(
				newName,
				file.size,
				file.lastModifiedDate,
				file.dataTxId,
				file.dataContentType,
				entityId,
				driveKey,
				file.customMetaDataJson,
				undefined,
				file.fileKey
			),
			file.driveId,
			entityId,
			file.parentFolderId,
			file.customMetaDataGqlTags
		);

		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			objectMetaData,
			metadataRewardSettings
		);

		// Invalidate any cached entry
		const owner = await this.getDriveOwnerForFileId(entityId);
		await this.forgetPrivateFile(entityId, owner, driveKey, [file.fileKey]);

		return {
			entityId,
			metaDataTxId: id,
			metaDataTxReward: metadataRewardSettings?.reward,
			fileKey: file.fileKey,
			dataCaches,
			fastFinalityIndexes
		};
	}

	public async renamePublicFolder({
		folder,
		newName,
		metadataRewardSettings
	}: ArFSRenamePublicFolderParams): Promise<ArFSRenamePublicFolderResult> {
		const objectMetaData = new ArFSPublicFolderMetaDataPrototype(
			new ArFSPublicFolderTransactionData(newName, folder.customMetaDataJson),
			folder.driveId,
			folder.entityId,
			folder.parentFolderId,
			folder.customMetaDataGqlTags
		);

		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			objectMetaData,
			metadataRewardSettings
		);

		// Invalidate any cached entry
		const owner = await this.getDriveOwnerForFolderId(folder.entityId);
		this.caches.publicFolderCache.remove({ folderId: folder.entityId, owner });

		return {
			entityId: folder.folderId,
			metaDataTxId: id,
			metaDataTxReward: metadataRewardSettings?.reward,
			dataCaches,
			fastFinalityIndexes
		};
	}

	public async renamePrivateFolder({
		folder,
		newName,
		metadataRewardSettings,
		driveKey
	}: ArFSRenamePrivateFolderParams): Promise<ArFSRenamePrivateFolderResult> {
		driveKey = await this.driveKeyForWriting(folder.driveId, driveKey);
		const objectMetaData = new ArFSPrivateFolderMetaDataPrototype(
			folder.driveId,
			folder.entityId,
			await ArFSPrivateFolderTransactionData.from(newName, driveKey, folder.customMetaDataJson),
			folder.parentFolderId,
			folder.customMetaDataGqlTags
		);

		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			objectMetaData,
			metadataRewardSettings
		);

		// Invalidate any cached entry
		const owner = await this.getDriveOwnerForFolderId(folder.entityId);
		this.caches.privateFolderCache.remove({ folderId: folder.entityId, owner, driveKey });

		return {
			entityId: folder.folderId,
			metaDataTxId: id,
			metaDataTxReward: metadataRewardSettings?.reward,
			driveKey,
			dataCaches,
			fastFinalityIndexes
		};
	}

	// Hide/unhide: writes a new metadata revision that only flips `isHidden`. Structurally a no-op
	// rename — the entity's name, size, dataTxId and (critically) lastModifiedDate are re-written
	// unchanged, so downstream edit-detection that keys on lastModifiedDate sees no change.
	public async hidePublicFile({
		file,
		isHidden,
		metadataRewardSettings
	}: ArFSHidePublicFileParams): Promise<ArFSRenamePublicFileResult> {
		const entityId = file.fileId;
		const objectMetaData = new ArFSPublicFileMetaDataPrototype(
			new ArFSPublicFileMetadataTransactionData(
				file.name,
				file.size,
				file.lastModifiedDate,
				file.dataTxId,
				file.dataContentType,
				file.customMetaDataJson,
				isHidden
			),
			file.driveId,
			entityId,
			file.parentFolderId,
			file.customMetaDataGqlTags
		);

		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			objectMetaData,
			metadataRewardSettings
		);

		// Invalidate any cached entry
		const owner = await this.getDriveOwnerForFileId(entityId);
		this.caches.publicFileCache.remove({ fileId: entityId, owner });

		return {
			entityId,
			metaDataTxId: id,
			metaDataTxReward: metadataRewardSettings?.reward,
			dataCaches,
			fastFinalityIndexes
		};
	}

	public async hidePrivateFile({
		file,
		isHidden,
		metadataRewardSettings,
		driveKey
	}: ArFSHidePrivateFileParams): Promise<ArFSRenamePrivateFileResult> {
		const entityId = file.fileId;
		driveKey = await this.driveKeyForWriting(file.driveId, driveKey);
		const objectMetaData = new ArFSPrivateFileMetaDataPrototype(
			await ArFSPrivateFileMetadataTransactionData.from(
				file.name,
				file.size,
				file.lastModifiedDate,
				file.dataTxId,
				file.dataContentType,
				entityId,
				driveKey,
				file.customMetaDataJson,
				isHidden,
				file.fileKey
			),
			file.driveId,
			entityId,
			file.parentFolderId,
			file.customMetaDataGqlTags
		);

		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			objectMetaData,
			metadataRewardSettings
		);

		// Invalidate any cached entry
		const owner = await this.getDriveOwnerForFileId(entityId);
		await this.forgetPrivateFile(entityId, owner, driveKey, [file.fileKey]);

		return {
			entityId,
			metaDataTxId: id,
			metaDataTxReward: metadataRewardSettings?.reward,
			fileKey: file.fileKey,
			dataCaches,
			fastFinalityIndexes
		};
	}

	public async hidePublicFolder({
		folder,
		isHidden,
		metadataRewardSettings
	}: ArFSHidePublicFolderParams): Promise<ArFSRenamePublicFolderResult> {
		const objectMetaData = new ArFSPublicFolderMetaDataPrototype(
			new ArFSPublicFolderTransactionData(folder.name, folder.customMetaDataJson, isHidden),
			folder.driveId,
			folder.entityId,
			folder.parentFolderId,
			folder.customMetaDataGqlTags
		);

		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			objectMetaData,
			metadataRewardSettings
		);

		// Invalidate any cached entry
		const owner = await this.getDriveOwnerForFolderId(folder.entityId);
		this.caches.publicFolderCache.remove({ folderId: folder.entityId, owner });

		return {
			entityId: folder.folderId,
			metaDataTxId: id,
			metaDataTxReward: metadataRewardSettings?.reward,
			dataCaches,
			fastFinalityIndexes
		};
	}

	public async hidePrivateFolder({
		folder,
		isHidden,
		metadataRewardSettings,
		driveKey
	}: ArFSHidePrivateFolderParams): Promise<ArFSRenamePrivateFolderResult> {
		driveKey = await this.driveKeyForWriting(folder.driveId, driveKey);
		const objectMetaData = new ArFSPrivateFolderMetaDataPrototype(
			folder.driveId,
			folder.entityId,
			await ArFSPrivateFolderTransactionData.from(folder.name, driveKey, folder.customMetaDataJson, isHidden),
			folder.parentFolderId,
			folder.customMetaDataGqlTags
		);

		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			objectMetaData,
			metadataRewardSettings
		);

		// Invalidate any cached entry
		const owner = await this.getDriveOwnerForFolderId(folder.entityId);
		this.caches.privateFolderCache.remove({ folderId: folder.entityId, owner, driveKey });

		return {
			entityId: folder.folderId,
			metaDataTxId: id,
			metaDataTxReward: metadataRewardSettings?.reward,
			driveKey,
			dataCaches,
			fastFinalityIndexes
		};
	}

	public async renamePublicDrive({
		drive,
		newName,
		metadataRewardSettings
	}: ArFSRenamePublicDriveParams): Promise<ArFSRenamePublicDriveResult> {
		const objectMetaData = new ArFSPublicDriveMetaDataPrototype(
			new ArFSPublicDriveTransactionData(newName, drive.rootFolderId, drive.customMetaDataJson),
			drive.driveId,
			drive.customMetaDataGqlTags
		);

		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			objectMetaData,
			metadataRewardSettings
		);

		// Invalidate any cached entry
		const owner = await this.getOwnerForDriveId(drive.driveId);
		this.caches.publicDriveCache.remove({ driveId: drive.driveId, owner });

		return {
			entityId: drive.driveId,
			metaDataTxId: id,
			metaDataTxReward: metadataRewardSettings?.reward,
			dataCaches,
			fastFinalityIndexes
		};
	}

	public async renamePrivateDrive({
		drive,
		newName,
		metadataRewardSettings,
		driveKey
	}: ArFSRenamePrivateDriveParams): Promise<ArFSRenamePrivateDriveResult> {
		driveKey = await this.driveKeyForWriting(drive.driveId, driveKey);
		const objectMetaData = new ArFSPrivateDriveMetaDataPrototype(
			drive.driveId,
			await ArFSPrivateDriveTransactionData.from(
				newName,
				drive.rootFolderId,
				withDriveKeyDerivation(driveKey, drive.driveKeyDerivation),
				drive.customMetaDataJson
			),
			drive.customMetaDataGqlTags
		);

		const { id, dataCaches, fastFinalityIndexes } = await this.uploadMetaData(
			objectMetaData,
			metadataRewardSettings
		);

		// Invalidate any cached entry
		const owner = await this.getOwnerForDriveId(drive.driveId);
		this.caches.privateDriveCache.remove({ driveId: drive.driveId, owner, driveKey });

		return {
			entityId: drive.driveId,
			metaDataTxId: id,
			metaDataTxReward: metadataRewardSettings?.reward,
			driveKey,
			dataCaches,
			fastFinalityIndexes
		};
	}

	async downloadPrivateFolder({
		folderId,
		destFolderPath,
		customFolderName,
		maxDepth,
		driveKey,
		owner,
		useSnapshots,
		useDriveState
	}: ArFSDownloadPrivateFolderParams): Promise<void> {
		const privateFolder = await this.getPrivateFolder(folderId, driveKey, owner);

		// Fetch all file and folder entities within all Folders of the drive
		const { hierarchy, childFiles, childFolders } = await this.separatedHierarchyOfFolder(
			privateFolder,
			owner,
			driveKey,
			maxDepth,
			useSnapshots,
			useDriveState
		);
		const folderWrapper = new ArFSFolderToDownload(
			privateEntityWithPathsKeylessFactory(privateFolder, hierarchy),
			customFolderName
		);

		// Fetch the file CipherIVs
		const fileDataTxIDs = childFiles.map((file) => file.dataTxId);
		const fileCipherIVResults = await this.getCipherIVOfPrivateTransactionIDs(fileDataTxIDs);
		const cipherIVMap: Record<string, CipherIVQueryResult> = fileCipherIVResults.reduce((accumulator, ivResult) => {
			return Object.assign(accumulator, { [`${ivResult.txId}`]: ivResult });
		}, {});

		const foldersWithPath = [privateFolder, ...childFolders]
			.map((folder) => privateEntityWithPathsKeylessFactory(folder, hierarchy))
			.sort((a, b) => alphabeticalOrder(a.path, b.path));

		// Iteratively download all child files in the hierarchy
		for (const folder of foldersWithPath) {
			// assert the existence of the folder on disk
			const relativeFolderPath = folderWrapper.getRelativePathOf(folder.path);
			const absoluteLocalFolderPath = joinPath(destFolderPath, relativeFolderPath);
			folderWrapper.ensureFolderExistence(absoluteLocalFolderPath);

			// download child files into the folder with bounded concurrency so at
			// most DEFAULT_DOWNLOAD_CONCURRENCY downloads are ever in flight at once
			const childrenFiles = childFiles.filter(
				(file) => `${file.parentFolderId}` === `${folder.entityId}` /* FIXME: use the `equals` method */
			);
			await mapWithConcurrency(childrenFiles, DEFAULT_DOWNLOAD_CONCURRENCY, async (file) => {
				const relativeFilePath = folderWrapper.getRelativePathOf(
					privateEntityWithPathsKeylessFactory(file, hierarchy).path
				);
				const absoluteLocalFilePath = joinPath(destFolderPath, relativeFilePath);

				const fileCipherIVResult = cipherIVMap[`${file.dataTxId}`];
				if (!fileCipherIVResult) {
					throw new Error(`Could not find the CipherIV for the private file with ID ${file.fileId}`);
				}
				// The key the file's metadata gives its data: after a password change, the data may be under
				// an earlier drive key than the one given.
				const fileKey = file.fileKey ?? (await deriveFileKey(`${file.fileId}`, driveKey));
				await this.checkPrivateDataKey({ ...file, fileKey }, driveKey, fileCipherIVResult, owner);
				const dataStream = await this.getPrivateDataStream(file);
				// AES256-CTR (ardrive-web streamed large files) has no auth tag; only fetch one
				// for the authenticated GCM path (absent Cipher => GCM default). The data stream
				// still covers the full CTR ciphertext — see the +16/-16 range cancellation note in
				// getPrivateDataStream.
				const dataCipher = fileCipherIVResult.cipher ?? CIPHER_AES_256_GCM;
				const authTag = dataCipher === CIPHER_AES_256_CTR ? null : await this.getAuthTagForPrivateFile(file);
				const decryptingStream = new StreamDecrypt(fileCipherIVResult.cipherIV, fileKey, authTag, dataCipher);
				const fileWrapper = new ArFSPrivateFileToDownload(
					file,
					dataStream,
					absoluteLocalFilePath,
					decryptingStream
				);
				await fileWrapper.write();
			});
		}
	}

	private async buildPrivateFoldersFromNodes(
		nodes: GQLNodeInterface[],
		driveKey: DriveKey,
		owner: ArweaveAddress
	): Promise<ArFSPrivateFolder[]> {
		// Bounded fan-out: snapshot nodes build from the seeded metadata cache (no fetch) but
		// the live-tail nodes each do a per-entity metadata GET; cap in-flight builds at
		// MAX_CONCURRENT_ENTITY_FETCHES so a large tail does not swamp the gateway [CORE-9].
		// Order-preserving and skip-on-broken semantics unchanged.
		const folders = await mapWithConcurrency(nodes, MAX_CONCURRENT_ENTITY_FETCHES, async (node) => {
			try {
				const folderBuilder = ArFSPrivateFolderBuilder.fromArweaveNode(node, this.gatewayApi, driveKey);
				const folder = await folderBuilder.build(node);
				const cacheKey = { folderId: folder.entityId, owner, driveKey };
				return this.caches.privateFolderCache.put(cacheKey, Promise.resolve(folder));
			} catch (e) {
				// Match the full-replay path's skip semantics so the entity SET is identical.
				if (e instanceof SyntaxError) {
					console.error(`Error building folder. Skipping... Error: ${e}`);
					return null;
				}
				// [decrypt-failed] Honest, distinct reporting of a genuine decryption failure
				// (replaces the old silent skip that masqueraded as invalid metadata via the
				// `Buffer.from('Error')` sentinel). The folder's data could not be decrypted with
				// this drive key. Surface it as a decrypt failure and exclude it from the listing
				// rather than aborting the whole drive listing or emitting a bogus buffer. With
				// AES256-CTR interop in place, only genuinely corrupt / wrong-key folders reach here.
				if (e instanceof EntityDecryptionError) {
					console.error(`[decrypt-failed] Excluding undecryptable folder from listing: ${e.message}`);
					return null;
				}

				throw e;
			}
		});
		return folders.filter((folder) => folder !== null) as ArFSPrivateFolder[];
	}

	private async buildPrivateFilesFromNodes(
		nodes: GQLNodeInterface[],
		driveKey: DriveKey,
		owner: ArweaveAddress
	): Promise<ArFSPrivateFile[]> {
		// Bounded fan-out: snapshot nodes build from the seeded metadata cache (no fetch) but
		// the live-tail nodes each do a per-entity metadata GET; cap in-flight builds at
		// MAX_CONCURRENT_ENTITY_FETCHES so a large tail does not swamp the gateway [CORE-9].
		// Order-preserving and skip-on-broken semantics unchanged.
		const files = await mapWithConcurrency(nodes, MAX_CONCURRENT_ENTITY_FETCHES, async (node) => {
			try {
				const fileBuilder = ArFSPrivateFileBuilder.fromArweaveNode(node, this.gatewayApi, driveKey);
				const file = await fileBuilder.build(node);
				const fileKey: FileKey = await deriveFileKey(`${file.fileId}`, driveKey);
				const cacheKey = { fileId: file.fileId, owner, fileKey };
				return this.caches.privateFileCache.put(cacheKey, Promise.resolve(file));
			} catch (e) {
				// Match the full-replay path's skip semantics so the entity SET is identical.
				// SyntaxError: the metadata decrypted but is not JSON (MetadataNotJsonError).
				if (e instanceof SyntaxError || e instanceof InvalidFileStateException) {
					console.error(`Error building file. Skipping... Error: ${e}`);
					return null;
				}
				// [decrypt-failed] Honest, distinct reporting of a genuine decryption failure
				// (replaces the old silent skip that masqueraded as invalid metadata via the
				// `Buffer.from('Error')` sentinel). The file's data could not be decrypted with
				// this drive key. Surface it as a decrypt failure and exclude it from the listing
				// rather than aborting the whole drive listing or emitting a bogus buffer. With
				// AES256-CTR interop in place, only genuinely corrupt / wrong-key files reach here.
				if (e instanceof EntityDecryptionError) {
					console.error(`[decrypt-failed] Excluding undecryptable file from listing: ${e.message}`);
					return null;
				}

				throw e;
			}
		});
		return files.filter((file) => file !== null) as ArFSPrivateFile[];
	}

	/**
	 * Snapshot-accelerated whole-drive entity fetch for a PRIVATE drive. Mirrors the
	 * public variant, but the snapshot bodies store each private entity's metadata as
	 * base64(ciphertext) (verified against ardrive-web's create_snapshot_cubit.dart),
	 * so the composite base64-decodes it back to ciphertext and the private builder
	 * still decrypts it with the drive key — exactly like a network-fetched data tx.
	 * Returns `null` when the drive has no snapshots; THROWS on any snapshot failure
	 * (→ caller falls back to full replay).
	 */
	protected async getPrivateDriveEntitiesViaSnapshots(
		driveId: DriveID,
		driveKey: DriveKey,
		owner: ArweaveAddress
	): Promise<{ folders: ArFSPrivateFolder[]; files: ArFSPrivateFile[] } | null> {
		const snapshots = await this.fetchDriveSnapshotsWithBodies(driveId, owner);
		if (snapshots === null) {
			return null;
		}

		const composite = buildDriveHistoryComposite({
			snapshotsNewestFirst: snapshots,
			owner,
			isPrivate: true
		});

		// Seed the metadata cache with the (still-encrypted) private metadata bytes.
		for (const entry of composite.metadataCache) {
			this.gatewayApi.cacheMetadataForTxId(TxID(entry.txId), entry.data);
		}

		const tailNodes = await this.getSnapshotTailNodes(driveId, owner, ['folder', 'file'], composite.tailBounds);

		const isFolder = (node: GQLNodeInterface): boolean =>
			node.tags?.find((tag) => tag.name === 'Entity-Type')?.value === 'folder';
		const isFile = (node: GQLNodeInterface): boolean =>
			node.tags?.find((tag) => tag.name === 'Entity-Type')?.value === 'file';

		const folderNodes = sortNodesNewestFirst([
			...tailNodes.filter(isFolder),
			...composite.snapshotNodes.filter(isFolder)
		]);
		const fileNodes = sortNodesNewestFirst([
			...tailNodes.filter(isFile),
			...composite.snapshotNodes.filter(isFile)
		]);

		const [folders, files] = await Promise.all([
			this.buildPrivateFoldersFromNodes(folderNodes, driveKey, owner),
			this.buildPrivateFilesFromNodes(fileNodes, driveKey, owner)
		]);

		return { folders, files };
	}

	/**
	 * Builds a private drive's Drive State artifact from chain data, sealed under
	 * its drive key, ready to upload. Throws {@link DriveStateBuildRefused} when
	 * the drive cannot be published as it stands.
	 */
	async buildPrivateDriveState({
		driveId,
		driveKey,
		owner,
		producer,
		log
	}: {
		driveId: DriveID;
		driveKey: DriveKey;
		owner: ArweaveAddress;
		/** `<App-Name>/<App-Version>`. */
		producer: string;
		log?: (line: string) => void;
	}): Promise<BuiltDriveState> {
		// Publishing is a write: sealed under the drive's newest key, which an earlier one cannot do
		const writeKey = await this.driveKeyForWriting(driveId, driveKey, owner);
		const protection = driveStateProtectionFor(writeKey);
		return buildDriveState({
			driveId: `${driveId}`,
			owner: `${owner}`,
			protection,
			producer,
			driveStateId: uuidv4(),
			log,
			published: await this.publishedDriveState(driveId, owner, protection),
			chain: this.driveStateChain(driveId, owner, true, async (node, data) => {
				const tag = (name: string) => node.tags.find((t) => t.name === name)?.value;
				const cipherIV = tag('Cipher-IV');
				const cipher = tag('Cipher');
				if (!cipherIV) {
					throw new Error(`${node.id} has no Cipher-IV`);
				}
				const entityType = tag('Entity-Type');
				const hint = tag(DRIVE_KEY_ID_TAG)?.toLowerCase();
				// Each entity opens with the key it names; a drive whose password never changed only has one.
				// Drive entities are GCM only; folder and file metadata may be legacy CTR, so a key opens one
				// only if it decrypts to a JSON object.
				const { result, version } = await openWithDriveKey({
					gatewayApi: this.gatewayApi,
					driveId: `${driveId}`,
					owner: `${owner}`,
					driveKey: writeKey,
					hint,
					cipher,
					entity: entityType,
					attempt: async (key) =>
						parseEntityJson(
							entityType === 'file'
								? await fileDecrypt(
										cipherIV,
										await deriveFileKey(tag('File-Id') ?? '', key),
										data,
										cipher
									)
								: entityType === 'folder'
									? await fileDecrypt(cipherIV, key, data, cipher)
									: await driveDecrypt(cipherIV, key, data, cipher),
							cipher
						)
				});
				// The row records the tag, so a row opened by a key its tag doesn't name would be read with the wrong one
				if (version?.tagValue !== (hint === 'original' ? undefined : hint)) {
					throw new Error(`${node.id} is under drive key ${version?.id}, not the one its tag names`);
				}
				return result;
			})
		});
	}

	/** An L1 transaction for a built Drive State. */
	async prepareDriveStateTransaction(
		built: BuiltDriveState,
		rewardSettings: RewardSettings = {}
	): Promise<Transaction> {
		return this.txPreparer.prepareMetaDataTx({
			objectMetaData: new ArFSDriveStatePrototype(built) as unknown as ArFSEntityMetaDataPrototype,
			rewardSettings
		});
	}

	/** A signed data item for a built Drive State, for Turbo. */
	async prepareDriveStateDataItem(built: BuiltDriveState): Promise<DataItem> {
		return this.txPreparer.prepareMetaDataDataItem({
			objectMetaData: new ArFSDriveStatePrototype(built) as unknown as ArFSEntityMetaDataPrototype
		});
	}

	/** {@link driveEntitiesViaDriveState} for a private drive, under its drive key. */
	protected async getPrivateDriveEntitiesViaDriveState(
		driveId: DriveID,
		driveKey: DriveKey,
		owner: ArweaveAddress
	): Promise<{ folders: ArFSPrivateFolder[]; files: ArFSPrivateFile[] } | null> {
		const readKey = await this.driveKeyForReading(driveId, driveKey, owner);
		return this.driveEntitiesViaDriveState<ArFSPrivateFolder, ArFSPrivateFile>({
			driveId,
			owner,
			protection: driveStateProtectionFor(readKey),
			fromContents: (contents) => privateEntitiesFromContents(contents, readKey),
			buildFromNodes: async (folderNodes, fileNodes) => {
				const [folders, files] = await Promise.all([
					this.buildPrivateFoldersFromNodes(folderNodes, driveKey, owner),
					this.buildPrivateFilesFromNodes(fileNodes, driveKey, owner)
				]);
				return { folders, files };
			}
		});
	}

	async separatedHierarchyOfFolder(
		folder: ArFSPrivateFolder,
		owner: ArweaveAddress,
		driveKey: DriveKey,
		maxDepth: number,
		useSnapshots?: boolean,
		useDriveState?: boolean
	): Promise<SeparatedFolderHierarchy<ArFSPrivateFile, ArFSPrivateFolder>> {
		// Fetch all of the folder entities within the drive
		const driveIdOfFolder = folder.driveId;

		let snapshotEntities: { folders: ArFSPrivateFolder[]; files: ArFSPrivateFile[] } | null = null;
		// DRIVE STATE FIRST (isolated): the drive's published state plus later
		// revisions. Any failure falls through to the snapshot path below.
		if (this.driveStateEnabled(useDriveState)) {
			try {
				snapshotEntities = await this.getPrivateDriveEntitiesViaDriveState(driveIdOfFolder, driveKey, owner);
			} catch (e) {
				console.error(`[drive-state] ${driveIdOfFolder}: falling back to snapshots: ${e}`);
				snapshotEntities = null;
			}
		}

		// SNAPSHOT-ACCELERATED PATH (isolated). Falls back to full replay on the absence
		// of snapshots or any snapshot failure — private listings then behave as today.
		if (!snapshotEntities && this.snapshotsEnabled(useSnapshots)) {
			try {
				snapshotEntities = await this.getPrivateDriveEntitiesViaSnapshots(driveIdOfFolder, driveKey, owner);
			} catch (e) {
				console.error(
					`[snapshot] falling back to full-history replay for private drive ${driveIdOfFolder}: ${e}`
				);
				snapshotEntities = null;
			}
		}

		const allFolderEntitiesOfDrive = snapshotEntities
			? keepLatestRevisions(snapshotEntities.folders)
			: await this.getAllFoldersOfPrivateDrive({
					driveId: driveIdOfFolder,
					owner,
					latestRevisionsOnly: true,
					driveKey
				});

		// Feed entities to FolderHierarchy
		const hierarchy = FolderHierarchy.newFromEntities(allFolderEntitiesOfDrive);
		const searchFolderIDs = hierarchy.folderIdSubtreeFromFolderId(folder.entityId, maxDepth);

		// Fetch all file entities within all Folders of the drive
		const childFiles: ArFSPrivateFile[] = [];
		if (snapshotEntities) {
			// Files were already fetched drive-wide. Each file's latest revision is
			// chosen before filtering by folder: filtering first would keep an older
			// revision in a folder the file has since moved out of.
			for (const file of keepLatestRevisions(snapshotEntities.files)) {
				if (searchFolderIDs.some((fid) => fid.equals(file.parentFolderId))) {
					childFiles.push(file);
				}
			}
		} else {
			for (const id of searchFolderIDs) {
				(await this.getPrivateFilesWithParentFolderIds([id], driveKey, owner, driveIdOfFolder, true)).forEach(
					(e) => {
						childFiles.push(e);
					}
				);
			}
		}

		// Deduplicate files by entityId - when a file is moved, it appears in multiple parent folders
		// Keep only the latest revision (highest unixTime) for each unique fileId
		const uniqueFiles = keepLatestRevisions(childFiles);

		const [, ...subFolderIDs]: FolderID[] = hierarchy.folderIdSubtreeFromFolderId(folder.entityId, maxDepth + 1);
		const childFolders = allFolderEntitiesOfDrive.filter((folder) =>
			subFolderIDs.some((folderId) => `${folderId}` === `${folder.entityId}` /* FIXME: use the `equals` method */)
		);

		return { hierarchy, childFiles: uniqueFiles, childFolders };
	}

	getManifestLinks(dataTxId: TransactionID, manifest: ArFSManifestToUpload): string[] {
		return manifest.getLinksOutput(dataTxId, gatewayUrlForArweave(this.arweave));
	}
}
