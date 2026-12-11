import { expect } from 'chai';
import { restore, stub } from 'sinon';
import { JWKWallet } from '../jwk_wallet';
import { readJWKFile } from '../utils/common';
import { fakeArweave } from '../../tests/stubs';
import { ADDR, DriveSignatureType, EID, GQLNodeInterface, GQLTransactionsResultInterface } from '../types';
import { EntityKey, VersionedDriveKey } from '../types/entity_key';
import { gatewayUrlForArweave } from '../utils/common';
import { deriveFileKey, fileDecrypt, fileEncrypt } from '../utils/crypto';
import { GatewayAPI } from '../utils/gateway_api';
import { ArFSPrivateFileBuilder } from './arfs_builders/arfs_file_builders';
import { ArFSPrivateFolderBuilder } from './arfs_builders/arfs_folder_builders';
import { ArweaveSigner } from '@dha-team/arbundles';
import { ArFSDAOAuthenticatedWeb } from '../web/arfsdao_authenticated_web';
import { ArFSDAO } from './arfsdao';
import { ArFSPrivateFile, ArFSPrivateFolder } from './arfs_entities';
import { DriveKeyOutdatedError, RingDriveKey, clearDriveKeyRingCache } from './drive_key_ring_resolver';
import { DriveKeyVersion, ORIGINAL_DRIVE_KEY_ID, b64u, sealDriveKeyRecord } from './drive_key_versions';
import { ArFSPrivateFileMetaDataPrototype, ArFSPrivateFolderMetaDataPrototype } from './tx/arfs_prototypes';
import { ArFSPrivateFileMetadataTransactionData, ArFSPrivateFolderTransactionData } from './tx/arfs_tx_data_types';

/**
 * Every private write to a drive whose password was changed uses the drive's newest key, names it in
 * `Drive-Key-Id`, and a file edit that keeps its data records the data's own key as `dataKey`.
 */
const wallet = readJWKFile('./test_wallet.json') as JWKWallet;

