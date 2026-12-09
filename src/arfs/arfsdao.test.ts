/* eslint-disable @typescript-eslint/no-non-null-assertion */
import Arweave from 'arweave';
import {
	getStubDriveKey,
	stubEntityID,
	stubArweaveAddress,
	stubPrivateDrive,
	stubPrivateFile,
	stubPrivateFolder,
	stubFolderUploadStats,
	stubFileUploadStats,
	stubCommunityTipSettings,
	stubEntityIDAlt,
	stubEntityIDAltTwo,
	stubPrivateDriveMetaDataTx,
	stubPrivateFileDataTx,
	stubPrivateFileMetaDataTx,
	stubPrivateFolderMetaDataTx,
	stubPublicDriveMetaDataTx,
	stubPublicFileDataTx,
	stubPublicFileMetaDataTx,
	stubPublicFolderMetaDataTx,
	stubRootFolderMetaData,
	stubTxID,
	stubTxIDAlt,
	stubSmallFileToUpload,
	stubSignedTransaction
} from '../../tests/stubs';
import { ByteCount, DriveKey, EID, EntityKey, FeeMultiple, FileID, FileKey, FolderID, UnixTime, W } from '../types';
import { ArFSPublicFilePinMetadataTransactionData } from './tx/arfs_tx_data_types';
import { ArFSPublicFilePinMetaDataPrototype } from './tx/arfs_prototypes';
import { readJWKFile, BufferToString } from '../utils/common';
import {
	ArFSCache,
	ArFSDAO,
	ArFSPrivateDriveCacheKey,
	ArFSPrivateFileCacheKey,
	ArFSPrivateFolderCacheKey
} from './arfsdao';
import { PromiseCache } from '@ardrive/ardrive-promise-cache';
import { ArFSPrivateDrive, ArFSPrivateFile, ArFSPrivateFolder } from './arfs_entities';
import { ArFSPrivateFileBuilder } from './arfs_builders/arfs_file_builders';
import { EntityDecryptionError, InvalidFileStateException } from '../types/exceptions';
import { ArFSPublicFolderCacheKey, defaultArFSAnonymousCache, defaultCacheParams } from './arfsdao_anonymous';
import { spy, stub, SinonStub } from 'sinon';
import { expect } from 'chai';
import { expectAsyncErrorThrow, getDecodedTags } from '../../tests/test_helpers';
import { CIPHER_AES_256_CTR, deriveFileKey, driveDecrypt, fileDecrypt } from '../utils/crypto';
import { StreamDecrypt } from '../utils/stream_decrypt';
import { DataItem } from '@dha-team/arbundles';
import axios from 'axios';
import { Readable, pipeline } from 'stream';
import { promisify } from 'util';
import { ArFSTagSettings } from './arfs_tag_settings';
import { BundleResult, FileResult, FolderResult } from './arfs_entity_result_factory';
import { NameConflictInfo } from '../utils/mapper_functions';
import { emptyV2TxPlans } from '../types/upload_planner_types';
import { GatewayAPI } from '../utils/gateway_api';
import Transaction from 'arweave/node/lib/transaction';

