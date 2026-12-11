import { expect } from 'chai';
import { createCipheriv, randomBytes } from 'crypto';
import * as sinon from 'sinon';
import { restore, stub } from 'sinon';
import { fakeArweave } from '../../tests/stubs';
import { ADDR, DriveSignatureType, EID, GQLNodeInterface, GQLTransactionsResultInterface } from '../types';
import { ArweaveSigner } from '@dha-team/arbundles';
import { ArFSDAOAuthenticatedWeb } from '../web/arfsdao_authenticated_web';
import { EntityKey, VersionedDriveKey } from '../types/entity_key';
import { EntityDecryptionError, EntityUnreadableError } from '../types/exceptions';
import { gatewayUrlForArweave, readJWKFile } from '../utils/common';
import {
	MetadataNotJsonError,
	deriveDriveKey,
	deriveFileKey,
	driveEncrypt,
	fileEncrypt,
	generateWalletSignatureV2
} from '../utils/crypto';
import { argon2idRunCount, clearStretchedPasswordCache, stretchDrivePassword } from '../utils/drive_key_argon2id';
import { JWKWallet } from '../jwk_wallet';
import { ArFSDAO } from './arfsdao';
import { GatewayAPI } from '../utils/gateway_api';
import { ArFSPrivateDriveBuilder } from './arfs_builders/arfs_drive_builders';
import { ArFSPrivateFileBuilder } from './arfs_builders/arfs_file_builders';
import { ArFSPrivateFolderBuilder } from './arfs_builders/arfs_folder_builders';
import { DriveKeyNotHeldError, RingDriveKey, clearDriveKeyRingCache } from './drive_key_ring_resolver';
import {
	DriveKeyVersion,
	ORIGINAL_DRIVE_KEY_ID,
	driveKeyVersionFromStretched,
	sealDriveKeyRecord
} from './drive_key_versions';

/**
 * The Cipher tag comes from the gateway and nothing authenticates it (ArweaveFS.md, "Ciphers").
 *
 * - Drive entities were only ever written with AES256-GCM, so a CTR tag on one is refused.
 * - File and folder metadata may be legacy AES256-CTR with a 12-byte IV (ArDrive web 2.15 to 2.19,
 *   2023), always under the drive's original key. A key opens it only if it decrypts to a JSON object.
 *   Every key on the ring is tried.
 * - CTR metadata that no key opens is unreadable, never "under a key you don't hold", whatever its
 *   Drive-Key-Id hint says.
 */