describe('private writes to a drive whose password was changed', () => {
	const driveId = '6939b9e0-cc98-42cb-bae0-5888eca78885';
	const owner = 'o'.repeat(43);
	const parentFolderId = '11111111-1111-4111-8111-111111111111';
	const folderId = '22222222-2222-4222-8222-222222222222';
	const fileId = '33333333-3333-4333-8333-333333333333';
	const k1Id = '3f0e6c1a-8d2b-4f57-9a61-0c5d7e2b4a10';
	const k0 = new DriveKeyVersion(ORIGINAL_DRIVE_KEY_ID, new Uint8Array(32).fill(1));
	const k1 = new DriveKeyVersion(k1Id, new Uint8Array(32).fill(2));
	const asDriveKey = (k: DriveKeyVersion) => new VersionedDriveKey(Buffer.from(k.bytes), DriveSignatureType.v2);
	const sealed = sealDriveKeyRecord({ driveId, key: k1, earlier: [k0] });
	const recordData = Buffer.from(sealed.data);

	let dao: ArFSDAO;
	let gatewayApi: GatewayAPI;
	let uploads: (ArFSPrivateFileMetaDataPrototype | ArFSPrivateFolderMetaDataPrototype)[];
	let records: boolean;
	const entityData = new Map<string, Buffer>();

	const page = (nodes: GQLNodeInterface[]): GQLTransactionsResultInterface => ({
		pageInfo: { hasNextPage: false },
		edges: nodes.map((node) => ({ cursor: node.id, node }))
	});
	const recordNode = {
		id: 'record'.padEnd(43, '0'),
		owner: { address: owner },
		tags: [
			{ name: 'Entity-Type', value: 'drive-key' },
			{ name: 'Cipher', value: 'AES256-GCM' },
			{ name: 'Drive-Id', value: driveId },
			{ name: 'Drive-Key-Id', value: k1Id },
			{ name: 'Cipher-IV', value: Buffer.from(sealed.iv).toString('base64') }
		]
	} as GQLNodeInterface;

	const commonTags = (key: DriveKeyVersion, entityType: string, sealedMeta: { cipher: string; cipherIV: string }) => [
		{ name: 'App-Name', value: 'ArDrive-Web' },
		{ name: 'ArFS', value: '0.15' },
		{ name: 'Content-Type', value: 'application/octet-stream' },
		{ name: 'Drive-Id', value: driveId },
		{ name: 'Entity-Type', value: entityType },
		{ name: 'Parent-Folder-Id', value: parentFolderId },
		{ name: 'Unix-Time', value: '1700000000' },
		{ name: 'Cipher', value: sealedMeta.cipher },
		{ name: 'Cipher-IV', value: sealedMeta.cipherIV },
		...(key.tagValue ? [{ name: 'Drive-Key-Id', value: key.tagValue }] : [])
	];

	/** A file whose metadata (and so data) was written under `key`, read with `readWith` */
	async function readFile(key: DriveKeyVersion, readWith: DriveKeyVersion = key): Promise<ArFSPrivateFile> {
		const json = {
			name: 'old.txt',
			size: 1,
			lastModifiedDate: 1,
			dataTxId: 'd'.repeat(43),
			dataContentType: 'text/plain'
		};
		const sealedMeta = await fileEncrypt(
			await deriveFileKey(fileId, asDriveKey(key)),
			Buffer.from(JSON.stringify(json))
		);
		const id = `file-${key.id}`.padEnd(43, '0');
		entityData.set(id, sealedMeta.data);
		const node = {
			id,
			owner: { address: owner },
			tags: [...commonTags(key, 'file', sealedMeta), { name: 'File-Id', value: fileId }]
		} as GQLNodeInterface;
		const builder = ArFSPrivateFileBuilder.fromArweaveNode(node, gatewayApi, asDriveKey(readWith));
		stub(builder, 'getDataForTxID').callsFake(async (txId) => entityData.get(`${txId}`)!);
		return builder.build(node);
	}

	async function readFolder(key: DriveKey_, readWith: DriveKeyVersion = key): Promise<ArFSPrivateFolder> {
		const sealedMeta = await fileEncrypt(asDriveKey(key), Buffer.from(JSON.stringify({ name: 'old folder' })));
		const id = `folder-${key.id}`.padEnd(43, '0');
		entityData.set(id, sealedMeta.data);
		const node = {
			id,
			owner: { address: owner },
			tags: [...commonTags(key, 'folder', sealedMeta), { name: 'Folder-Id', value: folderId }]
		} as GQLNodeInterface;
		const builder = ArFSPrivateFolderBuilder.fromArweaveNode(node, gatewayApi, asDriveKey(readWith));
		stub(builder, 'getDataForTxID').callsFake(async (txId) => entityData.get(`${txId}`)!);
		return builder.build(node);
	}
	type DriveKey_ = DriveKeyVersion;

	const tag = (p: { gqlTags: { name: string; value: string }[] }, name: string) =>
		p.gqlTags.find((t) => t.name === name)?.value;

	async function decryptedFileJson(
		p: ArFSPrivateFileMetaDataPrototype,
		key: DriveKeyVersion
	): Promise<Record<string, unknown>> {
		const data = p.objectData as ArFSPrivateFileMetadataTransactionData;
		const plain = await fileDecrypt(
			data.cipherIV,
			await deriveFileKey(fileId, asDriveKey(key)),
			data.encryptedFileMetadata
		);
		return JSON.parse(plain.toString());
	}

	beforeEach(() => {
		clearDriveKeyRingCache();
		records = true;
		uploads = [];
		gatewayApi = new GatewayAPI({
			gatewayUrl: gatewayUrlForArweave(fakeArweave),
			maxRetriesPerRequest: 1,
			initialErrorDelayMS: 1
		});
		stub(gatewayApi, 'gqlRequest').callsFake(async () => page(records ? [recordNode] : []));
		stub(gatewayApi, 'getTxData').resolves(recordData);
		stub(gatewayApi, 'getTxDataBounded').resolves(recordData);

		dao = new ArFSDAO(wallet, fakeArweave);
		(dao as unknown as { gatewayApi: GatewayAPI }).gatewayApi = gatewayApi;
		stub(dao, 'getOwnerForDriveId').resolves(ADDR(owner));
		stub(dao, 'getDriveOwnerForFileId').resolves(ADDR(owner));
		stub(dao, 'getDriveOwnerForFolderId').resolves(ADDR(owner));
		stub(
			dao as unknown as { uploadMetaData: (p: ArFSPrivateFileMetaDataPrototype) => Promise<unknown> },
			'uploadMetaData'
		).callsFake(async (p: ArFSPrivateFileMetaDataPrototype) => {
			uploads.push(p);
			return { id: 'tx'.padEnd(43, '0') };
		});
	});
	afterEach(() => restore());

	it('a rename with the newest key is tagged and encrypted with it', async () => {
		const file = await readFile(k1);
		await dao.renamePrivateFile({ file, newName: 'new.txt', driveKey: asDriveKey(k1) });

		expect(uploads).to.have.length(1);
		const written = uploads[0] as ArFSPrivateFileMetaDataPrototype;
		expect(tag(written, 'Drive-Key-Id')).to.equal(k1Id);
		const json = await decryptedFileJson(written, k1);
		expect(json.name).to.equal('new.txt');
		// The data was under the same key: nothing to record.
		expect(json).to.not.have.property('dataKey');
	});

	it('a rename with an older key throws and posts nothing', async () => {
		const file = await readFile(k0);
		let error: unknown;
		try {
			await dao.renamePrivateFile({ file, newName: 'new.txt', driveKey: asDriveKey(k0) });
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(DriveKeyOutdatedError);
		expect(uploads).to.have.length(0);
	});

	it('renaming a file whose data is under the original key records that key as dataKey', async () => {
		const file = await readFile(k0, k1);
		await dao.renamePrivateFile({ file, newName: 'new.txt', driveKey: asDriveKey(k1) });

		const written = uploads[0] as ArFSPrivateFileMetaDataPrototype;
		expect(tag(written, 'Drive-Key-Id')).to.equal(k1Id);
		// Opens with the newest key's file key, and names the original's for the data.
		const json = await decryptedFileJson(written, k1);
		const originalFileKey = await deriveFileKey(fileId, asDriveKey(k0));
		expect(json.dataKey).to.equal(b64u(originalFileKey.keyData));
		expect(json.name).to.equal('new.txt');
	});

	it('hiding a file does the same', async () => {
		const file = await readFile(k0, k1);
		await dao.hidePrivateFile({ file, isHidden: true, driveKey: asDriveKey(k1) });

		const written = uploads[0] as ArFSPrivateFileMetaDataPrototype;
		const json = await decryptedFileJson(written, k1);
		expect(json.isHidden).to.equal(true);
		expect(json.dataKey).to.equal(b64u((await deriveFileKey(fileId, asDriveKey(k0))).keyData));
	});

	it('hiding a file with an older key throws and posts nothing', async () => {
		const file = await readFile(k0);
		let error: unknown;
		try {
			await dao.hidePrivateFile({ file, isHidden: true, driveKey: asDriveKey(k0) });
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(DriveKeyOutdatedError);
		expect(uploads).to.have.length(0);
	});

	it('a folder rename is tagged with the newest key, and refused with an older one', async () => {
		const folder = await readFolder(k1);
		await dao.renamePrivateFolder({ folder, newName: 'new folder', driveKey: asDriveKey(k1) });
		const written = uploads[0] as ArFSPrivateFolderMetaDataPrototype;
		expect(tag(written, 'Drive-Key-Id')).to.equal(k1Id);
		const data = written.objectData as ArFSPrivateFolderTransactionData;
		expect(data.driveKey).to.be.instanceOf(RingDriveKey);

		const older = await readFolder(k0);
		let error: unknown;
		try {
			await dao.hidePrivateFolder({ folder: older, isHidden: true, driveKey: asDriveKey(k0) });
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(DriveKeyOutdatedError);
		expect(uploads).to.have.length(1);
	});

	it('a drive with no drive-key records writes exactly as before', async () => {
		records = false;
		const file = await readFile(k0);
		await dao.renamePrivateFile({ file, newName: 'new.txt', driveKey: asDriveKey(k0) });

		const written = uploads[0] as ArFSPrivateFileMetaDataPrototype;
		expect(tag(written, 'Drive-Key-Id')).to.equal(undefined);
		const json = await decryptedFileJson(written, k0);
		expect(json.name).to.equal('new.txt');
		expect(json).to.not.have.property('dataKey');
	});

	it('the web DAO writes the same way: newest key, tagged, with the data key kept', async () => {
		const web = new ArFSDAOAuthenticatedWeb(new ArweaveSigner(wallet.getPrivateKey()), gatewayApi);
		stub(web, 'getOwnerForDriveId').resolves(ADDR(owner));
		const posted: ArFSPrivateFileMetaDataPrototype[] = [];
		stub(
			web as unknown as { uploadMetaData: (p: ArFSPrivateFileMetaDataPrototype) => Promise<unknown> },
			'uploadMetaData'
		).callsFake(async (p: ArFSPrivateFileMetaDataPrototype) => {
			posted.push(p);
			return { id: 'tx'.padEnd(43, '0') };
		});

		const file = await readFile(k0, k1);
		await web.renamePrivateFile({
			fileId: file.fileId,
			newName: 'new.txt',
			originalMetaData: file,
			driveKey: asDriveKey(k1)
		});
		await web.movePrivateFile({
			fileId: file.fileId,
			newParentFolderId: EID(folderId),
			originalMetaData: file,
			driveKey: asDriveKey(k1)
		});
		expect(posted).to.have.length(2);
		for (const written of posted) {
			expect(tag(written, 'Drive-Key-Id')).to.equal(k1Id);
			const json = await decryptedFileJson(written, k1);
			expect(json.dataKey).to.equal(b64u((await deriveFileKey(fileId, asDriveKey(k0))).keyData));
		}

		let error: unknown;
		try {
			await web.renamePrivateFile({
				fileId: file.fileId,
				newName: 'again',
				originalMetaData: await readFile(k0),
				driveKey: asDriveKey(k0)
			});
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(DriveKeyOutdatedError);
		expect(posted).to.have.length(2);
	});

	describe('the file cache after an edit', () => {
		const cacheOf = () =>
			(
				dao as unknown as {
					caches: {
						privateFileCache: {
							put: (key: unknown, value: unknown) => unknown;
							get: (key: unknown) => unknown;
						};
					};
				}
			).caches.privateFileCache;

		it('a rename drops the entry reads put under the metadata key, not only the data key', async () => {
			const file = await readFile(k0, k1);
			const metadataKey = {
				fileId: file.fileId,
				owner: ADDR(owner),
				fileKey: await deriveFileKey(fileId, asDriveKey(k1))
			};
			expect(metadataKey.fileKey.keyData.equals(file.fileKey.keyData)).to.be.false;
			cacheOf().put(metadataKey, Promise.resolve(file));

			await dao.renamePrivateFile({ file, newName: 'new.txt', driveKey: asDriveKey(k1) });

			expect(cacheOf().get(metadataKey)).to.equal(undefined);
		});

		it('hiding and moving do too', async () => {
			const file = await readFile(k0, k1);
			const key = {
				fileId: file.fileId,
				owner: ADDR(owner),
				fileKey: await deriveFileKey(fileId, asDriveKey(k1))
			};

			cacheOf().put(key, Promise.resolve(file));
			await dao.hidePrivateFile({ file, isHidden: true, driveKey: asDriveKey(k1) });
			expect(cacheOf().get(key)).to.equal(undefined);

			cacheOf().put(key, Promise.resolve(file));
			const ring = await dao.driveKeyForWriting(EID(driveId), asDriveKey(k1));
			await dao.movePrivateFile({
				originalMetaData: file,
				transactionData: await ArFSPrivateFileMetadataTransactionData.from(
					file.name,
					file.size,
					file.lastModifiedDate,
					file.dataTxId,
					file.dataContentType,
					file.fileId,
					ring,
					undefined,
					undefined,
					file.fileKey
				),
				newParentFolderId: EID(folderId)
			});
			expect(cacheOf().get(key)).to.equal(undefined);
		});

		it('an entry put under the file key the metadata names goes too, on a rename and a move', async () => {
			// A file key that no key of the drive makes, so only the file itself knows it
			const odd = new EntityKey(Buffer.alloc(32, 9));
			const file = Object.assign(
				Object.create(Object.getPrototypeOf(await readFile(k0, k1))),
				await readFile(k0, k1),
				{
					fileKey: odd
				}
			) as ArFSPrivateFile;
			const key = { fileId: file.fileId, owner: ADDR(owner), fileKey: odd };

			cacheOf().put(key, Promise.resolve(file));
			await dao.renamePrivateFile({ file, newName: 'new.txt', driveKey: asDriveKey(k1) });
			expect(cacheOf().get(key)).to.equal(undefined);

			cacheOf().put(key, Promise.resolve(file));
			const ring = await dao.driveKeyForWriting(EID(driveId), asDriveKey(k1));
			await dao.movePrivateFile({
				originalMetaData: file,
				transactionData: await ArFSPrivateFileMetadataTransactionData.from(
					file.name,
					file.size,
					file.lastModifiedDate,
					file.dataTxId,
					file.dataContentType,
					file.fileId,
					ring,
					undefined,
					undefined,
					odd
				),
				newParentFolderId: EID(folderId)
			});
			expect(cacheOf().get(key)).to.equal(undefined);
		});

		it('an entry a read put under an earlier key of the ring goes too', async () => {
			const odd = new EntityKey(Buffer.alloc(32, 9));
			const read = await readFile(k0, k1);
			const file = Object.assign(Object.create(Object.getPrototypeOf(read)), read, {
				fileKey: odd
			}) as ArFSPrivateFile;
			const key = {
				fileId: file.fileId,
				owner: ADDR(owner),
				fileKey: await deriveFileKey(fileId, asDriveKey(k0))
			};
			cacheOf().put(key, Promise.resolve(file));
			await dao.hidePrivateFile({ file, isHidden: true, driveKey: asDriveKey(k1) });
			expect(cacheOf().get(key)).to.equal(undefined);
		});
	});

	it('driveKeyForReading gives an earlier key its ring and never refuses', async () => {
		const older = await dao.driveKeyForReading(EID(driveId), asDriveKey(k0));
		expect(older).to.be.instanceOf(RingDriveKey);
		// It holds what it can open: the original key only, so a newer entity is left to say so.
		expect((older as RingDriveKey).ring.keys.map((k) => k.id)).to.deep.equal([ORIGINAL_DRIVE_KEY_ID]);

		const newest = await dao.driveKeyForReading(EID(driveId), asDriveKey(k1));
		expect((newest as RingDriveKey).ring.keys.map((k) => k.id)).to.deep.equal([ORIGINAL_DRIVE_KEY_ID, k1Id]);
		expect((newest as RingDriveKey).ring.current.id).to.equal(k1Id);
	});

	it('reading a private drive state opens it with the drive ring', async () => {
		const reads: { protection: { kind: string; ring?: { current: { id: string } } } }[] = [];
		dao.setDriveStateSource({
			read: async (params: never) => {
				reads.push(params);
				return { outcome: 'none-found', detail: '', attempts: [] } as never;
			}
		} as never);
		await (
			dao as unknown as {
				getPrivateDriveEntitiesViaDriveState: (d: unknown, k: unknown, o: unknown) => Promise<unknown>;
			}
		).getPrivateDriveEntitiesViaDriveState(EID(driveId), asDriveKey(k1), ADDR(owner));
		expect(reads).to.have.length(1);
		expect(reads[0].protection.ring?.current.id).to.equal(k1Id);
	});

	it('driveKeyForWriting takes a converted key again, to the same ring', async () => {
		const once = await dao.driveKeyForWriting(EID(driveId), asDriveKey(k1));
		expect(once).to.be.instanceOf(RingDriveKey);
		const again = (await dao.driveKeyForWriting(EID(driveId), once)) as RingDriveKey;
		expect(again.keyData.equals(once.keyData)).to.be.true;
		expect(again.ring.keys.map((k) => k.id)).to.deep.equal((once as RingDriveKey).ring.keys.map((k) => k.id));
	});
});
