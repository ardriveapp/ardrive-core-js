import { expect } from 'chai';
import { createCipheriv, randomBytes } from 'crypto';
import { restore, stub } from 'sinon';
import { fakeArweave } from '../../tests/stubs';
import { privateEntitiesFromContents } from '../drive_state/drive_state_entities';
import { DriveStateBuildRefused, DriveStateChain } from '../drive_state/drive_state_builder';
import { readDriveState } from '../drive_state/drive_state_reader';
import { JWKWallet } from '../jwk_wallet';
import { ADDR, DriveSignatureType, EID, GQLNodeInterface } from '../types';
import { VersionedDriveKey } from '../types/entity_key';
import { gatewayUrlForArweave, readJWKFile } from '../utils/common';
import { deriveFileKey, driveEncrypt, fileEncrypt } from '../utils/crypto';
import { GatewayAPI } from '../utils/gateway_api';
import { ArFSDAO } from './arfsdao';
import {
	DriveKeyOutdatedError,
	RingDriveKey,
	clearDriveKeyRingCache,
	driveStateProtectionFor
} from './drive_key_ring_resolver';
import { DriveKeyVersion, ORIGINAL_DRIVE_KEY_ID, b64u, sealDriveKeyRecord } from './drive_key_versions';

/**
 * Building a private Drive State for a drive whose password was changed: each entity opens with the key it
 * names, the artifact is sealed under the newest key and tagged with it, and an earlier key may not publish.
 */