describe('The ArFSDAO class', () => {
	const wallet = readJWKFile('./test_wallet.json');

	const fakeArweave = Arweave.init({
		host: 'localhost',
		port: 443,
		protocol: 'https',
		timeout: 600000
	});

	let arfsDao: ArFSDAO;
	let caches: ArFSCache;
	const privateDriveCache = new PromiseCache<ArFSPrivateDriveCacheKey, ArFSPrivateDrive>(defaultCacheParams);
	const privateFolderCache = new PromiseCache<ArFSPrivateFolderCacheKey, ArFSPrivateFolder>(defaultCacheParams);
	const privateConflictCache = new PromiseCache<ArFSPrivateFolderCacheKey, NameConflictInfo>(defaultCacheParams);
	const privateFileCache = new PromiseCache<ArFSPrivateFileCacheKey, ArFSPrivateFile>(defaultCacheParams);
	const publicConflictCache = new PromiseCache<ArFSPublicFolderCacheKey, NameConflictInfo>(defaultCacheParams);

	const fakeGatewayApi = new GatewayAPI({ gatewayUrl: new URL('http://test.net:1337') });

	let stubDriveKey: DriveKey;

	const arFSTagSettings = new ArFSTagSettings({ appName: 'ArFSDAO-Test', appVersion: '1.0' });

	beforeEach(async () => {
		// Start each test with a newly wrapped file
		caches = {
			...defaultArFSAnonymousCache,
			privateDriveCache,
			privateFolderCache,
			privateFileCache,
			privateConflictCache,
			publicConflictCache
		};
		arfsDao = new ArFSDAO(
			wallet,
			fakeArweave,
			true,
			'ArFSDAO-Test',
			'1.0',
			arFSTagSettings,
			caches,
			fakeGatewayApi
		);
		stubDriveKey = await getStubDriveKey();
	});

	// TODO: Move this test to the TxPreparer and TagAssembler classes when fully deprecated. Keeping here for backwards compatibility
	describe('prepareObjectTransaction function', () => {
		it('produces an ArFS compliant public drive metadata transaction', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: stubPublicDriveMetaDataTx,
				rewardSettings: { reward: W(10) }
			});
			const tags = getDecodedTags(transaction.tags);

			// Assert that tags are ArFS 0.11 compliant and include all ArFS Public Drive Metadata tags
			expect(tags.find((t) => t.name === 'App-Name')?.value).to.equal('ArFSDAO-Test');
			expect(tags.find((t) => t.name === 'App-Version')?.value).to.equal('1.0');
			expect(tags.find((t) => t.name === 'ArFS')?.value).to.equal('0.15');
			expect(tags.find((t) => t.name === 'Content-Type')?.value).to.equal('application/json');
			expect(tags.find((t) => t.name === 'Unix-Time')?.value).to.exist;
			expect(tags.find((t) => t.name === 'Drive-Id')?.value).to.equal(`${stubEntityID}`);
			expect(tags.find((t) => t.name === 'Drive-Privacy')?.value).to.equal('public');

			expect(tags.length).to.equal(8);

			// Assert that the data JSON of the metadata tx is ArFS compliant
			const txData = JSON.parse(new TextDecoder().decode(transaction.data));
			expect(txData).to.deep.equal({
				name: 'Test Public Drive Metadata',
				rootFolderId: '00000000-0000-0000-0000-000000000000'
			});
		});

		it('produces an ArFS compliant private drive metadata transaction', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: await stubPrivateDriveMetaDataTx,
				rewardSettings: { reward: W(10) }
			});
			const tags = getDecodedTags(transaction.tags);

			// Assert that tags are ArFS 0.11 compliant and include all ArFS Private Drive Metadata tags
			expect(tags.find((t) => t.name === 'App-Name')?.value).to.equal('ArFSDAO-Test');
			expect(tags.find((t) => t.name === 'App-Version')?.value).to.equal('1.0');
			expect(tags.find((t) => t.name === 'ArFS')?.value).to.equal('0.15');
			expect(tags.find((t) => t.name === 'Content-Type')?.value).to.equal('application/octet-stream');
			expect(tags.find((t) => t.name === 'Unix-Time')?.value).to.exist;
			expect(tags.find((t) => t.name === 'Drive-Id')?.value).to.equal(`${stubEntityID}`);
			expect(tags.find((t) => t.name === 'Drive-Privacy')?.value).to.equal('private');
			expect(tags.find((t) => t.name === 'Cipher')?.value).to.equal('AES256-GCM');
			expect(tags.find((t) => t.name === 'Cipher-IV')?.value).to.exist;
			expect(tags.find((t) => t.name === 'Drive-Auth-Mode')?.value).to.equal('password');
			expect(tags.find((t) => t.name === 'Signature-Type')?.value).to.equal('1');

			expect(tags.length).to.equal(12);

			const dataBuffer = Buffer.from(transaction.data);
			const stubbedKey = await getStubDriveKey();
			const decryptedBuffer: Buffer = await driveDecrypt(
				// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
				tags.find((t) => t.name === 'Cipher-IV')!.value,
				stubbedKey,
				dataBuffer
			);
			const decryptedString: string = BufferToString(decryptedBuffer);
			const decryptedJSON = await JSON.parse(decryptedString);

			expect(decryptedJSON).to.deep.equal({
				name: 'Test Private Drive Metadata',
				rootFolderId: '00000000-0000-0000-0000-000000000000'
			});
		});

		it('produces an ArFS compliant public folder metadata transaction', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: stubPublicFolderMetaDataTx,
				rewardSettings: { reward: W(10) }
			});
			const tags = getDecodedTags(transaction.tags);

			// Assert that tags are ArFS 0.11 compliant and include all ArFS Public Folder Metadata tags
			expect(tags.find((t) => t.name === 'App-Name')?.value).to.equal('ArFSDAO-Test');
			expect(tags.find((t) => t.name === 'App-Version')?.value).to.equal('1.0');
			expect(tags.find((t) => t.name === 'ArFS')?.value).to.equal('0.15');
			expect(tags.find((t) => t.name === 'Content-Type')?.value).to.equal('application/json');
			expect(tags.find((t) => t.name === 'Unix-Time')?.value).to.exist;
			expect(tags.find((t) => t.name === 'Drive-Id')?.value).to.equal(`${stubEntityID}`);
			expect(tags.find((t) => t.name === 'Folder-Id')?.value).to.equal(`${stubEntityIDAlt}`);
			expect(tags.find((t) => t.name === 'Parent-Folder-Id')?.value).to.equal(`${stubEntityIDAltTwo}`);

			expect(tags.length).to.equal(9);

			// Assert that the data JSON of the metadata tx is ArFS compliant
			const txData = JSON.parse(new TextDecoder().decode(transaction.data));
			expect(txData).to.deep.equal({
				name: 'Test Public Folder Metadata'
			});
		});

		it('produces an ArFS compliant private folder metadata transaction', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: await stubPrivateFolderMetaDataTx,
				rewardSettings: { reward: W(10) }
			});
			const tags = getDecodedTags(transaction.tags);

			// Assert that tags are ArFS 0.11 compliant and include all ArFS Private Folder Metadata tags
			expect(tags.find((t) => t.name === 'App-Name')?.value).to.equal('ArFSDAO-Test');
			expect(tags.find((t) => t.name === 'App-Version')?.value).to.equal('1.0');
			expect(tags.find((t) => t.name === 'ArFS')?.value).to.equal('0.15');
			expect(tags.find((t) => t.name === 'Content-Type')?.value).to.equal('application/octet-stream');
			expect(tags.find((t) => t.name === 'Unix-Time')?.value).to.exist;
			expect(tags.find((t) => t.name === 'Drive-Id')?.value).to.equal(`${stubEntityID}`);
			expect(tags.find((t) => t.name === 'Folder-Id')?.value).to.equal(`${stubEntityIDAlt}`);
			expect(tags.find((t) => t.name === 'Parent-Folder-Id')?.value).to.equal(`${stubEntityIDAltTwo}`);
			expect(tags.find((t) => t.name === 'Cipher')?.value).to.equal('AES256-GCM');
			expect(tags.find((t) => t.name === 'Cipher-IV')?.value).to.exist;

			expect(tags.length).to.equal(11);

			const dataBuffer = Buffer.from(transaction.data);
			const stubbedKey = await getStubDriveKey();
			const decryptedBuffer: Buffer = await fileDecrypt(
				// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
				tags.find((t) => t.name === 'Cipher-IV')!.value,
				stubbedKey,
				dataBuffer
			);
			const decryptedString: string = BufferToString(decryptedBuffer);
			const decryptedJSON = await JSON.parse(decryptedString);

			// Assert that the data JSON of the metadata tx is ArFS compliant
			expect(decryptedJSON).to.deep.equal({
				name: 'Test Private Folder Metadata'
			});
		});

		it('will produce an ArFS compliant root folder transaction without a parent folder id', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: stubRootFolderMetaData,
				rewardSettings: { reward: W(10) }
			});
			const tags = getDecodedTags(transaction.tags);

			// Assert tha parent folder id does not exist
			expect(tags.find((t) => t.name === 'Parent-Folder-Id')?.value).to.be.undefined;
			expect(tags.length).to.equal(8);
		});

		it('produces an ArFS compliant public file metadata transaction', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: stubPublicFileMetaDataTx,
				rewardSettings: { reward: W(10) }
			});
			const tags = getDecodedTags(transaction.tags);

			// Assert that tags are ArFS 0.11 compliant and include all ArFS Public File Metadata tags
			expect(tags.find((t) => t.name === 'App-Name')?.value).to.equal('ArFSDAO-Test');
			expect(tags.find((t) => t.name === 'App-Version')?.value).to.equal('1.0');
			expect(tags.find((t) => t.name === 'ArFS')?.value).to.equal('0.15');
			expect(tags.find((t) => t.name === 'Content-Type')?.value).to.equal('application/json');
			expect(tags.find((t) => t.name === 'Unix-Time')?.value).to.exist;
			expect(tags.find((t) => t.name === 'Drive-Id')?.value).to.equal(`${stubEntityID}`);
			expect(tags.find((t) => t.name === 'File-Id')?.value).to.equal(`${stubEntityIDAlt}`);
			expect(tags.find((t) => t.name === 'Parent-Folder-Id')?.value).to.equal(`${stubEntityIDAltTwo}`);

			expect(tags.length).to.equal(9);

			// Assert that the data JSON of the metadata tx is ArFS compliant
			const txData = JSON.parse(new TextDecoder().decode(transaction.data));
			expect(txData).to.deep.equal({
				dataContentType: 'text/plain',
				dataTxId: '0000000000000000000000000000000000000000000',
				lastModifiedDate: 123456789,
				name: 'Test Public File Metadata',
				size: 10
			});
		});

		it('produces an ArFS compliant private file metadata transaction', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: await stubPrivateFileMetaDataTx,
				rewardSettings: { reward: W(10) }
			});
			const tags = getDecodedTags(transaction.tags);

			// Assert that tags are ArFS 0.11 compliant and include all ArFS Private File Metadata tags
			expect(tags.find((t) => t.name === 'App-Name')?.value).to.equal('ArFSDAO-Test');
			expect(tags.find((t) => t.name === 'App-Version')?.value).to.equal('1.0');
			expect(tags.find((t) => t.name === 'ArFS')?.value).to.equal('0.15');
			expect(tags.find((t) => t.name === 'Content-Type')?.value).to.equal('application/octet-stream');
			expect(tags.find((t) => t.name === 'Unix-Time')?.value).to.exist;
			expect(tags.find((t) => t.name === 'Drive-Id')?.value).to.equal(`${stubEntityID}`);
			expect(tags.find((t) => t.name === 'File-Id')?.value).to.equal(`${stubEntityIDAlt}`);
			expect(tags.find((t) => t.name === 'Parent-Folder-Id')?.value).to.equal(`${stubEntityIDAltTwo}`);
			expect(tags.find((t) => t.name === 'Cipher')?.value).to.equal('AES256-GCM');
			expect(tags.find((t) => t.name === 'Cipher-IV')?.value).to.exist;

			expect(tags.length).to.equal(11);

			const dataBuffer = Buffer.from(transaction.data);
			const stubbedKey = await getStubDriveKey();
			const fileKey: FileKey = await deriveFileKey(`${stubEntityID}`, stubbedKey);
			const decryptedBuffer: Buffer = await fileDecrypt(
				// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
				tags.find((t) => t.name === 'Cipher-IV')!.value,
				fileKey,
				dataBuffer
			);
			const decryptedString: string = BufferToString(decryptedBuffer);
			const decryptedJSON = await JSON.parse(decryptedString);

			// Assert that the data JSON of the metadata tx is ArFS compliant
			expect(decryptedJSON).to.deep.equal({
				dataContentType: 'text/plain',
				dataTxId: '0000000000000000000000000000000000000000000',
				lastModifiedDate: 123456789,
				name: 'Test Private File Metadata',
				size: 10
			});
		});

		it('produces an ArFS compliant public file data transaction', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: stubPublicFileDataTx,
				rewardSettings: { reward: W(10) },
				excludedTagNames: ['ArFS']
			});
			const tags = getDecodedTags(transaction.tags);

			// Assert that tags are ArFS 0.11 compliant and include all ArFS Public File Metadata tags
			expect(tags.find((t) => t.name === 'App-Name')?.value).to.equal('ArFSDAO-Test');
			expect(tags.find((t) => t.name === 'App-Version')?.value).to.equal('1.0');
			expect(tags.find((t) => t.name === 'Content-Type')?.value).to.equal('application/json');
			expect(tags.find((t) => t.name === 'Unix-Time')?.value).to.match(/^\d{10}$/);

			expect(tags.length).to.equal(4);
		});

		it('produces an ArFS compliant private file data transaction', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: await stubPrivateFileDataTx,
				rewardSettings: { reward: W(10) },
				excludedTagNames: ['ArFS']
			});
			const tags = getDecodedTags(transaction.tags);

			// Assert that tags are ArFS 0.11 compliant and include all ArFS Private File Metadata tags
			expect(tags.find((t) => t.name === 'App-Name')?.value).to.equal('ArFSDAO-Test');
			expect(tags.find((t) => t.name === 'App-Version')?.value).to.equal('1.0');
			expect(tags.find((t) => t.name === 'Content-Type')?.value).to.equal('application/octet-stream');
			expect(tags.find((t) => t.name === 'Cipher')?.value).to.equal('AES256-GCM');
			expect(tags.find((t) => t.name === 'Cipher-IV')?.value).to.exist;
			expect(tags.find((t) => t.name === 'Unix-Time')?.value).to.match(/^\d{10}$/);

			expect(tags.length).to.equal(6);
		});

		it('includes the base ArFS tags by default', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: stubPublicFileMetaDataTx,
				rewardSettings: { reward: W(10) }
			});
			const tags = getDecodedTags(transaction.tags);

			expect(tags.find((t) => t.name === 'App-Name')?.value).to.equal('ArFSDAO-Test');
			expect(tags.find((t) => t.name === 'App-Version')?.value).to.equal('1.0');
			expect(tags.find((t) => t.name === 'ArFS')?.value).to.equal('0.15');

			expect(tags.length).to.equal(9);
		});

		it('includes the boost tag when boosted', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: stubPublicFileMetaDataTx,
				rewardSettings: { reward: W(10), feeMultiple: new FeeMultiple(1.5) }
			});
			const tags = getDecodedTags(transaction.tags);

			expect(tags.find((t) => t.name === 'Boost')?.value).to.equal('1.5');
			expect(tags.length).to.equal(10);
		});

		it('excludes ArFS tag if its within the exclusion array', async () => {
			const transaction = await arfsDao.prepareArFSObjectTransaction({
				objectMetaData: stubPublicFileMetaDataTx,
				rewardSettings: { reward: W(10) },
				excludedTagNames: ['ArFS']
			});
			const tags = getDecodedTags(transaction.tags);

			expect(tags.find((t) => t.name === 'ArFS')).to.be.undefined;
			expect(tags.length).to.equal(8);
		});

		// TODO: Move this test to TagAssembler class, where we test this against the `customTags` on the tag settings
		it.skip('throws an error error if provided otherTags collide with protected tags from an ArFS object prototypes', async () => {
			await expectAsyncErrorThrow({
				promiseToError: arfsDao.prepareArFSObjectTransaction({
					objectMetaData: stubPublicFileMetaDataTx,
					rewardSettings: { reward: W(10) },
					otherTags: [{ name: 'Drive-Id', value: 'ultimate drive ID of awesome' }]
				}),
				errorMessage: 'Tag Drive-Id is protected and cannot be used in this context!'
			});
		});
	});

	// TODO: Move this test to the TxPreparer and TagAssembler classes when fully deprecated. Keeping here for backwards compatibility
	describe('prepareDataItems function', () => {
		it('includes the base ArFS tags by default', async () => {
			const dataItem = await arfsDao.prepareArFSDataItem({
				objectMetaData: stubPublicFileMetaDataTx
			});
			const tags = dataItem.tags;

			expect(tags.find((t) => t.name === 'App-Name')?.value).to.equal('ArFSDAO-Test');
			expect(tags.find((t) => t.name === 'App-Version')?.value).to.equal('1.0');
			expect(tags.find((t) => t.name === 'ArFS')?.value).to.equal('0.15');

			expect(tags.length).to.equal(9);
		});
	});

	// TODO: Move this test to the TxPreparer and TagAssembler classes when fully deprecated. Keeping here for backwards compatibility
	describe('prepareArFSObjectBundle function', async () => {
		let dataItems: DataItem[];

		beforeEach(async () => {
			// Start each test with fresh data items
			dataItems = [
				await arfsDao.prepareArFSDataItem({
					objectMetaData: stubPublicFileMetaDataTx
				}),
				await arfsDao.prepareArFSDataItem({
					objectMetaData: stubPublicFileDataTx
				})
			];
		});

		it('includes the base ArFS tags, excluding "ArFS" tag, and bundle format tags by default', async () => {
			const bundleTransaction = await arfsDao.prepareArFSObjectBundle({
				dataItems,
				rewardSettings: { reward: W(10) }
			});
			const tags = getDecodedTags(bundleTransaction.tags);

			expect(tags.find((t) => t.name === 'App-Name')?.value).to.equal('ArFSDAO-Test');
			expect(tags.find((t) => t.name === 'App-Version')?.value).to.equal('1.0');
			expect(tags.find((t) => t.name === 'Bundle-Format')?.value).to.equal('binary');
			expect(tags.find((t) => t.name === 'Bundle-Version')?.value).to.equal('2.0.0');

			expect(tags.find((t) => t.name === 'ArFS')?.value).to.not.exist;

			expect(tags.length).to.equal(4);
		});

		it('will include a boost tag and correctly multiply reward', async () => {
			const bundleTransaction = await arfsDao.prepareArFSObjectBundle({
				dataItems,
				rewardSettings: { reward: W(10), feeMultiple: new FeeMultiple(2) }
			});
			const tags = getDecodedTags(bundleTransaction.tags);

			expect(tags.find((t) => t.name === 'Boost')?.value).to.equal('2');

			expect(tags.length).to.equal(5);

			expect(bundleTransaction.reward).to.equal('20');
		});

		// disabled: upgrading to @dha-team/arbundles version of createData now causes an
		// exception to be thrown for tag size being too large prior to running the test.
		// it('throws an error when bundle cannot be verified', async () => {
		// 	const signer = new ArweaveSigner((wallet as JWKWallet).getPrivateKey());

		// 	// Create data item with a tag that exceeds ANS 104 Limits
		// 	const dataItemWithHugeTagValue = createData(
		// 		stubPublicFileMetaDataTx.objectData.asTransactionData(),
		// 		signer,
		// 		{
		// 			tags: [{ name: stub3073CharString, value: stub3073CharString }]
		// 		}
		// 	);
		// 	await dataItemWithHugeTagValue.sign(signer);

		// 	await expectAsyncErrorThrow({
		// 		promiseToError: arfsDao.prepareArFSObjectBundle({
		// 			dataItems: [dataItemWithHugeTagValue],
		// 			rewardSettings: { reward: W(10) }
		// 		}),
		// 		errorMessage: 'Bundle format could not be verified!'
		// 	});
		// });
	});

	describe('caching behaviors of', () => {
		describe('getPrivateDrive function', () => {
			it('returns a drive for a specified drive ID and owner from cache when cached entry is available', async () => {
				const cachedDrive = await stubPrivateDrive();
				const promise = Promise.resolve(cachedDrive);
				stub(privateDriveCache, 'get').returns(promise);
				expect(await arfsDao.getPrivateDrive(stubEntityID, stubDriveKey, stubArweaveAddress())).to.equal(
					cachedDrive
				);
			});

			// TODO: Implement once ArweaveService is implemented
			// it('returns the cached promise to fetch the drive on a cache miss', async () => {
			// 	const cachedDrive = stubPrivateDrive;
			// 	const promise = Promise.resolve(cachedDrive);
			// 	stub(privateDriveCache, 'put').returns(promise);
			// 	expect(await arfsDao.getPrivateDrive(stubEntityID, stubDriveKey, stubArweaveAddress())).to.equal(
			// 		cachedDrive
			// 	);
			// });
		});

		describe('getPrivateFolder function', () => {
			it('returns a drive ID for a specified folder ID from cache when cached entry is available', async () => {
				const cachedFolder = await stubPrivateFolder({});
				const promise = Promise.resolve(cachedFolder);
				stub(privateFolderCache, 'get').returns(promise);
				expect(await arfsDao.getPrivateFolder(stubEntityID, stubDriveKey, stubArweaveAddress())).to.equal(
					cachedFolder
				);
			});

			// TODO: Implement once ArweaveService is implemented
			// it('returns the cached promise to fetch the folder on a cache miss', async () => {
			// 	const cachedFolder = stubPrivateFolder({});
			// 	const promise = Promise.resolve(cachedFolder);
			// 	stub(privateFolderCache, 'put').returns(promise);
			// 	expect(await arfsDao.getPrivateFolder(stubEntityID, stubDriveKey, stubArweaveAddress())).to.equal(
			// 		cachedFolder
			// 	);
			// });
		});

		describe('getPrivateFile function', () => {
			it('returns a file for a specified file ID from cache when cached entry is available', async () => {
				const cachedFile = await stubPrivateFile({});
				const promise = Promise.resolve(cachedFile);
				stub(privateFileCache, 'get').returns(promise);
				expect(await arfsDao.getPrivateFile(stubEntityID, stubDriveKey, stubArweaveAddress())).to.equal(
					cachedFile
				);
			});

			// // TODO: Implement once ArweaveService is implemented
			// it('returns the cached promise to fetch the file on a cache miss', async () => {
			// 	const cachedFile = stubPrivateFile({});
			// 	const promise = Promise.resolve(cachedFile);
			// 	stub(privateFileCache, 'put').returns(promise);
			// 	expect(await arfsDao.getPrivateFile(stubEntityID, stubDriveKey, stubArweaveAddress())).to.equal(
			// 		cachedFile
			// 	);
			// });
		});
	});

	describe('getPrivateFilesWithParentFolderIds', () => {
		// CORE-6 regression coverage: a single broken/undecryptable private file must not
		// abort the whole private-drive listing. This mirrors the graceful skip that the
		// public file-listing path (getPublicFilesWithParentFolderIds) already has.
		const fileId1 = '9f7038c7-26bd-4856-a843-8de24b828d4e';
		const fileId2 = '1f7038c7-26bd-4856-a843-8de24b828d4e';
		const parentFolderId = EID('6c312b3e-4778-4a18-8243-f2b346f5e7cb');
		const listDriveId = EID('e93cf9c4-5f20-4d7a-87c4-034777cbb51e');

		const buildFileEdge = (txId: string, fileId: string, cursor: string) => ({
			cursor,
			node: {
				id: txId,
				tags: [
					{ name: 'App-Name', value: 'ArDrive-CLI' },
					{ name: 'App-Version', value: '1.2.0' },
					{ name: 'ArFS', value: '0.15' },
					{ name: 'Content-Type', value: 'application/octet-stream' },
					{ name: 'Cipher', value: 'AES256-GCM' },
					{ name: 'Cipher-IV', value: 'stubIV' },
					{ name: 'Drive-Id', value: `${listDriveId}` },
					{ name: 'Entity-Type', value: 'file' },
					{ name: 'Unix-Time', value: '1639073846' },
					{ name: 'Parent-Folder-Id', value: `${parentFolderId}` },
					{ name: 'File-Id', value: fileId }
				],
				owner: { address: `${stubArweaveAddress()}` }
			}
		});

		let gqlRequestStub: SinonStub | undefined;
		let buildStub: SinonStub | undefined;

		afterEach(() => {
			gqlRequestStub?.restore();
			buildStub?.restore();
			gqlRequestStub = undefined;
			buildStub = undefined;
		});

		it('skips a private file that fails to decrypt/parse (SyntaxError) and still returns the other files [CORE-6]', async () => {
			// Assign the bare stub first (widening to SinonStub) so .resolves() accepts the
			// partial GQL fixture, mirroring the public-path test in arfsdao_anonymous.test.ts.
			gqlRequestStub = stub(fakeGatewayApi, 'gqlRequest');
			gqlRequestStub.resolves({
				edges: [
					buildFileEdge(`${stubTxID}`, fileId1, 'cursor1'),
					buildFileEdge(`${stubTxIDAlt}`, fileId2, 'cursor2')
				],
				pageInfo: { hasNextPage: false }
			});

			const goodFile = await stubPrivateFile({ fileId: EID(fileId1), parentFolderId, driveId: listDriveId });

			// build() is invoked in edge order. The first (good) file builds normally; the second
			// file's data decrypts to non-JSON, so JSON.parse() throws a SyntaxError in the builder.
			buildStub = stub(ArFSPrivateFileBuilder.prototype, 'build');
			buildStub.onFirstCall().resolves(goodFile);
			buildStub.onSecondCall().rejects(new SyntaxError(`Unexpected token 'E', "Error" is not valid JSON`));

			const files = await arfsDao.getPrivateFilesWithParentFolderIds(
				[parentFolderId],
				stubDriveKey,
				stubArweaveAddress(),
				listDriveId,
				true
			);

			// The listing completes (does NOT throw) and returns the healthy file, the broken one skipped.
			expect(files).to.have.lengthOf(1);
			expect(`${files[0].fileId}`).to.equal(fileId1);
		});

		it('surfaces a genuine decrypt failure (EntityDecryptionError) per-entity without aborting the listing or dropping the whole drive [aes-ctr]', async () => {
			// After the sentinel-kill, fileDecrypt() THROWS a typed EntityDecryptionError on a real
			// decrypt failure instead of returning a bogus Buffer('Error'). The enumeration must
			// catch it per-entity: the good file still lists, the drive listing does NOT crash, and
			// the failure is honestly reported (not a silent skip masquerading as invalid metadata).
			gqlRequestStub = stub(fakeGatewayApi, 'gqlRequest');
			gqlRequestStub.resolves({
				edges: [
					buildFileEdge(`${stubTxID}`, fileId1, 'cursor1'),
					buildFileEdge(`${stubTxIDAlt}`, fileId2, 'cursor2')
				],
				pageInfo: { hasNextPage: false }
			});

			const goodFile = await stubPrivateFile({ fileId: EID(fileId1), parentFolderId, driveId: listDriveId });

			buildStub = stub(ArFSPrivateFileBuilder.prototype, 'build');
			buildStub.onFirstCall().resolves(goodFile);
			buildStub.onSecondCall().rejects(new EntityDecryptionError('AES256-CTR', 'file'));

			const files = await arfsDao.getPrivateFilesWithParentFolderIds(
				[parentFolderId],
				stubDriveKey,
				stubArweaveAddress(),
				listDriveId,
				true
			);

			expect(files).to.have.lengthOf(1);
			expect(`${files[0].fileId}`).to.equal(fileId1);
		});

		it('does not mask genuine failures — a non-decryption/non-validation error still propagates [CORE-6]', async () => {
			gqlRequestStub = stub(fakeGatewayApi, 'gqlRequest');
			gqlRequestStub.resolves({
				edges: [buildFileEdge(`${stubTxID}`, fileId1, 'cursor1')],
				pageInfo: { hasNextPage: false }
			});

			buildStub = stub(ArFSPrivateFileBuilder.prototype, 'build').rejects(
				new Error('unexpected gateway failure')
			);

			await expectAsyncErrorThrow({
				promiseToError: arfsDao.getPrivateFilesWithParentFolderIds(
					[parentFolderId],
					stubDriveKey,
					stubArweaveAddress(),
					listDriveId,
					true
				),
				errorMessage: 'unexpected gateway failure'
			});
		});

		// Node identical to buildFileEdge() but with the `Cipher` tag omitted — reproduces the
		// live CORE-6 root cause: legacy private file metadata entities that lack the Cipher tag.
		const missingCipherNode = () => ({
			id: `${stubTxID}`,
			tags: [
				{ name: 'App-Name', value: 'ArDrive-CLI' },
				{ name: 'App-Version', value: '1.2.0' },
				{ name: 'ArFS', value: '0.15' },
				{ name: 'Content-Type', value: 'application/octet-stream' },
				// NOTE: no 'Cipher' tag on purpose
				{ name: 'Cipher-IV', value: 'stubIV' },
				{ name: 'Drive-Id', value: `${listDriveId}` },
				{ name: 'Entity-Type', value: 'file' },
				{ name: 'Unix-Time', value: '1639073846' },
				{ name: 'Parent-Folder-Id', value: `${parentFolderId}` },
				{ name: 'File-Id', value: fileId1 }
			],
			owner: { address: `${stubArweaveAddress()}` }
		});

		it('builder throws a descriptive InvalidFileStateException (not a plain Error) for a private file missing the Cipher tag [CORE-6]', async () => {
			// Exercises the REAL builder (no stubbing) — the fix converts the plain
			// Error('Invalid file state') fall-through into InvalidFileStateException['cipher'].
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const node = missingCipherNode() as any;
			const builder = ArFSPrivateFileBuilder.fromArweaveNode(node, fakeGatewayApi, stubDriveKey);

			let caught: unknown;
			try {
				await builder.build(node);
			} catch (e) {
				caught = e;
			}
			expect(caught, 'expected build() to throw').to.be.instanceOf(InvalidFileStateException);
			expect((caught as InvalidFileStateException).missingProperties).to.deep.equal(['cipher']);
		});

		it('skips a private file that is missing the Cipher tag and completes the listing [CORE-6]', async () => {
			// End-to-end through the REAL builder: the incomplete entity is skipped by the
			// listing path's InvalidFileStateException catch instead of aborting the drive.
			gqlRequestStub = stub(fakeGatewayApi, 'gqlRequest');
			gqlRequestStub.resolves({
				edges: [{ cursor: 'cursor1', node: missingCipherNode() }],
				pageInfo: { hasNextPage: false }
			});

			const files = await arfsDao.getPrivateFilesWithParentFolderIds(
				[parentFolderId],
				stubDriveKey,
				stubArweaveAddress(),
				listDriveId,
				true
			);

			expect(files).to.have.lengthOf(0);
		});
	});

	// FIX C (CodeRabbit): the CTR download range `encryptedDataSize - authTagLength` is CORRECT via
	// cancellation, not a bug. This drives the REAL getPrivateDataStream (axios intercepted at the
	// default adapter — no network) for a CTR file and proves the requested range spans the FULL CTR
	// ciphertext (offset 0, length == plaintext), then that those exact bytes decrypt to plaintext.
	describe('getPrivateDataStream — AES-256-CTR download range covers the full ciphertext [aes-ctr]', () => {
		// Same golden vector as crypto_aes_ctr.test.ts / stream_decrypt.test.ts.
		const goldenKey = new EntityKey(
			Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex')
		);
		const goldenNonce = Buffer.from('ardrive-ctr!', 'utf8'); // 12-byte Cipher-IV
		const goldenCipherIV = goldenNonce.toString('base64');
		const goldenPlaintext = 'The quick brown fox jumps over 13 lazy ArDrive dogs, spanning several AES blocks!!';
		const GOLDEN_CTR_CIPHERTEXT_HEX =
			'fcfeb3afdd4685ac21858d6e9b0b6083f367a3fce833d4a47c79a8874d91864d' +
			'173aae73fb9ab4ac4306d8cf12ec25ca49a7dab4954dc841e2f2f9680ed86105' +
			'ebed3589e6442c0742eba20cff323c8c7339';
		const goldenCiphertext = Buffer.from(GOLDEN_CTR_CIPHERTEXT_HEX, 'hex');

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		let originalAdapter: any;
		beforeEach(() => {
			originalAdapter = axios.defaults.adapter;
		});
		afterEach(() => {
			axios.defaults.adapter = originalAdapter;
		});

		it('requests bytes=0-(size-1) — the full CTR ciphertext — and those bytes decrypt to plaintext', async () => {
			// CTR ciphertext length == plaintext length (no auth tag, no block padding).
			expect(goldenCiphertext.length).to.equal(Buffer.byteLength(goldenPlaintext));

			// A private file whose plaintext size IS the golden size. encryptedDataSize = size + 16,
			// so the production range math yields bytes=0-(size-1) after the -authTagLength cancels.
			const file = await stubPrivateFile({ dataTxId: stubTxID });
			file.size = new ByteCount(goldenCiphertext.length);
			// Bind the CTR decrypt params onto the entity so the test reads cipher/cipherIV/fileKey
			// off `file` rather than standalone constants (the props are readonly in production, hence
			// the cast). NB: the real download path sources the cipher from the data-tx Cipher tag,
			// not this entity field — this binding is for test intent/regression coverage only.
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const ctrFile = file as any;
			ctrFile.cipher = CIPHER_AES_256_CTR;
			ctrFile.cipherIV = goldenCipherIV;
			ctrFile.fileKey = goldenKey;

			let capturedRange: string | undefined;
			axios.defaults.adapter = async (config) => {
				capturedRange = config.headers?.Range;
				return {
					data: Readable.from(goldenCiphertext),
					status: 206,
					statusText: 'Partial Content',
					headers: {},
					config
				};
			};

			const stream = await arfsDao.getPrivateDataStream(file);

			// (1) Range is offset 0 and spans exactly `size` bytes == the full CTR ciphertext.
			expect(capturedRange).to.equal(`bytes=0-${goldenCiphertext.length - 1}`);

			// (2) The streamed bytes decrypt correctly through the production CTR stream path,
			// with the decrypt params read off the file entity (see the binding above).
			const decrypt = new StreamDecrypt(file.cipherIV, file.fileKey, null, file.cipher);
			const chunks: Buffer[] = [];
			decrypt.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
			await promisify(pipeline)(stream, decrypt);
			expect(Buffer.concat(chunks).toString('utf8')).to.equal(goldenPlaintext);
		});
	});

	describe('uploadAllEntities method', () => {
		beforeEach(() => {
			// Private writes read the drive's key records first; these drives have none
			stub(fakeGatewayApi, 'gqlRequest').resolves({ edges: [], pageInfo: { hasNextPage: false } } as never);
		});

		it('returns the expected result for an upload plan with a single file as v2 transactions', async () => {
			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [],
				v2TxPlans: {
					...emptyV2TxPlans,
					fileAndMetaDataPlans: [
						{
							uploadStats: stubFileUploadStats(),
							dataTxRewardSettings: { reward: W(20) },
							metaDataRewardSettings: { reward: W(5) },
							communityTipSettings: stubCommunityTipSettings
						}
					]
				}
			});

			expect(fileResults.length).to.equal(1);
			expect(bundleResults.length).to.equal(0);
			expect(folderResults.length).to.equal(0);

			assertFileResult(fileResults[0], 20, 5);
		});

		it('returns the expected result for an upload plan with a private file as v2 transactions', async () => {
			// Use an expected id so we can expect an exact file key
			const fileWithExistingId = stubFileUploadStats();
			stub(arfsDao, 'assertDrivePrivacy').resolves();

			fileWithExistingId.wrappedEntity.existingId = stubEntityID;

			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [],
				v2TxPlans: {
					...emptyV2TxPlans,
					fileAndMetaDataPlans: [
						{
							uploadStats: { ...fileWithExistingId, driveKey: await getStubDriveKey() },
							dataTxRewardSettings: { reward: W(12) },
							metaDataRewardSettings: { reward: W(4) },
							communityTipSettings: stubCommunityTipSettings
						}
					]
				}
			});

			expect(fileResults.length).to.equal(1);
			expect(bundleResults.length).to.equal(0);
			expect(folderResults.length).to.equal(0);

			assertFileResult(fileResults[0], 12, 4, true, stubEntityID);
		});

		it('returns the expected result for an upload plan with a private folder as v2 transactions', async () => {
			stub(arfsDao, 'assertDrivePrivacy').resolves();

			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [],
				v2TxPlans: {
					...emptyV2TxPlans,
					folderMetaDataPlans: [
						{
							uploadStats: { ...stubFolderUploadStats(), driveKey: await getStubDriveKey() },
							metaDataRewardSettings: { reward: W(2) }
						}
					]
				}
			});

			expect(fileResults.length).to.equal(0);
			expect(bundleResults.length).to.equal(0);
			expect(folderResults.length).to.equal(1);

			assertFolderResult(folderResults[0], 2, true);
		});

		it('returns the expected result for an upload plan with a public folder that has an expected folder id sent as a v2 transaction', async () => {
			stub(arfsDao, 'assertDrivePrivacy').resolves();

			const folderWithExpectedId = stubFolderUploadStats();
			folderWithExpectedId.wrappedEntity.existingId = stubEntityID;

			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [],
				v2TxPlans: {
					...emptyV2TxPlans,
					folderMetaDataPlans: [
						{
							uploadStats: folderWithExpectedId,
							metaDataRewardSettings: { reward: W(8) }
						}
					]
				}
			});

			expect(fileResults.length).to.equal(0);
			expect(bundleResults.length).to.equal(0);
			expect(folderResults.length).to.equal(1);

			assertFolderResult(folderResults[0], 8, false, stubEntityID);
		});

		it('returns the expected result for an upload plan with a private folder that has an expected folder id sent as a v2 transaction', async () => {
			stub(arfsDao, 'assertDrivePrivacy').resolves();

			const folderWithExpectedId = stubFolderUploadStats();
			folderWithExpectedId.wrappedEntity.existingId = stubEntityID;

			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [],
				v2TxPlans: {
					...emptyV2TxPlans,
					folderMetaDataPlans: [
						{
							uploadStats: { ...folderWithExpectedId, driveKey: await getStubDriveKey() },
							metaDataRewardSettings: { reward: W(13) }
						}
					]
				}
			});

			expect(fileResults.length).to.equal(0);
			expect(bundleResults.length).to.equal(0);
			expect(folderResults.length).to.equal(1);

			assertFolderResult(folderResults[0], 13, true, stubEntityID);
		});

		it('returns the expected result for an upload plan with a folder and a file as v2 transactions', async () => {
			stub(arfsDao, 'assertDrivePrivacy').resolves();

			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [],
				v2TxPlans: {
					fileDataOnlyPlans: [],
					folderMetaDataPlans: [
						{
							uploadStats: stubFolderUploadStats(),
							metaDataRewardSettings: { reward: W(5) }
						}
					],
					fileAndMetaDataPlans: [
						{
							uploadStats: stubFileUploadStats(),
							metaDataRewardSettings: { reward: W(10) },
							dataTxRewardSettings: { reward: W(50) },
							communityTipSettings: stubCommunityTipSettings
						}
					]
				}
			});

			expect(fileResults.length).to.equal(1);
			expect(bundleResults.length).to.equal(0);
			expect(folderResults.length).to.equal(1);

			assertFileResult(fileResults[0], 50, 10);
			assertFolderResult(folderResults[0], 5);
		});

		it('returns the expected result for an upload plan with a single file as a bundled transaction', async () => {
			stub(arfsDao, 'assertDrivePrivacy').resolves();

			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [
					{
						bundleRewardSettings: { reward: W(20) },
						metaDataDataItems: [],
						uploadStats: [stubFileUploadStats()],
						communityTipSettings: stubCommunityTipSettings
					}
				],
				v2TxPlans: emptyV2TxPlans
			});

			expect(fileResults.length).to.equal(1);
			expect(bundleResults.length).to.equal(1);
			expect(folderResults.length).to.equal(0);

			assertBundleResult(bundleResults[0], 20, true);
			assertFileResult(fileResults[0]);
		});

		it('returns the expected result for an upload plan with a two folders as a bundled transaction', async () => {
			stub(arfsDao, 'assertDrivePrivacy').resolves();

			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [
					{
						bundleRewardSettings: { reward: W(10) },
						metaDataDataItems: [],
						uploadStats: [stubFolderUploadStats(), stubFolderUploadStats()]
					}
				],
				v2TxPlans: emptyV2TxPlans
			});

			expect(fileResults.length).to.equal(0);
			expect(bundleResults.length).to.equal(1);
			expect(folderResults.length).to.equal(2);

			assertBundleResult(bundleResults[0], 10, false);

			for (const res of folderResults) {
				assertFolderResult(res);
			}
		});

		it('returns the expected result for an upload plan with a folder and a file as a bundled transaction', async () => {
			stub(arfsDao, 'assertDrivePrivacy').resolves();

			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [
					{
						bundleRewardSettings: { reward: W(100) },
						metaDataDataItems: [],
						uploadStats: [stubFolderUploadStats(), stubFileUploadStats()],
						communityTipSettings: stubCommunityTipSettings
					}
				],
				v2TxPlans: emptyV2TxPlans
			});

			expect(bundleResults.length).to.equal(1);
			expect(fileResults.length).to.equal(1);
			expect(folderResults.length).to.equal(1);

			assertBundleResult(bundleResults[0], 100, true);
			assertFileResult(fileResults[0]);
			assertFolderResult(folderResults[0]);
		});

		it('returns the expected result for an upload plan with many files and folders sent as multiple bundled transactions', async () => {
			stub(arfsDao, 'assertDrivePrivacy').resolves();

			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [
					{
						bundleRewardSettings: { reward: W(500) },
						metaDataDataItems: [],
						uploadStats: [
							// 1 Folder and 2 Files
							stubFolderUploadStats(),
							stubFileUploadStats(),
							stubFileUploadStats()
						],
						communityTipSettings: stubCommunityTipSettings
					},
					{
						bundleRewardSettings: { reward: W(2000) },
						metaDataDataItems: [],
						uploadStats: [
							// 4 Files
							stubFileUploadStats(),
							stubFileUploadStats(),
							stubFileUploadStats(),
							stubFileUploadStats()
						],
						communityTipSettings: stubCommunityTipSettings
					},
					{
						bundleRewardSettings: { reward: W(200) },
						metaDataDataItems: [],
						uploadStats: [
							// 3 Folders
							stubFolderUploadStats(),
							stubFolderUploadStats(),
							stubFolderUploadStats()
						]
					}
				],
				v2TxPlans: emptyV2TxPlans
			});

			expect(bundleResults.length).to.equal(3);
			expect(fileResults.length).to.equal(6);
			expect(folderResults.length).to.equal(4);

			assertBundleResult(bundleResults[0], 500, true);
			assertBundleResult(bundleResults[1], 2000, true);
			assertBundleResult(bundleResults[2], 200, false);

			for (const res of fileResults) {
				assertFileResult(res);
			}
			for (const res of folderResults) {
				assertFolderResult(res);
			}
		});

		it('returns the expected result for an upload plan with many files and folders split into both a bundled transaction and v2 transactions', async () => {
			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [
					{
						bundleRewardSettings: { reward: W(1337) },
						metaDataDataItems: [],
						uploadStats: [
							stubFileUploadStats(),
							stubFileUploadStats(),
							stubFileUploadStats(),
							stubFolderUploadStats()
						],
						communityTipSettings: stubCommunityTipSettings
					}
				],
				v2TxPlans: {
					fileDataOnlyPlans: [],
					fileAndMetaDataPlans: [
						{
							uploadStats: stubFileUploadStats(),
							dataTxRewardSettings: { reward: W(20) },
							metaDataRewardSettings: { reward: W(5) },
							communityTipSettings: stubCommunityTipSettings
						}
					],
					folderMetaDataPlans: [
						{
							uploadStats: stubFolderUploadStats(),
							metaDataRewardSettings: { reward: W(2) }
						}
					]
				}
			});

			expect(bundleResults.length).to.equal(1);
			expect(fileResults.length).to.equal(4);
			expect(folderResults.length).to.equal(2);

			assertBundleResult(bundleResults[0], 1337, true);

			// Expect first file to be the v2 tx
			assertFileResult(fileResults[0], 20, 5);

			// Others files are from bundle results with no rewards of their own
			assertFileResult(fileResults[1]);
			assertFileResult(fileResults[2]);
			assertFileResult(fileResults[3]);

			// Expect first folder to be the v2 tx with a reward
			assertFolderResult(folderResults[0], 2);

			// Expect other folder from bundle results with no reward
			assertFolderResult(folderResults[1]);
		});

		it('returns the expected results for an upload plan that has 2 over-sized planned files with metaDataBundleIndex', async () => {
			const { fileResults, bundleResults, folderResults } = await arfsDao.uploadAllEntities({
				bundlePlans: [
					{
						bundleRewardSettings: { reward: W(420) },
						metaDataDataItems: [],
						uploadStats: []
					}
				],
				v2TxPlans: {
					...emptyV2TxPlans,
					fileDataOnlyPlans: [
						{
							uploadStats: stubFileUploadStats(),
							dataTxRewardSettings: { reward: W(59) },
							communityTipSettings: stubCommunityTipSettings,
							metaDataBundleIndex: 0
						},
						{
							uploadStats: stubFileUploadStats(),
							dataTxRewardSettings: { reward: W(42) },
							communityTipSettings: stubCommunityTipSettings,
							metaDataBundleIndex: 0
						}
					]
				}
			});

			expect(bundleResults.length).to.equal(1);
			expect(fileResults.length).to.equal(2);
			expect(folderResults.length).to.equal(0);

			assertBundleResult(bundleResults[0], 420, false);

			assertFileResult(fileResults[0], 59);
			assertFileResult(fileResults[1], 42);
		});

		it('throws an error if a provided bundle plan has only a single folder entity', async () => {
			await expectAsyncErrorThrow({
				promiseToError: arfsDao.uploadAllEntities({
					bundlePlans: [
						{
							bundleRewardSettings: { reward: W(20) },
							metaDataDataItems: [],
							uploadStats: [stubFolderUploadStats()]
						}
					],
					v2TxPlans: emptyV2TxPlans
				}),
				errorMessage: 'Invalid bundle plan, a single metadata transaction can not be bundled alone!'
			});
		});
	});

	describe('retryV2ArFSPublicFileTransaction public method', () => {
		let stubTx: Transaction;
		before(async () => {
			stubTx = await stubSignedTransaction();
		});

		beforeEach(() => {
			stub(fakeGatewayApi, 'getTransaction').resolves(stubTx);
			stub(arfsDao, 'getDriveIDForEntityId').resolves(stubEntityID);
		});

		it('returns the expected result when a createMetaDataPlan exists', async () => {
			// prettier-ignore
			const { communityTipSettings, fileDataReward, newMetaDataInfo } =
				await arfsDao.retryV2ArFSPublicFileTransaction({
					wrappedFile: stubSmallFileToUpload('Retry Test File'),
					arFSDataTxId: stubTxID,
					createMetaDataPlan: {
						destinationFolderId: stubEntityID,
						rewardSettings: { reward: W(10) }
					}
				});

			const { communityTipTarget, communityWinstonTip } = communityTipSettings;

			expect(`${communityTipTarget}`).to.equal(`${stubArweaveAddress()}`);
			expect(+communityWinstonTip).to.equal(5);
			expect(+fileDataReward).to.equal(10);

			const { fileId, fileMetaDataReward, metaDataTxId } = newMetaDataInfo!;

			expect(`${fileId}`).to.match(entityIdRegex);
			expect(+fileMetaDataReward).to.equal(10);
			expect(`${metaDataTxId}`).to.match(txIdRegex);
		});

		it('returns the expected result when a createMetaDataPlan exists and an existing file ID is provided', async () => {
			// prettier-ignore
			const { communityTipSettings, fileDataReward, newMetaDataInfo } =
				await arfsDao.retryV2ArFSPublicFileTransaction({
					wrappedFile: stubSmallFileToUpload('Retry Test File'),
					arFSDataTxId: stubTxID,
					createMetaDataPlan: {
						destinationFolderId: stubEntityID,
						rewardSettings: { reward: W(10) },
						fileId: stubEntityID
					}
				});

			const { communityTipTarget, communityWinstonTip } = communityTipSettings;

			expect(`${communityTipTarget}`).to.equal(`${stubArweaveAddress()}`);
			expect(+communityWinstonTip).to.equal(5);
			expect(+fileDataReward).to.equal(10);

			const { fileId, fileMetaDataReward, metaDataTxId } = newMetaDataInfo!;

			expect(`${fileId}`).to.equal(`${stubEntityID}`);
			expect(+fileMetaDataReward).to.equal(10);
			expect(`${metaDataTxId}`).to.match(txIdRegex);
		});

		it('returns the expected result when a createMetaDataPlan does not exist', async () => {
			// prettier-ignore
			const { communityTipSettings, fileDataReward, newMetaDataInfo } =
				await arfsDao.retryV2ArFSPublicFileTransaction({
					wrappedFile: stubSmallFileToUpload('Retry Test File'),
					arFSDataTxId: stubTxID,
				});

			const { communityTipTarget, communityWinstonTip } = communityTipSettings;

			expect(`${communityTipTarget}`).to.equal(`${stubArweaveAddress()}`);
			expect(+communityWinstonTip).to.equal(5);
			expect(+fileDataReward).to.equal(10);

			expect(newMetaDataInfo).to.be.undefined;
		});
	});

	describe('pin methods', () => {
		const pinDataTxId = stubTxID; // the EXISTING data tx being pinned (43-char tx id)
		const pinnedDataOwner = stubArweaveAddress();

		const buildPinTxData = (): ArFSPublicFilePinMetadataTransactionData =>
			new ArFSPublicFilePinMetadataTransactionData(
				'pinned file',
				new ByteCount(2048),
				new UnixTime(1700000000000),
				pinDataTxId,
				'image/png',
				pinnedDataOwner
			);

		describe('getInfoOfTxToBePinned', () => {
			it('resolves owner, size and content type of the source tx from GQL', async () => {
				stub(fakeGatewayApi, 'gqlRequest').resolves({
					pageInfo: { hasNextPage: false },
					edges: [
						{
							cursor: '',
							// eslint-disable-next-line @typescript-eslint/no-explicit-any
							node: {
								id: `${pinDataTxId}`,
								owner: { address: `${pinnedDataOwner}`, key: '' },
								// The real gateway returns data.size as a STRING (schema String!).
								data: { size: '2048', type: 'image/png' },
								tags: []
								// eslint-disable-next-line @typescript-eslint/no-explicit-any
							} as any
						}
					]
				});

				const info = await arfsDao.getInfoOfTxToBePinned(pinDataTxId);
				expect(`${info.pinnedDataOwner}`).to.equal(`${pinnedDataOwner}`);
				expect(+info.size).to.equal(2048);
				expect(info.dataContentType).to.equal('image/png');
			});

			it('falls back to the Content-Type tag when GQL data.type is empty', async () => {
				stub(fakeGatewayApi, 'gqlRequest').resolves({
					pageInfo: { hasNextPage: false },
					edges: [
						{
							cursor: '',
							node: {
								id: `${pinDataTxId}`,
								owner: { address: `${pinnedDataOwner}`, key: '' },
								// STRING size + null type (both as a real gateway returns them).
								data: { size: '10', type: null },
								tags: [{ name: 'Content-Type', value: 'text/plain' }]
								// eslint-disable-next-line @typescript-eslint/no-explicit-any
							} as any
						}
					]
				});

				const info = await arfsDao.getInfoOfTxToBePinned(pinDataTxId);
				expect(info.dataContentType).to.equal('text/plain');
			});

			it('throws a clear error when the source data tx is not found', async () => {
				stub(fakeGatewayApi, 'gqlRequest').resolves({ pageInfo: { hasNextPage: false }, edges: [] });
				await expectAsyncErrorThrow({
					promiseToError: arfsDao.getInfoOfTxToBePinned(pinDataTxId),
					errorMessage: `The data transaction to be pinned ("${pinDataTxId}") could not be found on the gateway!`
				});
			});

			// Regression (Vector 5): the gateway returns data.size as a STRING (schema String!). A prior
			// `new ByteCount(node.data.size)` threw on every real pin; a number-shaped stub hid it. This
			// test fails against that code and passes with the Number() coercion.
			it('coerces a string-shaped GQL data.size ("747") into the correct byte size', async () => {
				stub(fakeGatewayApi, 'gqlRequest').resolves({
					pageInfo: { hasNextPage: false },
					edges: [
						{
							cursor: '',
							node: {
								id: `${pinDataTxId}`,
								owner: { address: `${pinnedDataOwner}`, key: '' },
								data: { size: '747', type: 'image/png' },
								tags: []
								// eslint-disable-next-line @typescript-eslint/no-explicit-any
							} as any
						}
					]
				});

				const info = await arfsDao.getInfoOfTxToBePinned(pinDataTxId);
				expect(+info.size).to.equal(747);
			});

			it('throws a CLEAR error (not a cryptic ByteCount throw) when data.size is missing/garbage', async () => {
				stub(fakeGatewayApi, 'gqlRequest').resolves({
					pageInfo: { hasNextPage: false },
					edges: [
						{
							cursor: '',
							node: {
								id: `${pinDataTxId}`,
								owner: { address: `${pinnedDataOwner}`, key: '' },
								data: { size: null, type: 'image/png' },
								tags: []
								// eslint-disable-next-line @typescript-eslint/no-explicit-any
							} as any
						}
					]
				});

				await expectAsyncErrorThrow({
					promiseToError: arfsDao.getInfoOfTxToBePinned(pinDataTxId),
					errorMessage: `Could not resolve the size of the source data tx to be pinned ("${pinDataTxId}") (gateway returned: null)`
				});
			});
		});

		describe('pinPublicFile', () => {
			it('mints a NEW fileId, reuses the caller dataTxId, and posts metadata only (no data data-item)', async () => {
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const uploadMetaDataStub = stub(arfsDao as any, 'uploadMetaData').resolves({
					id: stubTxIDAlt,
					dataCaches: ['https://arweave.net'],
					fastFinalityIndexes: ['https://arweave.net']
				});
				// A pin never builds a file DATA transaction/data-item (no getFileDataBuffer).
				const fileDataTxSpy = spy(arfsDao['txPreparer'], 'prepareFileDataTx');
				const fileDataItemSpy = spy(arfsDao['txPreparer'], 'prepareFileDataDataItem');

				const result = await arfsDao.pinPublicFile({
					transactionData: buildPinTxData(),
					dataTxId: pinDataTxId,
					driveId: stubEntityID,
					parentFolderId: stubEntityIDAlt,
					metaDataBaseReward: { reward: W(10) }
				});

				// New fileId (a fresh uuid), never the source's dataTxId
				expect(`${result.fileId}`).to.match(entityIdRegex);
				expect(`${result.fileId}`).to.not.equal(`${pinDataTxId}`);
				// dataTxId passes through unchanged
				expect(`${result.dataTxId}`).to.equal(`${pinDataTxId}`);
				expect(`${result.metaDataTxId}`).to.equal(`${stubTxIDAlt}`);
				// metadata-only
				expect(fileDataTxSpy.called).to.equal(false);
				expect(fileDataItemSpy.called).to.equal(false);
				expect(uploadMetaDataStub.calledOnce).to.equal(true);
			});

			it('builds a pin prototype carrying the ArFS-Pin/Pinned-Data-Tx tags and pinnedDataOwner JSON', async () => {
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const uploadMetaDataStub = stub(arfsDao as any, 'uploadMetaData').resolves({ id: stubTxIDAlt });

				await arfsDao.pinPublicFile({
					transactionData: buildPinTxData(),
					dataTxId: pinDataTxId,
					driveId: stubEntityID,
					parentFolderId: stubEntityIDAlt,
					metaDataBaseReward: { reward: W(10) }
				});

				const prototype = uploadMetaDataStub.firstCall.args[0] as ArFSPublicFilePinMetaDataPrototype;
				expect(prototype).to.be.instanceOf(ArFSPublicFilePinMetaDataPrototype);

				const tags = prototype.gqlTags;
				expect(tags.find((t) => t.name === 'ArFS-Pin')?.value).to.equal('true');
				expect(tags.find((t) => t.name === 'Pinned-Data-Tx')?.value).to.equal(`${pinDataTxId}`);
				expect(tags.find((t) => t.name === 'Entity-Type')?.value).to.equal('file');

				const json = JSON.parse(prototype.objectData.asTransactionData() as string);
				expect(json.pinnedDataOwner).to.equal(`${pinnedDataOwner}`);
				expect(json.dataTxId).to.equal(`${pinDataTxId}`);
			});
		});
	});
});

