import { ArweaveSigner } from '@dha-team/arbundles';
import { expect } from 'chai';
import { randomBytes } from 'crypto';
import { SinonStub, restore, stub } from 'sinon';
import { inspect } from 'util';
import { v4 as uuidv4 } from 'uuid';
import { fakeArweave } from '../../tests/stubs';
import { JWKWallet } from '../jwk_wallet';
import { ADDR, DriveSignatureType, EID, GQLNodeInterface, GQLTransactionsResultInterface, TxID } from '../types';
import { VersionedDriveKey } from '../types/entity_key';
import { readJWKFile } from '../utils/common';
import { deriveDriveKey, deriveFileKey, driveEncrypt, generateWalletSignatureV2 } from '../utils/crypto';
import { DRIVE_KEY_ARGON2ID_V1, clearStretchedPasswordCache, stretchDrivePassword } from '../utils/drive_key_argon2id';
import { GatewayAPI, TxDataTooLargeError } from '../utils/gateway_api';
import axios from 'axios';
import { ArFSPrivateFolderTransactionData } from './tx/arfs_tx_data_types';
import { ArFSDAOAuthenticatedWeb } from '../web/arfsdao_authenticated_web';
import { ArFSDAO } from './arfsdao';
import { ArDrive } from '../ardrive';
import { ArDriveWeb } from '../web/ardrive_web';
import {
	DriveKeyOutdatedError,
	DriveKeyVersionsUnsupportedError,
	DrivePasswordChangedError,
	RingDriveKey,
	clearDriveKeyRingCache,
	fetchDriveKeyRecords
} from './drive_key_ring_resolver';
import {
	DriveKeyVersion,
	ORIGINAL_DRIVE_KEY_ID,
	b64u,
	driveKeyVersionFromStretched,
	sealDriveKeyRecord
} from './drive_key_versions';

const page = (nodes: GQLNodeInterface[]): GQLTransactionsResultInterface => ({
	pageInfo: { hasNextPage: false },
	edges: nodes.map((node) => ({ cursor: node.id, node }))
});

const txId = (name: string) => name.padEnd(43, '0').slice(0, 43);

/** A drive-key record transaction as a gateway lists it. */
function recordNode(
	name: string,
	driveId: string,
	owner: string,
	tags: Record<string, string | undefined> = {},
	size = 1040
): GQLNodeInterface {
	const all: Record<string, string | undefined> = {
		'Entity-Type': 'drive-key',
		'Drive-Id': driveId,
		'Drive-Key-Id': uuidv4(),
		Cipher: 'AES256-GCM',
		'Cipher-IV': randomBytes(12).toString('base64'),
		...tags
	};
	return {
		id: txId(name),
		owner: { address: owner },
		data: { size: `${size}` },
		tags: Object.entries(all)
			.filter(([, v]) => v !== undefined)
			.map(([name, value]) => ({ name, value: value as string }))
	} as unknown as GQLNodeInterface;
}

/**
 * Which transactions are `drive-key` records: the rules ArDrive web's reader applies (ArweaveFS.md, "Drive
 * key versions"). Anything else is junk, left out without stopping the rest being read.
 */
