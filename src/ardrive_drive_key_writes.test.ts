import { expect } from 'chai';
import { restore, spy, stub } from 'sinon';
import { ArDrive } from './ardrive';
import { ArFSDAO } from './arfs/arfsdao';
import { ArFSPrivateFile } from './arfs/arfs_entities';
import { ArFSTagSettings } from './arfs/arfs_tag_settings';
import {
	DataKeyMismatchError,
	DriveKeyOutdatedError,
	RingDriveKey,
	clearDriveKeyRingCache
} from './arfs/drive_key_ring_resolver';
import { ArFSPrivateFileToDownload } from './arfs/arfs_file_wrapper';
import { Readable } from 'stream';
import { tmpdir } from 'os';
import { DriveKeyVersion, ORIGINAL_DRIVE_KEY_ID, driveKeyIdOf, sealDriveKeyRecord } from './arfs/drive_key_versions';
import { ArFSPrivateFileMetadataTransactionData, ArFSPrivateFolderTransactionData } from './arfs/tx/arfs_tx_data_types';
import { ArFSDAOAuthenticatedWeb } from './web/arfsdao_authenticated_web';
import { ArDriveCommunityOracle } from './community/ardrive_community_oracle';
import { JWKWallet } from './jwk_wallet';
import { GatewayAPI } from './utils/gateway_api';
import { GatewayOracle } from './pricing/gateway_oracle';
import { ARDataPriceRegressionEstimator } from './pricing/ar_data_price_regression_estimator';
import {
	ADDR,
	ByteCount,
	stubTransactionID,
	DriveSignatureType,
	EID,
	FeeMultiple,
	GQLNodeInterface,
	UnixTime,
	W
} from './types';
import { DriveKey, VersionedDriveKey } from './types/entity_key';
import { readJWKFile } from './utils/common';
import { deriveFileKey } from './utils/crypto';
import { WalletDAO } from './wallet_dao';
import { ArFSUploadPlanner } from './arfs/arfs_upload_planner';
import { fakeArweave } from '../tests/stubs';