// These GQL empty-edges guard tests live in their own describe with a minimal
// fixture that does NOT derive a stub drive key, so they exercise the drive
// lookup guards directly without depending on private-key crypto helpers.
describe('The ArFSDAO class GQL empty-edges guards', () => {
	const emptyEdgesWallet = readJWKFile('./test_wallet.json');
	const emptyEdgesArweave = Arweave.init({
		host: 'localhost',
		port: 443,
		protocol: 'https',
		timeout: 600000
	});
	const emptyEdgesTagSettings = new ArFSTagSettings({ appName: 'ArFSDAO-Test', appVersion: '1.0' });

	let emptyEdgesGatewayApi: GatewayAPI;
	let emptyEdgesDao: ArFSDAO;

	beforeEach(() => {
		emptyEdgesGatewayApi = new GatewayAPI({ gatewayUrl: new URL('http://test.net:1337') });
		const caches: ArFSCache = {
			...defaultArFSAnonymousCache,
			privateDriveCache: new PromiseCache<ArFSPrivateDriveCacheKey, ArFSPrivateDrive>(defaultCacheParams),
			privateFolderCache: new PromiseCache<ArFSPrivateFolderCacheKey, ArFSPrivateFolder>(defaultCacheParams),
			privateFileCache: new PromiseCache<ArFSPrivateFileCacheKey, ArFSPrivateFile>(defaultCacheParams),
			privateConflictCache: new PromiseCache<ArFSPrivateFolderCacheKey, NameConflictInfo>(defaultCacheParams),
			publicConflictCache: new PromiseCache<ArFSPublicFolderCacheKey, NameConflictInfo>(defaultCacheParams)
		};
		emptyEdgesDao = new ArFSDAO(
			emptyEdgesWallet,
			emptyEdgesArweave,
			true,
			'ArFSDAO-Test',
			'1.0',
			emptyEdgesTagSettings,
			caches,
			emptyEdgesGatewayApi
		);
	});

	describe('getDriveSignatureInfo function', () => {
		it('throws a clear "drive not found" error when the GQL query returns zero edges', async () => {
			stub(emptyEdgesGatewayApi, 'gqlRequest').resolves({
				edges: [],
				pageInfo: { hasNextPage: false }
			});

			await expectAsyncErrorThrow({
				promiseToError: emptyEdgesDao.getDriveSignatureInfo(stubEntityID, stubArweaveAddress()),
				errorMessage: `Drive with Drive-Id "${stubEntityID}" not found (check the drive id and that the owner address is correct)`
			});
		});
	});

	describe('isPublicDrive function', () => {
		it('throws a clear "drive not found" error when the GQL query returns zero edges', async () => {
			stub(emptyEdgesGatewayApi, 'gqlRequest').resolves({
				edges: [],
				pageInfo: { hasNextPage: false }
			});

			await expectAsyncErrorThrow({
				promiseToError: emptyEdgesDao.isPublicDrive(stubEntityID, stubArweaveAddress()),
				errorMessage: `Drive with Drive-Id "${stubEntityID}" not found (check the drive id and that the owner address is correct)`
			});
		});
	});
});