describe('metadata cipher rules', () => {
	const driveId = '6939b9e0-cc98-42cb-bae0-5888eca78885';
	const owner = 'drive-owner-address-000000000000000000000000';
	const k1Id = '3f0e6c1a-8d2b-4f57-9a61-0c5d7e2b4a10';
	const strayId = 'c0ffee00-1234-4abc-8def-0123456789ab';
	const k0 = new DriveKeyVersion(ORIGINAL_DRIVE_KEY_ID, new Uint8Array(32).fill(1));
	const k1 = new DriveKeyVersion(k1Id, new Uint8Array(32).fill(2));
	const asDriveKey = (k: DriveKeyVersion) => new VersionedDriveKey(Buffer.from(k.bytes), DriveSignatureType.v2);

	const RECORD_ID = 'record'.padEnd(43, '0');
	const sealed = sealDriveKeyRecord({ driveId, key: k1, earlier: [k0] });
	const recordNodes: GQLTransactionsResultInterface = {
		pageInfo: { hasNextPage: false },
		edges: [
			{
				cursor: RECORD_ID,
				node: {
					id: RECORD_ID,
					owner: { address: owner },
					tags: [
						{ name: 'Entity-Type', value: 'drive-key' },
						{ name: 'Cipher', value: 'AES256-GCM' },
						{ name: 'Drive-Id', value: driveId },
						{ name: 'Drive-Key-Id', value: k1Id },
						{ name: 'Cipher-IV', value: Buffer.from(sealed.iv).toString('base64') }
					]
				} as GQLNodeInterface
			}
		]
	};

	let gatewayApi: GatewayAPI;
	const entityData = new Map<string, Buffer>();

	beforeEach(() => {
		clearDriveKeyRingCache();
		gatewayApi = new GatewayAPI({
			gatewayUrl: gatewayUrlForArweave(fakeArweave),
			maxRetriesPerRequest: 1,
			initialErrorDelayMS: 1
		});
		stub(gatewayApi, 'gqlRequest').resolves(recordNodes);
		stub(gatewayApi, 'getTxData').resolves(Buffer.from(sealed.data));
		stub(gatewayApi, 'getTxDataBounded').resolves(Buffer.from(sealed.data));
	});
	afterEach(() => restore());

	/** AES256-CTR as ArDrive web's 2023 builds wrote it: a 12-byte IV, counter block IV || 00000000, no tag. */
	function ctrEncrypt(key: Buffer, plain: Buffer): { cipher: string; cipherIV: string; data: Buffer } {
		const iv = randomBytes(12);
		const c = createCipheriv('aes-256-ctr', key, Buffer.concat([iv, Buffer.alloc(4)]));
		return {
			cipher: 'AES256-CTR',
			cipherIV: iv.toString('base64'),
			data: Buffer.concat([c.update(plain), c.final()])
		};
	}

	function node(
		id: string,
		entityType: 'drive' | 'folder' | 'file',
		idTag: { name: string; value: string },
		enc: { cipher: string; cipherIV: string; data: Buffer },
		extraTags: { name: string; value: string }[] = []
	): GQLNodeInterface {
		const txId = id.padEnd(43, '0');
		entityData.set(txId, enc.data);
		return {
			id: txId,
			owner: { address: owner },
			tags: [
				{ name: 'App-Name', value: 'ArDrive-App' },
				{ name: 'ArFS', value: '0.12' },
				{ name: 'Content-Type', value: 'application/octet-stream' },
				{ name: 'Drive-Id', value: driveId },
				{ name: 'Entity-Type', value: entityType },
				idTag,
				{ name: 'Parent-Folder-Id', value: '11111111-1111-4111-8111-111111111111' },
				{ name: 'Unix-Time', value: '1696976840' },
				{ name: 'Cipher', value: enc.cipher },
				{ name: 'Cipher-IV', value: enc.cipherIV },
				...extraTags
			]
		} as GQLNodeInterface;
	}

	const fileId = 'f11e0000-0000-4000-8000-000000000000';
	const folderId = 'f01d0000-0000-4000-8000-000000000000';
	const fileJson = Buffer.from(
		JSON.stringify({
			name: 'legacy.txt',
			size: 1,
			lastModifiedDate: 1,
			dataTxId: 'd'.repeat(43),
			dataContentType: 'text/plain'
		})
	);
	const folderJson = Buffer.from(JSON.stringify({ name: 'legacy folder' }));

	async function legacyCtrFile(extraTags: { name: string; value: string }[] = []) {
		const fileKey = await deriveFileKey(fileId, asDriveKey(k0));
		return node(
			'ctr-file',
			'file',
			{ name: 'File-Id', value: fileId },
			ctrEncrypt(fileKey.keyData, fileJson),
			extraTags
		);
	}

	async function readFile(n: GQLNodeInterface, key: DriveKeyVersion) {
		const builder = ArFSPrivateFileBuilder.fromArweaveNode(n, gatewayApi, asDriveKey(key));
		stub(builder, 'getDataForTxID').callsFake(async (txId) => entityData.get(`${txId}`)!);
		return builder.build(n);
	}

	async function readFolder(n: GQLNodeInterface, key: DriveKeyVersion) {
		const builder = ArFSPrivateFolderBuilder.fromArweaveNode(n, gatewayApi, asDriveKey(key));
		stub(builder, 'getDataForTxID').callsFake(async (txId) => entityData.get(`${txId}`)!);
		return builder.build(n);
	}

	async function error(f: () => Promise<unknown>): Promise<unknown> {
		try {
			await f();
		} catch (e) {
			return e;
		}
		throw new Error('expected a throw');
	}

	describe('legacy AES256-CTR metadata keeps opening', () => {
		it('a CTR file under the original key opens with the original key', async () => {
			expect((await readFile(await legacyCtrFile(), k0)).name).to.equal('legacy.txt');
		});

		it("a CTR file opens with the drive's newest key: every key on the ring is tried", async () => {
			expect((await readFile(await legacyCtrFile(), k1)).name).to.equal('legacy.txt');
		});

		it('a Drive-Key-Id a gateway added does not stop the other keys being tried', async () => {
			const onRing = await legacyCtrFile([{ name: 'Drive-Key-Id', value: k1Id }]);
			expect((await readFile(onRing, k1)).name).to.equal('legacy.txt');
			const offRing = await legacyCtrFile([{ name: 'Drive-Key-Id', value: strayId }]);
			expect((await readFile(offRing, k1)).name).to.equal('legacy.txt');
		});

		it("a CTR folder opens with the drive's newest key", async () => {
			const n = node(
				'ctr-folder',
				'folder',
				{ name: 'Folder-Id', value: folderId },
				ctrEncrypt(Buffer.from(k0.bytes), folderJson)
			);
			expect((await readFolder(n, k1)).name).to.equal('legacy folder');
		});
	});

	describe('GCM metadata relabelled as AES256-CTR', () => {
		async function relabelledFile(hint?: string) {
			const fileKey = await deriveFileKey(fileId, asDriveKey(k1));
			const gcm = await fileEncrypt(fileKey, fileJson);
			return node(
				'relabelled-file',
				'file',
				{ name: 'File-Id', value: fileId },
				{ ...gcm, cipher: 'AES256-CTR' },
				hint ? [{ name: 'Drive-Key-Id', value: hint }] : []
			);
		}

		it('a file is unreadable, not opened as garbage', async () => {
			const e = await error(async () => readFile(await relabelledFile(), k1));
			expect(e).to.be.instanceOf(EntityUnreadableError);
			// A decryption failure, so a listing skips and reports it
			expect(e).to.be.instanceOf(EntityDecryptionError);
		});

		it('a file naming a key the ring lacks is unreadable, never "not held"', async () => {
			const e = await error(async () => readFile(await relabelledFile(strayId), k1));
			expect(e).to.be.instanceOf(EntityUnreadableError);
			expect(e).to.not.be.instanceOf(DriveKeyNotHeldError);
		});

		it('a folder is unreadable', async () => {
			const gcm = await fileEncrypt(asDriveKey(k1), folderJson);
			const n = node(
				'relabelled-folder',
				'folder',
				{ name: 'Folder-Id', value: folderId },
				{
					...gcm,
					cipher: 'AES256-CTR'
				}
			);
			expect(await error(() => readFolder(n, k1))).to.be.instanceOf(EntityUnreadableError);
		});

		// GCM proves the key: metadata that decrypts but isn't a JSON object is bad contents, a SyntaxError a listing
		// skips, never a key the reader lacks, whatever its Drive-Key-Id says
		for (const hint of [undefined, strayId]) {
			it(`a GCM file under a held key that isn't JSON is a SyntaxError${hint ? ', even naming a key the ring lacks' : ''}`, async () => {
				const fileKey = await deriveFileKey(fileId, asDriveKey(k1));
				const gcm = await fileEncrypt(fileKey, Buffer.from('not json at all'));
				const n = node(
					'gcm-not-json',
					'file',
					{ name: 'File-Id', value: fileId },
					gcm,
					hint ? [{ name: 'Drive-Key-Id', value: hint }] : []
				);
				const e = await error(() => readFile(n, k1));
				expect(e).to.be.instanceOf(SyntaxError);
				expect(e).to.be.instanceOf(MetadataNotJsonError);
				expect((e as MetadataNotJsonError).authenticated).to.be.true;
				expect(e).to.not.be.instanceOf(DriveKeyNotHeldError);
			});
		}

		it('a GCM file still says when it is under a key the ring lacks', async () => {
			const fileKey = await deriveFileKey(
				fileId,
				asDriveKey(new DriveKeyVersion(strayId, new Uint8Array(32).fill(9)))
			);
			const gcm = await fileEncrypt(fileKey, fileJson);
			const n = node('gcm-stray', 'file', { name: 'File-Id', value: fileId }, gcm, [
				{ name: 'Drive-Key-Id', value: strayId }
			]);
			expect(await error(() => readFile(n, k1))).to.be.instanceOf(DriveKeyNotHeldError);
		});
	});

	it('a file key given for unreadable CTR metadata gives EntityUnreadableError', async () => {
		const fileKey = await deriveFileKey(fileId, asDriveKey(k1));
		const gcm = await fileEncrypt(fileKey, fileJson);
		const n = node('given-key', 'file', { name: 'File-Id', value: fileId }, { ...gcm, cipher: 'AES256-CTR' });
		const builder = new ArFSPrivateFileBuilder(EID(fileId), gatewayApi, asDriveKey(k1), undefined, fileKey);
		stub(builder, 'getDataForTxID').callsFake(async (txId) => entityData.get(`${txId}`)!);
		expect(await error(() => builder.build(n))).to.be.instanceOf(EntityUnreadableError);
	});

	it('CTR metadata with no owner to read records for is unreadable when the key given does not open it', async () => {
		const fileKey = await deriveFileKey(fileId, asDriveKey(k1));
		const gcm = await fileEncrypt(fileKey, fileJson);
		const n = node('no-owner', 'file', { name: 'File-Id', value: fileId }, { ...gcm, cipher: 'AES256-CTR' });
		delete (n as { owner?: unknown }).owner;
		expect(await error(() => readFile(n, k1))).to.be.instanceOf(EntityUnreadableError);
	});

	it('CTR metadata naming a key, with no owner to read records for, is unreadable when the key given fails', async () => {
		const fileKey = await deriveFileKey(fileId, asDriveKey(k1));
		const gcm = await fileEncrypt(fileKey, fileJson);
		const n = node('no-owner-hint', 'file', { name: 'File-Id', value: fileId }, { ...gcm, cipher: 'AES256-CTR' }, [
			{ name: 'Drive-Key-Id', value: k1Id }
		]);
		delete (n as { owner?: unknown }).owner;
		const e = await error(() => readFile(n, k1));
		expect(e).to.be.instanceOf(EntityUnreadableError);
		expect(e).to.not.be.instanceOf(DriveKeyNotHeldError);
	});

	it('the web build lists the files it can open and skips one relabelled AES256-CTR', async () => {
		const good = await legacyCtrFile();
		const otherId = '0bad0000-0000-4000-8000-000000000001';
		const gcm = await fileEncrypt(await deriveFileKey(otherId, asDriveKey(k1)), fileJson);
		const bad = node('bad-file', 'file', { name: 'File-Id', value: otherId }, { ...gcm, cipher: 'AES256-CTR' });
		(gatewayApi.gqlRequest as sinon.SinonStub).callsFake(async ({ query }: { query: string }) =>
			query.includes('"drive-key"')
				? recordNodes
				: { pageInfo: { hasNextPage: false }, edges: [good, bad].map((x) => ({ cursor: x.id, node: x })) }
		);
		(gatewayApi.getTxData as sinon.SinonStub).callsFake(
			async (txId: unknown) => entityData.get(`${txId}`) ?? Buffer.from(sealed.data)
		);
		const web = new ArFSDAOAuthenticatedWeb(
			new ArweaveSigner((readJWKFile('./test_wallet.json') as JWKWallet).getPrivateKey()),
			gatewayApi
		);
		const files = await web.getPrivateFilesWithParentFolderIds(
			[EID('11111111-1111-4111-8111-111111111111')],
			asDriveKey(k1),
			ADDR('O'.repeat(43)),
			EID(driveId)
		);
		expect(files.map((f) => f.name)).to.deep.equal(['legacy.txt']);
	});

	it('the web build lists the folders it can open and skips one relabelled AES256-CTR', async () => {
		const good = node(
			'good-folder',
			'folder',
			{ name: 'Folder-Id', value: folderId },
			await fileEncrypt(asDriveKey(k0), folderJson)
		);
		const gcm = await fileEncrypt(asDriveKey(k0), Buffer.from(JSON.stringify({ name: 'relabelled' })));
		const bad = node(
			'bad-folder',
			'folder',
			{ name: 'Folder-Id', value: '0bad0000-0000-4000-8000-000000000000' },
			{
				...gcm,
				cipher: 'AES256-CTR'
			}
		);
		(gatewayApi.gqlRequest as sinon.SinonStub).callsFake(async ({ query }: { query: string }) =>
			query.includes('"drive-key"')
				? recordNodes
				: { pageInfo: { hasNextPage: false }, edges: [good, bad].map((n) => ({ cursor: n.id, node: n })) }
		);
		(gatewayApi.getTxData as sinon.SinonStub).callsFake(
			async (txId: unknown) => entityData.get(`${txId}`) ?? Buffer.from(sealed.data)
		);
		const web = new ArFSDAOAuthenticatedWeb(
			new ArweaveSigner((readJWKFile('./test_wallet.json') as JWKWallet).getPrivateKey()),
			gatewayApi
		);
		const folders = await web.getAllFoldersOfPrivateDrive({
			driveId: EID(driveId),
			driveKey: asDriveKey(k1),
			owner: ADDR('O'.repeat(43))
		});
		expect(folders.map((f) => f.name)).to.deep.equal(['legacy folder']);
	});

	describe('drive entities are AES256-GCM only', () => {
		async function readDrive(cipher: string) {
			const enc = await driveEncrypt(
				asDriveKey(k0),
				Buffer.from(JSON.stringify({ name: 'd', rootFolderId: folderId }))
			);
			const n = node('drive', 'drive', { name: 'Drive-Privacy', value: 'private' }, { ...enc, cipher }, [
				{ name: 'Drive-Auth-Mode', value: 'password' }
			]);
			const builder = ArFSPrivateDriveBuilder.fromArweaveNode(n, gatewayApi, asDriveKey(k0));
			stub(builder, 'getDataForTxID').callsFake(async (txId) => entityData.get(`${txId}`)!);
			return builder.build(n);
		}

		it('an honest GCM drive entity opens', async () => {
			expect((await readDrive('AES256-GCM')).name).to.equal('d');
		});

		it('a drive entity tagged CTR is refused', async () => {
			expect(await error(() => readDrive('AES256-CTR'))).to.be.instanceOf(EntityDecryptionError);
		});
	});
});