describe('building a private drive state with key versions', () => {
	const wallet = readJWKFile('./test_wallet.json') as JWKWallet;
	const owner = 'fOVzBRTBnyt4VrUUYadBH8yras_-jhgpmNgg-5b3vEw';
	const driveId = '6939b9e0-cc98-42cb-bae0-5888eca78885';
	const rootId = '22222222-2222-4222-8222-222222222222';
	const fileId = '33333333-3333-4333-8333-333333333333';
	const k1Id = '3f0e6c1a-8d2b-4f57-9a61-0c5d7e2b4a10';
	const k0 = new DriveKeyVersion(ORIGINAL_DRIVE_KEY_ID, new Uint8Array(32).fill(1));
	const k1 = new DriveKeyVersion(k1Id, new Uint8Array(32).fill(2));
	const asDriveKey = (k: DriveKeyVersion) => new VersionedDriveKey(Buffer.from(k.bytes), DriveSignatureType.v2);
	const sealed = sealDriveKeyRecord({ driveId, key: k1, earlier: [k0] });

	let dao: ArFSDAO;
	let hasRecords: boolean;
	let reads: { protection: { ring?: { current: { id: string } } } }[];
	const bodies = new Map<string, Buffer>();
	let nodes: { drive: GQLNodeInterface; others: GQLNodeInterface[] };

	let n = 0;
	async function node(
		type: 'drive' | 'folder' | 'file',
		key: DriveKeyVersion,
		json: Record<string, unknown>,
		tags: Record<string, string>,
		{ tag = true }: { tag?: boolean } = {}
	): Promise<GQLNodeInterface> {
		const data = Buffer.from(JSON.stringify(json));
		const enc =
			type === 'file'
				? await fileEncrypt(await deriveFileKey(fileId, asDriveKey(key)), data)
				: await driveEncrypt(asDriveKey(key), data);
		const id = `node${n++}`.padEnd(43, '0');
		bodies.set(id, enc.data);
		return {
			id,
			owner: { address: owner },
			block: { height: 100, timestamp: 1 },
			tags: Object.entries({
				ArFS: '0.15',
				'Entity-Type': type,
				'Drive-Id': driveId,
				'Unix-Time': '1700000000',
				Cipher: 'AES256-GCM',
				'Cipher-IV': enc.cipherIV,
				...tags
			})
				.map(([name, value]) => ({ name, value }))
				.concat(tag && key.tagValue ? [{ name: 'Drive-Key-Id', value: key.tagValue }] : [])
		} as unknown as GQLNodeInterface;
	}

	beforeEach(async () => {
		clearDriveKeyRingCache();
		hasRecords = true;
		n = 0;
		const gatewayApi = new GatewayAPI({
			gatewayUrl: gatewayUrlForArweave(fakeArweave),
			maxRetriesPerRequest: 1,
			initialErrorDelayMS: 1
		});
		stub(gatewayApi, 'gqlRequest').callsFake(async () => ({
			pageInfo: { hasNextPage: false },
			edges: hasRecords
				? [
						{
							cursor: 'c',
							node: {
								id: 'record'.padEnd(43, '0'),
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
				: []
		}));
		stub(gatewayApi, 'getTxData').resolves(Buffer.from(sealed.data));
		stub(gatewayApi, 'getTxDataBounded').resolves(Buffer.from(sealed.data));
		dao = new ArFSDAO(wallet, fakeArweave);
		(dao as unknown as { gatewayApi: GatewayAPI }).gatewayApi = gatewayApi;
		stub(dao, 'getOwnerForDriveId').resolves(ADDR(owner));
		reads = [];
		dao.setDriveStateSource({
			read: async (params: { protection: { ring?: { current: { id: string } } } }) => {
				reads.push(params);
				return { outcome: 'none-found', detail: '', attempts: [] };
			}
		} as never);

		nodes = {
			// The drive and the file were written after the change, the root folder before it
			drive: await node(
				'drive',
				k1,
				{ name: 'drive', rootFolderId: rootId },
				{ 'Drive-Privacy': 'private', 'Signature-Type': '2' }
			),
			others: [
				await node('folder', k0, { name: 'root' }, { 'Folder-Id': rootId }),
				await node(
					'file',
					k1,
					{
						name: 'a.txt',
						size: 1,
						lastModifiedDate: 1700000000000,
						dataTxId: 'D'.repeat(43),
						dataContentType: 'text/plain',
						dataKey: b64u((await deriveFileKey(fileId, asDriveKey(k0))).keyData)
					},
					{ 'File-Id': fileId, 'Parent-Folder-Id': rootId }
				)
			]
		};
		stub(dao as unknown as { driveStateChain: () => unknown }, 'driveStateChain').callsFake(
			(...args: unknown[]) => {
				const read = args[3] as (node: GQLNodeInterface, data: Buffer) => Promise<Record<string, unknown>>;
				const all = [nodes.drive, ...nodes.others];
				const chain: DriveStateChain = {
					currentHeight: async () => 1000,
					driveNodes: async () => [nodes.drive],
					folderAndFileNodes: async () => nodes.others,
					metadata: async (nd) => read(nd, bodies.get(nd.id)!),
					minedTxIds: async (ids) => new Set(ids.filter(() => all.length > 0))
				};
				return chain;
			}
		);
	});
	afterEach(() => restore());

	const build = (key: DriveKeyVersion) =>
		dao.buildPrivateDriveState({
			driveId: EID(driveId),
			driveKey: asDriveKey(key),
			owner: ADDR(owner),
			producer: 'test/1'
		});

	it('seals under the newest key, tags it, and every reader opens it with its rows', async () => {
		const built = await build(k1);
		expect(built.tags.find((t) => t.name === 'Drive-Key-Id')?.value).to.equal(k1Id);

		const ring = (await dao.driveKeyForWriting(EID(driveId), asDriveKey(k1))) as RingDriveKey;
		const contents = await readDriveState(
			{
				txId: 'T'.repeat(43),
				ownerAddress: owner,
				tags: Object.fromEntries(built.tags.map((t) => [t.name, t.value]))
			},
			built.sealed.body,
			{ expectedOwnerAddress: owner, protection: driveStateProtectionFor(ring) }
		);
		const row = contents.files[0];
		expect(JSON.parse(row.customGQLTags!)).to.deep.include({ name: 'Drive-Key-Id', value: k1Id });
		expect(JSON.parse(row.customJsonMetadata!).dataKey).to.equal(
			b64u((await deriveFileKey(fileId, asDriveKey(k0))).keyData)
		);
		expect(contents.folders.every((f) => !f.customGQLTags?.includes('Drive-Key-Id'))).to.be.true;

		const { files } = await privateEntitiesFromContents(contents, ring);
		expect(files[0].fileKey.keyData.equals((await deriveFileKey(fileId, asDriveKey(k0))).keyData)).to.be.true;
		expect(files[0].customMetaDataJson).to.equal(undefined);
	});

	it('the drive state already published is read with the ring', async () => {
		await build(k1);
		expect(reads.length).to.be.greaterThan(0);
		expect(reads.every((r) => r.protection.ring?.current.id === k1Id)).to.be.true;
	});

	it('an earlier key may not publish', async () => {
		let error: unknown;
		try {
			await build(k0);
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(DriveKeyOutdatedError);
	});

	it('refuses a row whose tag names another key than the one that opens it', async () => {
		nodes.others[1] = await node(
			'file',
			k1,
			{ name: 'a.txt', size: 1, lastModifiedDate: 1, dataTxId: 'D'.repeat(43) },
			{ 'File-Id': fileId, 'Parent-Folder-Id': rootId },
			{ tag: false }
		);
		let error: unknown;
		try {
			await build(k1);
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(DriveStateBuildRefused);
		expect((error as DriveStateBuildRefused).reason).to.equal('skipped-entities');
	});

	// ArDrive web 2.15 to 2.19 wrote some folder metadata with AES256-CTR (a 12-byte IV, no tag), always
	// under the original key. Folders are decrypted as folder metadata, not held to the drive entity's
	// GCM-only rule. (With no Drive-Key-Id the original key is tried first, so this guards the folder's
	// cipher rule, not the trial order: the cipher_rules tests cover that.)
	it('a legacy AES256-CTR folder is decrypted as folder metadata, not under the drive-only GCM rule', async () => {
		const iv = randomBytes(12);
		const c = createCipheriv('aes-256-ctr', Buffer.from(k0.bytes), Buffer.concat([iv, Buffer.alloc(4)]));
		const folder = nodes.others[0];
		bodies.set(folder.id, Buffer.concat([c.update(Buffer.from(JSON.stringify({ name: 'root' }))), c.final()]));
		folder.tags = folder.tags.map((t) =>
			t.name === 'Cipher'
				? { name: 'Cipher', value: 'AES256-CTR' }
				: t.name === 'Cipher-IV'
					? { name: 'Cipher-IV', value: iv.toString('base64') }
					: t
		);
		const built = await build(k1);
		expect(built.tags.find((t) => t.name === 'Drive-Key-Id')?.value).to.equal(k1Id);
	});

	// A Drive-Key-Id a gateway added to legacy CTR metadata names a key that doesn't open it. Publishing
	// would record the wrong key for the row, so the build is refused rather than written.
	it('a legacy AES256-CTR folder with a gateway-added Drive-Key-Id is not published', async () => {
		const iv = randomBytes(12);
		const c = createCipheriv('aes-256-ctr', Buffer.from(k0.bytes), Buffer.concat([iv, Buffer.alloc(4)]));
		const folder = nodes.others[0];
		bodies.set(folder.id, Buffer.concat([c.update(Buffer.from(JSON.stringify({ name: 'root' }))), c.final()]));
		folder.tags = folder.tags
			.map((t) =>
				t.name === 'Cipher'
					? { name: 'Cipher', value: 'AES256-CTR' }
					: t.name === 'Cipher-IV'
						? { name: 'Cipher-IV', value: iv.toString('base64') }
						: t
			)
			.concat([{ name: 'Drive-Key-Id', value: k1Id }]);
		let error: unknown;
		try {
			await build(k1);
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(DriveStateBuildRefused);
	});

	it('a drive with no key records publishes untagged, as before', async () => {
		hasRecords = false;
		nodes.drive = await node('drive', k0, { name: 'drive', rootFolderId: rootId }, { 'Drive-Privacy': 'private' });
		nodes.others = [
			await node('folder', k0, { name: 'root' }, { 'Folder-Id': rootId }),
			await node(
				'file',
				k0,
				{ name: 'a.txt', size: 1, lastModifiedDate: 1, dataTxId: 'D'.repeat(43) },
				{ 'File-Id': fileId, 'Parent-Folder-Id': rootId }
			)
		];
		const built = await build(k0);
		expect(built.tags.some((t) => t.name === 'Drive-Key-Id')).to.be.false;
	});
});