describe('fetchDriveKeyRecords', () => {
	const driveId = '6939b9e0-cc98-42cb-bae0-5888eca78885';
	const owner = 'drive-owner-address-000000000000000000000000';
	let gatewayApi: GatewayAPI;
	let bounded: SinonStub;

	beforeEach(() => {
		gatewayApi = new GatewayAPI({ gatewayUrl: new URL('http://localhost:1'), maxRetriesPerRequest: 1 });
		bounded = stub(gatewayApi, 'getTxDataBounded').resolves(Buffer.alloc(1040));
		stub(gatewayApi, 'getTxData').rejects(new Error('a record body is read with a size bound'));
	});
	afterEach(() => restore());

	async function kept(nodes: GQLNodeInterface[]): Promise<string[]> {
		stub(gatewayApi, 'gqlRequest').resolves(page(nodes));
		return (await fetchDriveKeyRecords(gatewayApi, driveId, owner)).map((r) => r.txId);
	}

	it('keeps a well-formed record, reading its body with a 1 MiB bound', async () => {
		expect(await kept([recordNode('good', driveId, owner)])).to.deep.equal([txId('good')]);
		expect(bounded.firstCall.args[1]).to.equal(1024 * 1024);
	});

	it('asks the gateway for each record’s declared size', async () => {
		const gql = stub(gatewayApi, 'gqlRequest').resolves(page([]));
		await fetchDriveKeyRecords(gatewayApi, driveId, owner);
		expect(gql.firstCall.args[0].query).to.include('data { size }');
	});

	it('reads the drive id and key id in any case', async () => {
		const id = uuidv4();
		const n = recordNode('upper', driveId.toUpperCase(), owner, { 'Drive-Key-Id': id.toUpperCase() });
		stub(gatewayApi, 'gqlRequest').resolves(page([n]));
		const [record] = await fetchDriveKeyRecords(gatewayApi, driveId, owner);
		expect(record.keyId).to.equal(id);
	});

	const junk: [string, (n: string) => GQLNodeInterface][] = [
		['another owner', (n) => recordNode(n, driveId, 'someone-else-address-0000000000000000000000')],
		['another drive', (n) => recordNode(n, uuidv4(), owner)],
		['not a drive-key entity', (n) => recordNode(n, driveId, owner, { 'Entity-Type': 'drive' })],
		['no Cipher tag', (n) => recordNode(n, driveId, owner, { Cipher: undefined })],
		['an AES256-CTR cipher', (n) => recordNode(n, driveId, owner, { Cipher: 'AES256-CTR' })],
		['a 16-byte IV', (n) => recordNode(n, driveId, owner, { 'Cipher-IV': randomBytes(16).toString('base64') })],
		['no IV', (n) => recordNode(n, driveId, owner, { 'Cipher-IV': undefined })],
		['the original key id', (n) => recordNode(n, driveId, owner, { 'Drive-Key-Id': ORIGINAL_DRIVE_KEY_ID })],
		[
			'the nil uuid',
			(n) => recordNode(n, driveId, owner, { 'Drive-Key-Id': '00000000-0000-0000-0000-000000000000' })
		],
		[
			'a uuid that is not v4',
			(n) => recordNode(n, driveId, owner, { 'Drive-Key-Id': '6ba7b810-9dad-11d1-80b4-00c04fd430c8' })
		],
		['no key id', (n) => recordNode(n, driveId, owner, { 'Drive-Key-Id': undefined })],
		['an IV that is not base64', (n) => recordNode(n, driveId, owner, { 'Cipher-IV': '!!not base64!!' })],
		[
			'no owner',
			(n) => {
				const node = recordNode(n, driveId, owner);
				delete (node as { owner?: unknown }).owner;
				return node;
			}
		]
	];
	for (const [what, make] of junk) {
		it(`leaves out a transaction with ${what}, and still reads the rest`, async () => {
			expect(await kept([make('junk'), recordNode('good', driveId, owner)])).to.deep.equal([txId('good')]);
		});
	}

	// As ArDrive web reads them: junk only when over 1 MiB both as posted and as served, so a gateway that
	// claims a record is huge can't make a real one vanish.
	it('keeps a record a gateway says is huge when its body is small', async () => {
		expect(await kept([recordNode('claimed-huge', driveId, owner, {}, 50 * 1024 * 1024)])).to.deep.equal([
			txId('claimed-huge')
		]);
	});

	it('leaves out a record over 1 MiB as posted whose body is too big to read, and reads the rest', async () => {
		bounded.callsFake(async (id: unknown) => {
			if (`${id}` === txId('huge')) throw new TxDataTooLargeError(`${id}`, 1024 * 1024);
			return Buffer.alloc(1040);
		});
		expect(
			await kept([recordNode('huge', driveId, owner, {}, 50 * 1024 * 1024), recordNode('good', driveId, owner)])
		).to.deep.equal([txId('good')]);
	});

	it('a record declared over 1 MiB whose body fails to load for another reason is a failed read, not junk', async () => {
		bounded.rejects(new Error('could not fetch: status 404'));
		stub(gatewayApi, 'gqlRequest').resolves(page([recordNode('huge', driveId, owner, {}, 50 * 1024 * 1024)]));
		let error: unknown;
		try {
			await fetchDriveKeyRecords(gatewayApi, driveId, owner);
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(Error).and.not.instanceOf(TxDataTooLargeError);
	});

	it('getTxDataBounded refuses a body over its bound even when the transport doesn’t', async () => {
		restore();
		const axiosInstance = axios.create();
		stub(axiosInstance, 'get').resolves({ status: 200, data: new ArrayBuffer(2048) });
		const api = new GatewayAPI({ gatewayUrl: new URL('http://localhost:1'), axiosInstance });
		let error: unknown;
		try {
			await api.getTxDataBounded(TxID(txId('big')), 1024);
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(TxDataTooLargeError);
		expect((await api.getTxDataBounded(TxID(txId('big')), 4096)).length).to.equal(2048);
	});

	it('never reads the body of a record the user ignores', async () => {
		stub(gatewayApi, 'gqlRequest').resolves(
			page([recordNode('ignored', driveId, owner), recordNode('good', driveId, owner)])
		);
		const records = await fetchDriveKeyRecords(gatewayApi, driveId, owner, new Set([txId('ignored')]));
		expect(records.map((r) => r.txId)).to.deep.equal([txId('good')]);
		expect(bounded.calledOnce).to.be.true;
	});

	it('fails rather than calling a record absent when its body can’t be read', async () => {
		bounded.rejects(new Error('gateway down'));
		stub(gatewayApi, 'gqlRequest').resolves(page([recordNode('good', driveId, owner)]));
		let error: unknown;
		try {
			await fetchDriveKeyRecords(gatewayApi, driveId, owner);
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(Error);
	});
});

/**
 * A record no password opens: junk an owner-signed transaction left, or another password's change.
 * ArweaveFS.md: it doesn't stop a drive being read, it stops it being written, and only the user may say to
 * ignore it.
 */
describe('drive-key records no password opens', function () {
	this.timeout(120_000);

	const wallet = readJWKFile('./test_wallet.json') as JWKWallet;
	const password = 'the drive password';
	const keyId = '3f0e6c1a-8d2b-4f57-9a61-0c5d7e2b4a10';
	let driveId: string;
	let owner: string;
	let original: Buffer;
	let k1: DriveKeyVersion;
	let dao: ArFSDAO;
	let gatewayApi: GatewayAPI;
	let records: GQLNodeInterface[];
	let latest: GQLNodeInterface;
	let first: GQLNodeInterface;
	const data = new Map<string, Buffer>();

	async function driveNode(id: string, key: Uint8Array, keyIdTag?: string): Promise<GQLNodeInterface> {
		const sealed = await driveEncrypt(
			{ keyData: Buffer.from(key) } as never,
			Buffer.from(JSON.stringify({ name: 'drive', rootFolderId: uuidv4() }))
		);
		data.set(id, sealed.data);
		return {
			id,
			owner: { address: owner },
			tags: [
				{ name: 'App-Name', value: 'Unit Test' },
				{ name: 'ArFS', value: '0.15' },
				{ name: 'Content-Type', value: 'application/octet-stream' },
				{ name: 'Unix-Time', value: '1700000000' },
				{ name: 'Drive-Id', value: driveId },
				{ name: 'Entity-Type', value: 'drive' },
				{ name: 'Drive-Privacy', value: 'private' },
				{ name: 'Drive-Auth-Mode', value: 'password' },
				{ name: 'Signature-Type', value: '2' },
				{ name: 'Drive-Key-Derivation', value: DRIVE_KEY_ARGON2ID_V1 },
				{ name: 'Cipher', value: 'AES256-GCM' },
				{ name: 'Cipher-IV', value: sealed.cipherIV },
				...(keyIdTag ? [{ name: 'Drive-Key-Id', value: keyIdTag }] : [])
			]
		} as GQLNodeInterface;
	}

	function junkRecord(): GQLNodeInterface {
		const n = recordNode('junk', driveId, owner);
		data.set(n.id, randomBytes(1040));
		return n;
	}

	function realRecord(): GQLNodeInterface {
		const sealed = sealDriveKeyRecord({ driveId, key: k1, earlier: [new DriveKeyVersion('original', original)] });
		const n = recordNode('real', driveId, owner, {
			'Drive-Key-Id': keyId,
			'Cipher-IV': Buffer.from(sealed.iv).toString('base64')
		});
		data.set(n.id, Buffer.from(sealed.data));
		return n;
	}

	before(async () => {
		owner = `${await wallet.getAddress()}`;
	});

	beforeEach(async () => {
		clearStretchedPasswordCache();
		clearDriveKeyRingCache();
		driveId = uuidv4();
		original = (
			await deriveDriveKey({
				dataEncryptionKey: password,
				driveId,
				walletPrivateKey: JSON.stringify(wallet.getPrivateKey()),
				driveSignatureType: DriveSignatureType.v2,
				driveKeyDerivation: DRIVE_KEY_ARGON2ID_V1
			})
		).keyData;
		const signature = await generateWalletSignatureV2(
			wallet.getPrivateKey(),
			Buffer.concat([Buffer.from('drive'), Buffer.from(driveId.replace(/-/g, ''), 'hex')])
		);
		const stretched = await stretchDrivePassword('the new password', owner);
		k1 = driveKeyVersionFromStretched({ stretched, walletSignature: signature, driveId, keyId });

		first = await driveNode(txId('drive-first'), original);
		latest = first;
		records = [];
		gatewayApi = new GatewayAPI({ gatewayUrl: new URL('http://localhost:1'), maxRetriesPerRequest: 1 });
		stub(gatewayApi, 'gqlRequest').callsFake(async ({ query }) => {
			if (query.includes('"drive-key"')) return page(records);
			return page([query.includes('HEIGHT_ASC') ? first : latest]);
		});
		const body = async (id: unknown) => data.get(`${id}`)!;
		stub(gatewayApi, 'getTxData').callsFake(body);
		stub(gatewayApi, 'getTxDataBounded').callsFake(body);
		dao = new ArFSDAO(wallet, fakeArweave);
		(dao as unknown as { gatewayApi: GatewayAPI }).gatewayApi = gatewayApi;
	});
	afterEach(() => restore());

	async function thrown(f: () => Promise<unknown>): Promise<unknown> {
		try {
			await f();
		} catch (e) {
			return e;
		}
		return undefined;
	}

	describe('a junk record is the only record', () => {
		beforeEach(() => {
			records = [junkRecord()];
		});

		it('the right password is told the password changed, with the original key to read with', async () => {
			const e = (await thrown(() => dao.getPrivateDriveKey(EID(driveId), password))) as DrivePasswordChangedError;
			expect(e).to.be.instanceOf(DrivePasswordChangedError);
			expect(e.originalDriveKey?.keyData.equals(original)).to.be.true;
			expect(e.unopenedTxIds).to.deep.equal([records[0].id]);
		});

		it('the original key may not write', async () => {
			const key = new VersionedDriveKey(original, DriveSignatureType.v2, DRIVE_KEY_ARGON2ID_V1);
			expect(await thrown(() => dao.driveKeyForWriting(EID(driveId), key, ADDR(owner)))).to.be.instanceOf(
				DriveKeyOutdatedError
			);
		});

		it("the error's original key is refused for writing, even by a gateway that no longer lists the record", async () => {
			const e = (await thrown(() => dao.getPrivateDriveKey(EID(driveId), password))) as DrivePasswordChangedError;
			records = [];
			clearDriveKeyRingCache();
			expect(
				await thrown(() => dao.driveKeyForWriting(EID(driveId), e.originalDriveKey!, ADDR(owner)))
			).to.be.instanceOf(DriveKeyOutdatedError);
		});

		it("the error's original key still reads the drive", async () => {
			const e = (await thrown(() => dao.getPrivateDriveKey(EID(driveId), password))) as DrivePasswordChangedError;
			const drive = await dao.getPrivateDrive(EID(driveId), e.originalDriveKey!, ADDR(owner));
			expect(`${drive.driveId}`).to.equal(driveId);
		});

		it("once the user ignores the record, the error's original key writes", async () => {
			const e = (await thrown(() => dao.getPrivateDriveKey(EID(driveId), password))) as DrivePasswordChangedError;
			dao.ignoreDriveKeyRecords(e.unopenedTxIds);
			const writing = await dao.driveKeyForWriting(EID(driveId), e.originalDriveKey!, ADDR(owner));
			expect(writing.keyData.equals(original)).to.be.true;
		});

		it('once the user ignores it, the password opens the drive and writes', async () => {
			dao.ignoreDriveKeyRecords([records[0].id]);
			const key = await dao.getPrivateDriveKey(EID(driveId), password);
			expect(key.keyData.equals(original)).to.be.true;
			const writing = await dao.driveKeyForWriting(EID(driveId), key, ADDR(owner));
			expect(writing.keyData.equals(original)).to.be.true;
		});

		it('a record whose body can never be read is released by ignoring it', async () => {
			(gatewayApi.getTxDataBounded as SinonStub).callsFake(async (id: unknown) => {
				if (`${id}` === records[0].id) throw new Error('could not fetch: status 404');
				return data.get(`${id}`)!;
			});
			expect(await thrown(() => dao.getPrivateDriveKey(EID(driveId), password))).to.be.instanceOf(Error);
			clearDriveKeyRingCache();
			dao.ignoreDriveKeyRecords([records[0].id]);
			const key = await dao.getPrivateDriveKey(EID(driveId), password);
			expect(key.keyData.equals(original)).to.be.true;
			await dao.driveKeyForWriting(EID(driveId), key, ADDR(owner));
		});

		it('a CTR download check honours the records the user ignored', async () => {
			(gatewayApi.getTxDataBounded as SinonStub).callsFake(async (id: unknown) => {
				if (`${id}` === records[0].id) throw new Error('could not fetch: status 404');
				return data.get(`${id}`)!;
			});
			dao.ignoreDriveKeyRecords([records[0].id]);
			const fileId = uuidv4();
			const fileKey = await deriveFileKey(fileId, new VersionedDriveKey(original, DriveSignatureType.v2));
			await dao.checkPrivateDataKey(
				{ driveId: EID(driveId), fileId: EID(fileId), dataTxId: TxID(txId('data')), fileKey },
				new VersionedDriveKey(original, DriveSignatureType.v2),
				{ txId: TxID(txId('data')), cipherIV: 'AAAAAAAAAAAAAAAA', cipher: 'AES256-CTR' },
				ADDR(owner)
			);
		});

		it('ignoring is per instance: a new one is read-only again', async () => {
			dao.ignoreDriveKeyRecords([records[0].id]);
			const other = new ArFSDAO(wallet, fakeArweave);
			(other as unknown as { gatewayApi: GatewayAPI }).gatewayApi = gatewayApi;
			clearDriveKeyRingCache();
			expect(await thrown(() => other.getPrivateDriveKey(EID(driveId), password))).to.be.instanceOf(
				DrivePasswordChangedError
			);
		});
	});

	describe('a real password change beside a junk record', () => {
		beforeEach(async () => {
			records = [realRecord(), junkRecord()];
			latest = await driveNode(txId('drive-latest'), k1.bytes, keyId);
		});

		it('the new password reads every key, and may not write while the junk is there', async () => {
			const key = (await dao.getPrivateDriveKey(EID(driveId), 'the new password')) as RingDriveKey;
			expect(key).to.be.instanceOf(RingDriveKey);
			expect(key.ring.current.id).to.equal(keyId);
			expect(key.whole).to.be.false;
			expect(key.unopenedTxIds).to.deep.equal([records[1].id]);
			const e = (await thrown(() =>
				dao.driveKeyForWriting(EID(driveId), key, ADDR(owner))
			)) as DriveKeyOutdatedError;
			expect(e).to.be.instanceOf(DriveKeyOutdatedError);
			expect(e.unopenedTxIds).to.deep.equal([records[1].id]);
			expect(e.message).to.include(records[1].id);
		});

		it('once the user ignores the junk, the new password writes with the newest key', async () => {
			const key = (await dao.getPrivateDriveKey(EID(driveId), 'the new password')) as RingDriveKey;
			dao.ignoreDriveKeyRecords(key.unopenedTxIds);
			const writing = (await dao.driveKeyForWriting(EID(driveId), key, ADDR(owner))) as RingDriveKey;
			expect(writing.ring.current.id).to.equal(keyId);
		});

		it('the DAO refuses a private folder encrypted with an earlier key, before anything is posted', async () => {
			const upload = stub(dao as unknown as { uploadMetaData: () => unknown }, 'uploadMetaData').rejects(
				new Error('nothing may be posted')
			);
			const key = (await dao.getPrivateDriveKey(EID(driveId), 'the new password')) as RingDriveKey;
			dao.ignoreDriveKeyRecords(key.unopenedTxIds);
			const stale = await ArFSPrivateFolderTransactionData.from(
				'f',
				new VersionedDriveKey(original, DriveSignatureType.v2)
			);
			const e = await thrown(() =>
				dao.createPrivateFolder({ driveId: EID(driveId), parentFolderId: EID(uuidv4()), folderData: stale })
			);
			expect(e).to.be.instanceOf(DriveKeyOutdatedError);
			expect(upload.called).to.be.false;
		});

		it('the old password is still told the password changed', async () => {
			expect(await thrown(() => dao.getPrivateDriveKey(EID(driveId), password))).to.be.instanceOf(
				DrivePasswordChangedError
			);
		});
	});

	// ArweaveFS.md, "Orphaned records": a change another client gave up leaves a record no password opens and no
	// drive entity names. Once it is over an hour old it counts for nothing.
	describe('a password change given up', () => {
		const minedHoursAgo = (n: GQLNodeInterface, hours: number): GQLNodeInterface =>
			({ ...n, block: { height: 1, timestamp: Math.floor((Date.now() - hours * 3_600_000) / 1000) } }) as never;

		it('over an hour ago: the password opens the drive and writes, as if it never happened', async () => {
			records = [minedHoursAgo(junkRecord(), 2)];
			const key = await dao.getPrivateDriveKey(EID(driveId), password);
			expect(key.keyData.equals(original)).to.be.true;
			const writing = await dao.driveKeyForWriting(EID(driveId), key, ADDR(owner));
			expect(writing.keyData.equals(original)).to.be.true;
		});

		it('over an hour ago: a write is refused once the gateway no longer lists the record', async () => {
			records = [minedHoursAgo(junkRecord(), 2)];
			const key = await dao.getPrivateDriveKey(EID(driveId), password);
			records = [];
			expect(await thrown(() => dao.driveKeyForWriting(EID(driveId), key, ADDR(owner)))).to.be.instanceOf(
				DriveKeyOutdatedError
			);
		});

		it('beside a finished change: a write is refused once the gateway no longer lists the one given up', async () => {
			const real = minedHoursAgo(realRecord(), 3);
			records = [real, minedHoursAgo(junkRecord(), 2)];
			latest = await driveNode(txId('drive-latest'), k1.bytes, keyId);
			const key = (await dao.getPrivateDriveKey(EID(driveId), 'the new password')) as RingDriveKey;
			expect(key.whole).to.be.true;
			records = [real];
			expect(await thrown(() => dao.driveKeyForWriting(EID(driveId), key, ADDR(owner)))).to.be.instanceOf(
				DriveKeyOutdatedError
			);
		});

		it('within the hour: the password is still told the password changed', async () => {
			records = [minedHoursAgo(junkRecord(), 0.5)];
			expect(await thrown(() => dao.getPrivateDriveKey(EID(driveId), password))).to.be.instanceOf(
				DrivePasswordChangedError
			);
		});

		it('beside a finished change: the new password is whole, and writes', async () => {
			records = [minedHoursAgo(realRecord(), 3), minedHoursAgo(junkRecord(), 2)];
			latest = await driveNode(txId('drive-latest'), k1.bytes, keyId);
			const key = (await dao.getPrivateDriveKey(EID(driveId), 'the new password')) as RingDriveKey;
			expect(key.whole).to.be.true;
			expect(key.unopenedTxIds).to.deep.equal([]);
			const writing = (await dao.driveKeyForWriting(EID(driveId), key, ADDR(owner))) as RingDriveKey;
			expect(writing.ring.current.id).to.equal(keyId);
		});

		it('a finished change is never taken for one given up: the old password is told it changed', async () => {
			records = [minedHoursAgo(realRecord(), 3)];
			latest = await driveNode(txId('drive-latest'), k1.bytes, keyId);
			expect(await thrown(() => dao.getPrivateDriveKey(EID(driveId), password))).to.be.instanceOf(
				DrivePasswordChangedError
			);
		});

		describe('when the newest drive entity names the key but the lookup misses it', () => {
			beforeEach(async () => {
				records = [minedHoursAgo(realRecord(), 3)];
				latest = await driveNode(txId('drive-latest'), k1.bytes, keyId);
				(gatewayApi.gqlRequest as SinonStub).callsFake(async ({ query }: { query: string }) => {
					if (query.includes('"drive-key"')) return page(records);
					// The lookup by key id finds nothing: a gateway yet to index it
					if (query.includes('"Drive-Key-Id"')) return page([]);
					return page([query.includes('HEIGHT_ASC') ? first : latest]);
				});
			});

			it('the old password is still told the password changed', async () => {
				expect(await thrown(() => dao.getPrivateDriveKey(EID(driveId), password))).to.be.instanceOf(
					DrivePasswordChangedError
				);
			});

			it('the web build still says it can’t open a drive whose password changed', async () => {
				const web = new ArFSDAOAuthenticatedWeb(new ArweaveSigner(wallet.getPrivateKey()), gatewayApi);
				expect(
					await thrown(() => web.getPrivateDriveKey(EID(driveId), password, ADDR(owner)))
				).to.be.instanceOf(DriveKeyVersionsUnsupportedError);
			});
		});

		it('the original key a password-changed error carries remembers the records left out', async () => {
			const old = recordNode('junk-old', driveId, owner);
			data.set(old.id, randomBytes(1040));
			records = [minedHoursAgo(junkRecord(), 0.5), minedHoursAgo(old, 2)];
			const e = (await thrown(() => dao.getPrivateDriveKey(EID(driveId), password))) as DrivePasswordChangedError;
			expect(e).to.be.instanceOf(DrivePasswordChangedError);
			expect((e.originalDriveKey as RingDriveKey).orphanedTxIds).to.deep.equal([old.id]);
		});

		it('the web build: a write is refused once the gateway no longer lists the record', async () => {
			records = [minedHoursAgo(junkRecord(), 2)];
			const web = new ArFSDAOAuthenticatedWeb(new ArweaveSigner(wallet.getPrivateKey()), gatewayApi);
			const key = await web.getPrivateDriveKey(EID(driveId), password, ADDR(owner));
			expect((key as RingDriveKey).orphanedTxIds).to.deep.equal([records[0].id]);
			records = [];
			expect(await thrown(() => web.driveKeyForWriting(EID(driveId), key, ADDR(owner)))).to.be.instanceOf(
				DriveKeyOutdatedError
			);
		});

		it('a write is refused even when the password is looked up again after the record went unlisted', async () => {
			records = [minedHoursAgo(junkRecord(), 2)];
			await dao.getPrivateDriveKey(EID(driveId), password);
			records = [];
			// The second lookup sees no records and returns the plain key: the first lookup's orphan still counts
			const again = await dao.getPrivateDriveKey(EID(driveId), password);
			expect(again).not.to.be.instanceOf(RingDriveKey);
			expect(await thrown(() => dao.driveKeyForWriting(EID(driveId), again, ADDR(owner)))).to.be.instanceOf(
				DriveKeyOutdatedError
			);
		});

		it('the web build: the same, looked up again after the record went unlisted', async () => {
			records = [minedHoursAgo(junkRecord(), 2)];
			const web = new ArFSDAOAuthenticatedWeb(new ArweaveSigner(wallet.getPrivateKey()), gatewayApi);
			await web.getPrivateDriveKey(EID(driveId), password, ADDR(owner));
			records = [];
			const again = await web.getPrivateDriveKey(EID(driveId), password, ADDR(owner));
			expect(again).not.to.be.instanceOf(RingDriveKey);
			expect(await thrown(() => web.driveKeyForWriting(EID(driveId), again, ADDR(owner)))).to.be.instanceOf(
				DriveKeyOutdatedError
			);
		});

		it('a wrong password keeps nothing for later writes', async () => {
			records = [minedHoursAgo(junkRecord(), 2)];
			expect(await thrown(() => dao.getPrivateDriveKey(EID(driveId), 'not the password'))).to.be.instanceOf(
				Error
			);
			records = [];
			const key = await dao.getPrivateDriveKey(EID(driveId), password);
			expect((await dao.driveKeyForWriting(EID(driveId), key, ADDR(owner))).keyData.equals(original)).to.be.true;
		});

		it('the web build: a wrong password keeps nothing for later writes', async () => {
			records = [minedHoursAgo(junkRecord(), 2)];
			const web = new ArFSDAOAuthenticatedWeb(new ArweaveSigner(wallet.getPrivateKey()), gatewayApi);
			expect(
				await thrown(() => web.getPrivateDriveKey(EID(driveId), 'not the password', ADDR(owner)))
			).to.be.instanceOf(Error);
			records = [];
			const key = await web.getPrivateDriveKey(EID(driveId), password, ADDR(owner));
			expect((await web.driveKeyForWriting(EID(driveId), key, ADDR(owner))).keyData.equals(original)).to.be.true;
		});

		it('the web build opens the drive', async () => {
			records = [minedHoursAgo(junkRecord(), 2)];
			const web = new ArFSDAOAuthenticatedWeb(new ArweaveSigner(wallet.getPrivateKey()), gatewayApi);
			const key = await web.getPrivateDriveKey(EID(driveId), password, ADDR(owner));
			expect(key.keyData.equals(original)).to.be.true;
		});
	});

	describe('the original key on DrivePasswordChangedError never reaches output', () => {
		it('is in neither JSON nor inspect output, in any encoding, nor the message', async () => {
			records = [junkRecord()];
			const e = (await thrown(() => dao.getPrivateDriveKey(EID(driveId), password))) as DrivePasswordChangedError;
			expect(e.originalDriveKey).to.not.equal(undefined);
			const forms = [
				original.toString('hex'),
				// How util.inspect prints a Buffer
				original.subarray(0, 8).toString('hex').match(/../g)!.join(' '),
				original.toString('base64'),
				original.toString('base64').replace(/=+$/, ''),
				b64u(original)
			];
			const outputs = [
				JSON.stringify(e),
				JSON.stringify({ error: e }),
				inspect(e),
				inspect(e, { depth: 10 }),
				inspect(e, { showHidden: true, depth: 10 }),
				inspect({ error: e }, { showHidden: true, depth: 10 }),
				JSON.stringify(Object.fromEntries(Object.getOwnPropertyNames(e).map((k) => [k, (e as never)[k]]))),
				JSON.stringify({ ...e }),
				e.message,
				`${e}`
			];
			for (const out of outputs) {
				for (const form of forms) {
					expect(out).to.not.include(form);
				}
			}
			// The record ids are fine to print
			expect(inspect(e)).to.include(records[0].id);
		});
	});

	it('a key carried to another derivation keeps the records it does not open', async () => {
		records = [realRecord(), junkRecord()];
		latest = await driveNode(txId('drive-latest'), k1.bytes, keyId);
		const key = (await dao.getPrivateDriveKey(EID(driveId), 'the new password')) as RingDriveKey;
		const carried = key.withDriveKeyDerivation('argon2id-v1');
		expect(carried).to.be.instanceOf(RingDriveKey);
		expect(carried.whole).to.be.false;
		expect(carried.unopenedTxIds).to.deep.equal(key.unopenedTxIds);
	});

	it('ArDrive and ArDriveWeb pass the records to ignore to their DAO', () => {
		for (const cls of [ArDrive, ArDriveWeb]) {
			const named: string[] = [];
			const fake = { arFsDao: { ignoreDriveKeyRecords: (ids: Iterable<string>) => named.push(...ids) } };
			cls.prototype.ignoreDriveKeyRecords.call(fake as never, [records[0]?.id ?? 'a', 'b']);
			expect(named).to.have.length(2);
		}
	});

	describe('the web entry point', () => {
		it('fails clearly on a drive with drive-key records, rather than calling the password wrong', async () => {
			records = [junkRecord()];
			const web = new ArFSDAOAuthenticatedWeb(new ArweaveSigner(wallet.getPrivateKey()), gatewayApi);
			const e = await thrown(() => web.getPrivateDriveKey(EID(driveId), password, ADDR(owner)));
			expect(e).to.be.instanceOf(DriveKeyVersionsUnsupportedError);
			expect((e as DriveKeyVersionsUnsupportedError).recordTxIds).to.deep.equal([records[0].id]);
		});

		it('opens a drive with no records as before', async () => {
			const web = new ArFSDAOAuthenticatedWeb(new ArweaveSigner(wallet.getPrivateKey()), gatewayApi);
			const key = await web.getPrivateDriveKey(EID(driveId), password, ADDR(owner));
			expect(key.keyData.equals(original)).to.be.true;
		});

		it('opens one whose records the user ignored', async () => {
			records = [junkRecord()];
			const web = new ArFSDAOAuthenticatedWeb(new ArweaveSigner(wallet.getPrivateKey()), gatewayApi);
			web.ignoreDriveKeyRecords([records[0].id]);
			const key = await web.getPrivateDriveKey(EID(driveId), password, ADDR(owner));
			expect(key.keyData.equals(original)).to.be.true;
		});
	});
});