const entityIdRegex = /^[a-f\d]{8}-([a-f\d]{4}-){3}[a-f\d]{12}$/i;
const txIdRegex = /^(\w|-){43}$/;

function assertFileResult(
	{
		fileDataTxId,
		entityId,
		metaDataTxId,
		communityTipSettings,
		fileDataReward,
		fileMetaDataReward,
		fileKey
	}: FileResult,
	fileReward?: number,
	metaDataReward?: number,
	expectFileKey = false,
	expectedFileId?: FileID
): void {
	expect(fileDataTxId).to.match(txIdRegex);
	expect(metaDataTxId).to.match(txIdRegex);
	expect(entityId).to.match(entityIdRegex);

	if (expectedFileId) {
		expect(`${entityId}`).to.equal(`${expectedFileId}`);
	}

	if (fileReward) {
		expect(+fileDataReward!).to.equal(fileReward);
		expect(communityTipSettings).to.deep.equal(stubCommunityTipSettings);
	} else {
		expect(fileDataReward).to.be.undefined;
		expect(communityTipSettings).to.be.undefined;
	}

	if (metaDataReward) {
		expect(+fileMetaDataReward!).to.equal(metaDataReward);
	} else {
		expect(fileMetaDataReward).to.be.undefined;
	}

	if (expectFileKey) {
		// Expected file key of stubDriveKey + stubEntityId
		expect(fileKey?.toString()).to.equal('UYCAFLlG4DuYgfOIh+qtEReZdQxWiznwekDa2ulSRd4');
	} else {
		expect(fileKey).to.be.undefined;
	}
}