/** ArDrive converts the caller's drive key before any private write, so an older key never posts. */
describe('ArDrive private writes to a drive whose password was changed', () => {
	const wallet = readJWKFile('./test_wallet.json') as JWKWallet;
	const driveId = EID('6939b9e0-cc98-42cb-bae0-5888eca78885');
	const folderId = EID('22222222-2222-4222-8222-222222222222');
	const fileId = EID('33333333-3333-4333-8333-333333333333');
	const parentId = EID('11111111-1111-4111-8111-111111111111');
	const k1Id = '3f0e6c1a-8d2b-4f57-9a61-0c5d7e2b4a10';
	const k0 = new DriveKeyVersion(ORIGINAL_DRIVE_KEY_ID, new Uint8Array(32).fill(1));
	const k1 = new DriveKeyVersion(k1Id, new Uint8Array(32).fill(2));
	const asDriveKey = (k: DriveKeyVersion) => new VersionedDriveKey(Buffer.from(k.bytes), DriveSignatureType.v2);
	const sealed = sealDriveKeyRecord({ driveId: `${driveId}`, key: k1, earlier: [k0] });

	let arDrive: ArDrive;
	let dao: ArFSDAO;
	let uploadMetaData: sinon.SinonStub;

	beforeEach(() => {
		clearDriveKeyRingCache();
		const arFSTagSettings = new ArFSTagSettings({ appName: 'Unit Test', appVersion: '1.2' });
		const communityOracle = new ArDriveCommunityOracle(fakeArweave);
		const priceEstimator = new ARDataPriceRegressionEstimator(true, new GatewayOracle());
		dao = new ArFSDAO(wallet, fakeArweave, true, 'Unit Test', '1.2', arFSTagSettings);
		arDrive = new ArDrive(
			wallet,
			new WalletDAO(fakeArweave, 'Unit Test', '1.2'),
			dao,
			communityOracle,
			'Unit Test',
			'1.0',
			priceEstimator,
			new FeeMultiple(1.0),
			true,
			arFSTagSettings,
			new ArFSUploadPlanner({ arFSTagSettings, priceEstimator, communityOracle })
		);

		const gatewayApi = new GatewayApi();
		// A gateway answers with transactions by the owner the query names
		stub(gatewayApi, 'gqlRequest').callsFake(async ({ query }) => ({
			pageInfo: { hasNextPage: false },
			edges: [
				{
					cursor: 'c',
					node: {
						id: 'record'.padEnd(43, '0'),
						owner: { address: /owners: \["([^"]+)"\]/.exec(query)?.[1] ?? '' },
						tags: [
							{ name: 'Entity-Type', value: 'drive-key' },
							{ name: 'Cipher', value: 'AES256-GCM' },
							{ name: 'Drive-Id', value: `${driveId}` },
							{ name: 'Drive-Key-Id', value: k1Id },
							{ name: 'Cipher-IV', value: Buffer.from(sealed.iv).toString('base64') }
						]
					} as GQLNodeInterface
				}
			]
		}));
		stub(gatewayApi, 'getTxData').resolves(Buffer.from(sealed.data));
		stub(gatewayApi, 'getTxDataBounded').resolves(Buffer.from(sealed.data));
		(dao as unknown as { gatewayApi: GatewayAPI }).gatewayApi = gatewayApi;

		stub(dao, 'getOwnerForDriveId').resolves(ADDR(`${'o'.repeat(43)}`));
		stub(dao, 'getDriveIdForFileId').resolves(driveId);
		stub(dao, 'getDriveIdForFolderId').resolves(driveId);
		uploadMetaData = stub(dao as unknown as { uploadMetaData: () => Promise<unknown> }, 'uploadMetaData').rejects(
			new Error('nothing may be posted')
		);
	});
	afterEach(() => restore());

	class GatewayApi extends GatewayAPI {
		constructor() {
			super({ gatewayUrl: new URL('http://localhost:1'), maxRetriesPerRequest: 1 });
		}
	}

	const older = asDriveKey(k0);
	const newest = asDriveKey(k1);

	const entryPoints: [string, (key: VersionedDriveKey) => Promise<unknown>][] = [
		['movePrivateFile', (driveKey) => arDrive.movePrivateFile({ fileId, newParentFolderId: parentId, driveKey })],
		[
			'movePrivateFolder',
			(driveKey) => arDrive.movePrivateFolder({ folderId, newParentFolderId: parentId, driveKey })
		],
		['renamePrivateFile', (driveKey) => arDrive.renamePrivateFile({ fileId, newName: 'n', driveKey })],
		['renamePrivateFolder', (driveKey) => arDrive.renamePrivateFolder({ folderId, newName: 'n', driveKey })],
		['hidePrivateFile', (driveKey) => arDrive.hidePrivateFile({ fileId, driveKey })],
		['unhidePrivateFile', (driveKey) => arDrive.unhidePrivateFile({ fileId, driveKey })],
		['hidePrivateFolder', (driveKey) => arDrive.hidePrivateFolder({ folderId, driveKey })],
		['unhidePrivateFolder', (driveKey) => arDrive.unhidePrivateFolder({ folderId, driveKey })],
		['renamePrivateDrive', (driveKey) => arDrive.renamePrivateDrive({ driveId, newName: 'n', driveKey })],
		[
			'createPrivateFolder',
			(driveKey) => arDrive.createPrivateFolder({ folderName: 'n', parentFolderId: parentId, driveKey })
		],
		[
			'uploadAllEntities',
			(driveKey) =>
				arDrive.uploadAllEntities({
					entitiesToUpload: [{ destFolderId: parentId, wrappedEntity: {} as never, destName: 'n', driveKey }]
				})
		]
	];

	for (const [name, call] of entryPoints) {
		it(`${name} refuses an older key before anything is read or posted`, async () => {
			let error: unknown;
			try {
				await call(older);
			} catch (e) {
				error = e;
			}
			expect(error).to.be.instanceOf(DriveKeyOutdatedError);
			expect(uploadMetaData.called).to.be.false;
		});
	}

	describe('a DAO called directly with folder data already encrypted', () => {
		const owner = ADDR(`${'o'.repeat(43)}`);

		/** The DAO's own createPrivateFolder, with folder data encrypted under [key]. */
		async function createWith(target: ArFSDAO | ArFSDAOAuthenticatedWeb, key: DriveKey): Promise<unknown> {
			const folderData = await ArFSPrivateFolderTransactionData.from('n', key);
			try {
				await target.createPrivateFolder({ driveId, parentFolderId: parentId, folderData, owner } as never);
			} catch (e) {
				return e;
			}
			return undefined;
		}

		function webDao(): { web: ArFSDAOAuthenticatedWeb; posted: sinon.SinonStub } {
			const web = new ArFSDAOAuthenticatedWeb(
				{} as never,
				(dao as unknown as { gatewayApi: GatewayAPI }).gatewayApi
			);
			const posted = stub(web as unknown as { uploadMetaData: () => Promise<unknown> }, 'uploadMetaData').rejects(
				new Error('nothing may be posted')
			);
			return { web, posted };
		}

		it('ArFSDAO refuses folder data encrypted under an older key, and posts nothing', async () => {
			expect(await createWith(dao, older)).to.be.instanceOf(DriveKeyOutdatedError);
			expect(uploadMetaData.called).to.be.false;
		});

		it('ArFSDAO lets folder data encrypted under the key driveKeyForWriting gives through to the post', async () => {
			const error = await createWith(dao, await dao.driveKeyForWriting(driveId, newest, owner));
			expect(error).to.not.be.instanceOf(DriveKeyOutdatedError);
			expect(uploadMetaData.calledOnce).to.be.true;
		});

		it('ArFSDAO refuses the newest key without its key ID: the folder would lack its Drive-Key-Id tag', async () => {
			expect(await createWith(dao, newest)).to.be.instanceOf(DriveKeyOutdatedError);
			expect(uploadMetaData.called).to.be.false;
		});

		it('the web DAO refuses folder data encrypted under an older key, and posts nothing', async () => {
			const { web, posted } = webDao();
			expect(await createWith(web, older)).to.be.instanceOf(DriveKeyOutdatedError);
			expect(posted.called).to.be.false;
		});

		/** The DAO's own movePrivateFolder, with folder data encrypted under [key]. */
		async function moveFolderWith(key: DriveKey): Promise<unknown> {
			stub(dao, 'getDriveOwnerForFolderId').resolves(owner);
			const transactionData = await ArFSPrivateFolderTransactionData.from('n', key);
			const originalMetaData = { driveId, entityId: folderId, driveKey: key, customMetaDataGqlTags: {} };
			try {
				await dao.movePrivateFolder({
					originalMetaData,
					transactionData,
					newParentFolderId: parentId
				} as never);
			} catch (e) {
				return e;
			}
			return undefined;
		}

		/** The DAO's own movePrivateFile: the file was read with [readKey], its new metadata made under [key]. */
		async function moveFileWith(readKey: DriveKey, key: DriveKey): Promise<unknown> {
			stub(dao, 'getDriveOwnerForFileId').resolves(owner);
			const transactionData = await ArFSPrivateFileMetadataTransactionData.from(
				'n',
				new ByteCount(1),
				new UnixTime(1),
				stubTransactionID,
				'text/plain',
				fileId,
				key
			);
			const originalMetaData = {
				driveId,
				entityId: fileId,
				fileId,
				driveKey: readKey,
				fileKey: await deriveFileKey(`${fileId}`, readKey),
				customMetaDataGqlTags: {}
			};
			try {
				await dao.movePrivateFile({
					originalMetaData,
					transactionData,
					newParentFolderId: parentId
				} as never);
			} catch (e) {
				return e;
			}
			return undefined;
		}

		it('ArFSDAO movePrivateFolder refuses folder data encrypted under an older key, and posts nothing', async () => {
			expect(await moveFolderWith(older)).to.be.instanceOf(DriveKeyOutdatedError);
			expect(uploadMetaData.called).to.be.false;
		});

		it('ArFSDAO movePrivateFolder lets the key driveKeyForWriting gives through to the post', async () => {
			const error = await moveFolderWith(await dao.driveKeyForWriting(driveId, newest, owner));
			expect(error).to.not.be.instanceOf(DriveKeyOutdatedError);
			expect(uploadMetaData.calledOnce).to.be.true;
		});

		it('ArFSDAO movePrivateFile refuses file metadata encrypted under an older key, and posts nothing', async () => {
			const writing = await dao.driveKeyForWriting(driveId, newest, owner);
			expect(await moveFileWith(writing, older)).to.be.instanceOf(DriveKeyOutdatedError);
			expect(uploadMetaData.called).to.be.false;
		});

		it('ArFSDAO movePrivateFile refuses the newest key without its key ID, and posts nothing', async () => {
			const writing = await dao.driveKeyForWriting(driveId, newest, owner);
			expect(await moveFileWith(writing, newest)).to.be.instanceOf(DriveKeyOutdatedError);
			expect(uploadMetaData.called).to.be.false;
		});

		it('ArFSDAO movePrivateFile refuses a file read with an older key, and posts nothing', async () => {
			expect(await moveFileWith(older, older)).to.be.instanceOf(DriveKeyOutdatedError);
			expect(uploadMetaData.called).to.be.false;
		});

		it('ArFSDAO movePrivateFile lets file metadata under the key driveKeyForWriting gives through', async () => {
			const writing = await dao.driveKeyForWriting(driveId, newest, owner);
			const error = await moveFileWith(writing, writing);
			expect(error).to.not.be.instanceOf(DriveKeyOutdatedError);
			expect(uploadMetaData.calledOnce).to.be.true;
		});

		it('the web DAO lets folder data encrypted under the key driveKeyForWriting gives through to the post', async () => {
			const { web, posted } = webDao();
			const error = await createWith(web, await web.driveKeyForWriting(driveId, newest, owner));
			expect(error).to.not.be.instanceOf(DriveKeyOutdatedError);
			expect(posted.calledOnce).to.be.true;
		});
	});

	it('renamePrivateFile writes with the newest key and keeps the data key', async () => {
		const fileKey = await deriveFileKey(`${fileId}`, older);
		const file = {
			fileId,
			driveId,
			name: 'old',
			size: new ByteCount(1),
			lastModifiedDate: new UnixTime(1),
			dataTxId: stubTransactionID,
			dataContentType: 'text/plain',
			parentFolderId: parentId,
			customMetaDataJson: {},
			fileKey
		} as unknown as ArFSPrivateFile;
		const getPrivateFile = stub(dao, 'getPrivateFile').resolves(file);
		stub(dao, 'getPrivateEntityNamesInFolder').resolves([]);
		stub(arDrive, 'estimateAndAssertCostOfFolderUpload').resolves({ metaDataBaseReward: W(1) } as never);
		const renamed = stub(dao, 'renamePrivateFile').resolves({
			entityId: fileId,
			fileKey,
			metaDataTxId: stubTransactionID
		} as never);
		const from = spy(ArFSPrivateFileMetadataTransactionData, 'from');

		await arDrive.renamePrivateFile({ fileId, newName: 'new', driveKey: newest });

		expect(getPrivateFile.firstCall.args[1]).to.be.instanceOf(RingDriveKey);
		expect(renamed.firstCall.args[0].driveKey).to.be.instanceOf(RingDriveKey);
		// The cost estimate is built from the same metadata: new key, the data's file key
		expect(from.firstCall.args[6]).to.be.instanceOf(RingDriveKey);
		expect(from.firstCall.args[9]).to.equal(fileKey);
	});

	it('createPrivateFolder encrypts with the newest key', async () => {
		stub(dao, 'assertDrivePrivacy').resolves();
		stub(dao, 'getPrivateEntityNamesInFolder').resolves([]);
		stub(arDrive, 'estimateAndAssertCostOfFolderUpload').resolves({ metaDataBaseReward: W(1) } as never);
		const created = stub(dao, 'createPrivateFolder').resolves({
			folderId,
			metaDataTxId: stubTransactionID
		} as never);

		await arDrive.createPrivateFolder({ folderName: 'n', parentFolderId: parentId, driveKey: newest });

		const { folderData } = created.firstCall.args[0];
		expect(folderData.driveKey).to.be.instanceOf(RingDriveKey);
		expect(driveKeyIdOf(folderData.driveKey)).to.equal(k1Id);
	});

	// Large (AES256-CTR) data has no tag of its own: opened with a wrong key it gives garbage.
	describe('downloadPrivateFile', () => {
		const fileUnder = async (k: VersionedDriveKey) =>
			({
				fileId,
				driveId,
				name: 'big.bin',
				dataTxId: stubTransactionID,
				fileKey: await deriveFileKey(`${fileId}`, k)
			}) as unknown as ArFSPrivateFile;
		const ctrData = (driveKeyId?: string) =>
			stub(dao, 'getCipherIVOfPrivateTransactionIDs').resolves([
				{ txId: stubTransactionID, cipherIV: 'AAAAAAAAAAAAAAAA', cipher: 'AES256-CTR', driveKeyId }
			]);

		it("opens data with the key its file's metadata gives it, not one made from the key given", async () => {
			stub(dao, 'getPrivateFile').resolves(await fileUnder(older));
			ctrData();
			stub(dao, 'getPrivateDataStream').resolves(Readable.from([]));
			const write = stub(ArFSPrivateFileToDownload.prototype, 'write').resolves();

			await arDrive.downloadPrivateFile({ fileId, driveKey: newest, destFolderPath: tmpdir() });
			expect(write.calledOnce).to.be.true;
		});

		it('refuses data tagged with another key before reading a byte of it', async () => {
			stub(dao, 'getPrivateFile').resolves(await fileUnder(older));
			ctrData(k1Id);
			const dataStream = stub(dao, 'getPrivateDataStream').resolves(Readable.from([]));

			const error = await arDrive
				.downloadPrivateFile({ fileId, driveKey: newest, destFolderPath: tmpdir() })
				.then(
					() => undefined,
					(e) => e
				);
			expect(error).to.be.instanceOf(DataKeyMismatchError);
			expect(dataStream.called).to.be.false;
		});
	});
});