/**
 * The password check decrypts the drive entity under each key a password makes. It used to accept a CTR
 * tag, and CTR never fails, so a gateway that relabelled the drive entity made any password "right".
 */
describe('the drive password check and a relabelled drive entity', function () {
	this.timeout(120_000);

	const wallet = readJWKFile('./test_wallet.json') as JWKWallet;
	const driveId = '0d7e4c2a-5b6f-4a1e-9c3d-2f8e7a6b5c4d';

	async function daoServing(cipher: string): Promise<ArFSDAO> {
		const key = await deriveDriveKey({
			dataEncryptionKey: 'the right password',
			driveId,
			walletPrivateKey: JSON.stringify(wallet.getPrivateKey()),
			driveSignatureType: DriveSignatureType.v2
		});
		const enc = await driveEncrypt(key, Buffer.from(JSON.stringify({ name: 'd', rootFolderId: driveId })));
		const id = 'drive'.padEnd(43, '0');
		const drive = {
			id,
			owner: { address: `${await wallet.getAddress()}` },
			tags: [
				{ name: 'Drive-Id', value: driveId },
				{ name: 'Entity-Type', value: 'drive' },
				{ name: 'Drive-Privacy', value: 'private' },
				{ name: 'Signature-Type', value: '2' },
				{ name: 'Cipher', value: cipher },
				{ name: 'Cipher-IV', value: enc.cipherIV }
			]
		} as GQLNodeInterface;
		const gatewayApi = new GatewayAPI({ gatewayUrl: new URL('http://localhost:1'), maxRetriesPerRequest: 1 });
		stub(gatewayApi, 'gqlRequest').callsFake(async ({ query }) => ({
			pageInfo: { hasNextPage: false },
			edges: query.includes('"drive-key"') ? [] : [{ cursor: id, node: drive }]
		}));
		stub(gatewayApi, 'getTxData').resolves(enc.data);
		const dao = new ArFSDAO(wallet, fakeArweave);
		(dao as unknown as { gatewayApi: GatewayAPI }).gatewayApi = gatewayApi;
		return dao;
	}

	beforeEach(() => {
		clearStretchedPasswordCache();
		clearDriveKeyRingCache();
	});
	afterEach(() => restore());

	it('the right password opens an honest drive', async () => {
		const dao = await daoServing('AES256-GCM');
		expect(await dao.getPrivateDriveKey(EID(driveId), 'the right password')).to.be.instanceOf(EntityKey);
	});

	// Neither password is let in, and neither is called wrong: a drive entity tagged CTR can't open under any
	// key, so the check refuses it before any password is tried, without running Argon2id.
	for (const password of ['a wrong password', 'the right password']) {
		it(`${password === 'a wrong password' ? 'a wrong' : 'the right'} password meets a cipher error, not a verdict, when the drive entity is relabelled AES256-CTR`, async () => {
			const dao = await daoServing('AES256-CTR');
			const runs = argon2idRunCount();
			let e: unknown;
			try {
				await dao.getPrivateDriveKey(EID(driveId), password);
			} catch (err) {
				e = err;
			}
			expect(e).to.be.instanceOf(EntityDecryptionError);
			expect((e as EntityDecryptionError).cipher).to.equal('AES256-CTR');
			expect((e as Error).message).to.not.include('Incorrect password');
			expect(argon2idRunCount()).to.equal(runs);
		});
	}

	it('the web build refuses a relabelled drive entity the same way', async () => {
		const dao = await daoServing('AES256-CTR');
		const gatewayApi = (dao as unknown as { gatewayApi: GatewayAPI }).gatewayApi;
		const web = new ArFSDAOAuthenticatedWeb(new ArweaveSigner(wallet.getPrivateKey()), gatewayApi);
		let e: unknown;
		try {
			await web.getPrivateDriveKey(EID(driveId), 'the right password', ADDR(`${await wallet.getAddress()}`));
		} catch (err) {
			e = err;
		}
		expect(e).to.be.instanceOf(EntityDecryptionError);
	});
});