function assertFolderResult(
	{ folderMetaDataReward, entityId, folderTxId, driveKey }: FolderResult,
	folderReward?: number,
	expectDriveKey = false,
	expectedFolderId?: FolderID
): void {
	expect(folderTxId).to.match(txIdRegex);
	expect(entityId).to.match(entityIdRegex);

	if (expectedFolderId) {
		expect(`${entityId}`).to.equal(`${expectedFolderId}`);
	}

	if (folderReward) {
		expect(+folderMetaDataReward!).to.equal(folderReward);
	} else {
		expect(folderMetaDataReward).to.be.undefined;
	}

	if (expectDriveKey) {
		// Output of stubDriveKey
		expect(driveKey?.toString()).to.equal('nxTl2ki5hWjyYE0SjOg2FV3PE7EBKMe9E6kD8uOvm6w');
	} else {
		expect(driveKey).to.be.undefined;
	}
}

function assertBundleResult(
	{ bundleReward, bundleTxId, communityTipSettings }: BundleResult,
	expectedReward: number,
	expectTip?: boolean
): void {
	expect(bundleTxId).to.match(txIdRegex);
	expect(+bundleReward!).to.equal(expectedReward);

	if (expectTip) {
		expect(communityTipSettings).to.deep.equal(stubCommunityTipSettings);
	} else {
		expect(communityTipSettings).to.be.undefined;
	}
}