/**
 * A drive whose password was changed opens through its drive-key records, not its drive entity. A gateway
 * that relabels the newest drive entity must not stop the new password opening it.
 */
describe('a changed drive whose newest drive entity is relabelled AES256-CTR', function () {
	this.timeout(120_000);

	const wallet = readJWKFile('./test_wallet.json') as JWKWallet;
	const driveId = '5a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
	const keyId = '7c2e9a14-3b5d-4f60-8a71-b2c3d4e5f607';

	it('the new password still opens it, with every key', async () => {
		clearStretchedPasswordCache();
		clearDriveKeyRingCache();
		const owner = `${await wallet.getAddress()}`;
		const original = await deriveDriveKey({
			dataEncryptionKey: 'the old password',
			driveId,
			walletPrivateKey: JSON.stringify(wallet.getPrivateKey()),
			driveSignatureType: DriveSignatureType.v2,
			driveKeyDerivation: 'argon2id-v1'
		});
		const k0 = new DriveKeyVersion(ORIGINAL_DRIVE_KEY_ID, original.keyData);
		const signature = await generateWalletSignatureV2(
			wallet.getPrivateKey(),
			Buffer.concat([Buffer.from('drive'), Buffer.from(driveId.replace(/-/g, ''), 'hex')])
		);
		const stretched = await stretchDrivePassword('the new password', owner);
		const k1 = driveKeyVersionFromStretched({ stretched, walletSignature: signature, driveId, keyId });

		const data = new Map<string, Buffer>();
		const driveNode = async (id: string, key: DriveKeyVersion, cipher: string) => {
			const enc = await driveEncrypt(
				new EntityKey(Buffer.from(key.bytes)),
				Buffer.from(JSON.stringify({ name: 'd', rootFolderId: driveId }))
			);
			data.set(id, enc.data);
			return {
				id,
				owner: { address: owner },
				tags: [
					{ name: 'Drive-Id', value: driveId },
					{ name: 'Entity-Type', value: 'drive' },
					{ name: 'Drive-Privacy', value: 'private' },
					{ name: 'Signature-Type', value: '2' },
					{ name: 'Cipher', value: cipher },
					{ name: 'Cipher-IV', value: enc.cipherIV },
					...(key.tagValue ? [{ name: 'Drive-Key-Id', value: key.tagValue }] : [])
				]
			} as GQLNodeInterface;
		};
		const first = await driveNode('first'.padEnd(43, '0'), k0, 'AES256-GCM');
		const latest = await driveNode('latest'.padEnd(43, '0'), k1, 'AES256-CTR');
		const sealed = sealDriveKeyRecord({ driveId, key: k1, earlier: [k0] });
		const recordId = 'rec'.padEnd(43, '0');
		data.set(recordId, Buffer.from(sealed.data));
		const record = {
			id: recordId,
			owner: { address: owner },
			tags: [
				{ name: 'Entity-Type', value: 'drive-key' },
				{ name: 'Cipher', value: 'AES256-GCM' },
				{ name: 'Drive-Id', value: driveId },
				{ name: 'Drive-Key-Id', value: keyId },
				{ name: 'Cipher-IV', value: Buffer.from(sealed.iv).toString('base64') }
			]
		} as GQLNodeInterface;
		const page = (nodes: GQLNodeInterface[]) => ({
			pageInfo: { hasNextPage: false },
			edges: nodes.map((n) => ({ cursor: n.id, node: n }))
		});

		const gatewayApi = new GatewayAPI({ gatewayUrl: new URL('http://localhost:1'), maxRetriesPerRequest: 1 });
		stub(gatewayApi, 'gqlRequest').callsFake(async ({ query }) =>
			query.includes('"drive-key"') ? page([record]) : page([query.includes('HEIGHT_ASC') ? first : latest])
		);
		const body = async (id: unknown) => data.get(`${id}`)!;
		stub(gatewayApi, 'getTxData').callsFake(body);
		stub(gatewayApi, 'getTxDataBounded').callsFake(body);
		const dao = new ArFSDAO(wallet, fakeArweave);
		(dao as unknown as { gatewayApi: GatewayAPI }).gatewayApi = gatewayApi;
		try {
			const key = (await dao.getPrivateDriveKey(EID(driveId), 'the new password')) as RingDriveKey;
			expect(key).to.be.instanceOf(RingDriveKey);
			expect(key.ring.current.id).to.equal(keyId);
		} finally {
			restore();
		}
	});
});

/** Drive State's snapshot path skips the same broken files as a full replay, so it never falls back for one. */
describe('snapshot listing of a file whose metadata is not JSON', () => {
	afterEach(() => restore());

	it('is skipped, as a full replay skips it, and the other files are listed', async () => {
		const wallet = readJWKFile('./test_wallet.json') as JWKWallet;
		const dao = new ArFSDAO(wallet, fakeArweave);
		const good = { fileId: EID('22222222-2222-4222-8222-222222222222') };
		const build = stub(ArFSPrivateFileBuilder.prototype, 'build');
		build.onFirstCall().rejects(new MetadataNotJsonError(true));
		build.onSecondCall().resolves(good as never);
		const node = (id: string) =>
			({ id: id.padEnd(43, '0'), tags: [{ name: 'File-Id', value: `${good.fileId}` }] }) as GQLNodeInterface;

		const files = await (
			dao as unknown as {
				buildPrivateFilesFromNodes(n: GQLNodeInterface[], k: EntityKey, o: unknown): Promise<unknown[]>;
			}
		).buildPrivateFilesFromNodes([node('bad'), node('good')], new EntityKey(randomBytes(32)), ADDR('o'.repeat(43)));

		expect(files).to.have.length(1);
	});
});
