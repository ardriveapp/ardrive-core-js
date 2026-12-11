import { expect } from 'chai';
import { SinonStub, restore, stub } from 'sinon';
import { v4 as uuidv4, parse as uuidParse } from 'uuid';
import { fakeArweave } from '../../tests/stubs';
import { JWKWallet } from '../jwk_wallet';
import { DriveSignatureType, GQLNodeInterface, GQLTransactionsResultInterface } from '../types';
import { readJWKFile } from '../utils/common';
import { deriveDriveKey, driveEncrypt, generateWalletSignatureV2 } from '../utils/crypto';
import { DRIVE_KEY_ARGON2ID_V1, clearStretchedPasswordCache, stretchDrivePassword } from '../utils/drive_key_argon2id';
import { GatewayAPI } from '../utils/gateway_api';
import { ArFSDAO } from './arfsdao';
import {
	DriveKeyOutdatedError,
	DrivePasswordChangedError,
	RingDriveKey,
	clearDriveKeyRingCache
} from './drive_key_ring_resolver';
import {
	DriveKeyVersion,
	ORIGINAL_DRIVE_KEY_ID,
	driveKeyVersionFromStretched,
	sealDriveKeyRecord
} from './drive_key_versions';

/**
 * getPrivateDriveKey on a drive whose password was changed from `before` to `after`: the new password
 * opens the drive-key record and so every key; the old one is told the password changed.
 */
describe('getPrivateDriveKey on a drive whose password was changed', function () {
	this.timeout(120_000);

	const wallet = readJWKFile('./test_wallet.json') as JWKWallet;
	const oldPassword = 'the first password';
	const newPassword = 'the second password';
	const keyId = '3f0e6c1a-8d2b-4f57-9a61-0c5d7e2b4a10';
	let recordOwner = '';

	let dao: ArFSDAO;
	let driveId: string;
	let k0: DriveKeyVersion;
	let k1: DriveKeyVersion;
	const data = new Map<string, Buffer>();

	async function driveNode(id: string, key: DriveKeyVersion): Promise<GQLNodeInterface> {
		const sealed = await driveEncrypt(
			{ keyData: Buffer.from(key.bytes) } as never,
			Buffer.from(JSON.stringify({ name: 'drive', rootFolderId: uuidv4() }))
		);
		data.set(id, sealed.data);
		return {
			id,
			tags: [
				{ name: 'Drive-Id', value: driveId },
				{ name: 'Entity-Type', value: 'drive' },
				{ name: 'Drive-Privacy', value: 'private' },
				{ name: 'Signature-Type', value: '2' },
				{ name: 'Drive-Key-Derivation', value: DRIVE_KEY_ARGON2ID_V1 },
				{ name: 'Cipher', value: 'AES256-GCM' },
				{ name: 'Cipher-IV', value: sealed.cipherIV },
				...(key.tagValue ? [{ name: 'Drive-Key-Id', value: key.tagValue }] : [])
			]
		} as GQLNodeInterface;
	}

	const page = (nodes: GQLNodeInterface[]): GQLTransactionsResultInterface => ({
		pageInfo: { hasNextPage: false },
		edges: nodes.map((node) => ({ cursor: node.id, node }))
	});

	before(async () => {
		driveId = uuidv4();
		const original = await deriveDriveKey({
			dataEncryptionKey: oldPassword,
			driveId,
			walletPrivateKey: JSON.stringify(wallet.getPrivateKey()),
			driveSignatureType: DriveSignatureType.v2,
			driveKeyDerivation: DRIVE_KEY_ARGON2ID_V1
		});
		k0 = new DriveKeyVersion(ORIGINAL_DRIVE_KEY_ID, original.keyData);
		const signature = await generateWalletSignatureV2(
			wallet.getPrivateKey(),
			Buffer.concat([Buffer.from('drive'), Buffer.from(uuidParse(driveId) as Uint8Array)])
		);
		const stretched = await stretchDrivePassword(newPassword, `${await wallet.getAddress()}`);
		recordOwner = `${await wallet.getAddress()}`;
		k1 = driveKeyVersionFromStretched({ stretched, walletSignature: signature, driveId, keyId });
	});

	beforeEach(async () => {
		clearStretchedPasswordCache();
		clearDriveKeyRingCache();
		const gatewayApi = new GatewayAPI({ gatewayUrl: new URL('http://localhost:1'), maxRetriesPerRequest: 1 });
		dao = new ArFSDAO(wallet, fakeArweave);
		(dao as unknown as { gatewayApi: GatewayAPI }).gatewayApi = gatewayApi;

		const first = await driveNode('drive-first'.padEnd(43, '0'), k0);
		const latest = await driveNode('drive-latest'.padEnd(43, '0'), k1);
		const sealed = sealDriveKeyRecord({ driveId, key: k1, earlier: [k0] });
		const recordId = 'record'.padEnd(43, '0');
		data.set(recordId, Buffer.from(sealed.data));
		const record = {
			id: recordId,
			owner: { address: recordOwner },
			tags: [
				{ name: 'Entity-Type', value: 'drive-key' },
				{ name: 'Cipher', value: 'AES256-GCM' },
				{ name: 'Drive-Id', value: driveId },
				{ name: 'Drive-Key-Id', value: keyId },
				{ name: 'Cipher-IV', value: Buffer.from(sealed.iv).toString('base64') }
			]
		} as GQLNodeInterface;

		stub(gatewayApi, 'gqlRequest').callsFake(async ({ query }) => {
			if (query.includes('"drive-key"')) return page([record]);
			return page([query.includes('HEIGHT_ASC') ? first : latest]);
		});
		stub(gatewayApi, 'getTxData').callsFake(async (txId) => data.get(`${txId}`)!);
		stub(gatewayApi, 'getTxDataBounded').callsFake(async (txId) => data.get(`${txId}`)!);
	});
	afterEach(() => restore());

	it('the new password opens every key, the newest current', async () => {
		const key = await dao.getPrivateDriveKey(driveId as never, newPassword);
		expect(key).to.be.instanceOf(RingDriveKey);
		const ring = (key as RingDriveKey).ring;
		expect(ring.current.id).to.equal(keyId);
		expect(Buffer.from(ring.byId()!.bytes).equals(Buffer.from(k0.bytes))).to.be.true;
		expect(key.keyData.equals(Buffer.from(k1.bytes))).to.be.true;
	});

	it('the old password is told the password changed', async () => {
		let error: unknown;
		try {
			await dao.getPrivateDriveKey(driveId as never, oldPassword);
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(DrivePasswordChangedError);
	});

	// ArweaveFS.md, "Rules for a reader": a record that doesn't open is ignored as long as another does, and
	// the drive is not written while one exists. So the password reads, and writes are refused.
	it('a password from between two changes reads the drive, and may not write', async () => {
		const k2Id = 'b7a4d9e2-15c3-4e88-a0f6-92d1c3b5e7f4';
		const signature = await generateWalletSignatureV2(
			wallet.getPrivateKey(),
			Buffer.concat([Buffer.from('drive'), Buffer.from(uuidParse(driveId) as Uint8Array)])
		);
		const stretched = await stretchDrivePassword('the third password', `${await wallet.getAddress()}`);
		recordOwner = `${await wallet.getAddress()}`;
		const k2 = driveKeyVersionFromStretched({ stretched, walletSignature: signature, driveId, keyId: k2Id });
		const records = [
			{ key: k1, earlier: [k0] },
			{ key: k2, earlier: [k0, k1] }
		].map(({ key, earlier }) => {
			const sealed = sealDriveKeyRecord({ driveId, key, earlier });
			const id = `record-${key.id}`.slice(0, 43).padEnd(43, '0');
			data.set(id, Buffer.from(sealed.data));
			return {
				id,
				owner: { address: recordOwner },
				tags: [
					{ name: 'Entity-Type', value: 'drive-key' },
					{ name: 'Cipher', value: 'AES256-GCM' },
					{ name: 'Drive-Id', value: driveId },
					{ name: 'Drive-Key-Id', value: key.id },
					{ name: 'Cipher-IV', value: Buffer.from(sealed.iv).toString('base64') }
				]
			} as GQLNodeInterface;
		});
		const first = await driveNode('drive-first'.padEnd(43, '0'), k0);
		const latest = await driveNode('drive-third'.padEnd(43, '0'), k2);
		const gatewayApi = (dao as unknown as { gatewayApi: GatewayAPI }).gatewayApi;
		(gatewayApi.gqlRequest as unknown as SinonStub).callsFake(async ({ query }: { query: string }) => {
			if (query.includes('"drive-key"')) return page(records);
			return page([query.includes('HEIGHT_ASC') ? first : latest]);
		});

		const key = (await dao.getPrivateDriveKey(driveId as never, newPassword)) as RingDriveKey;
		expect(key).to.be.instanceOf(RingDriveKey);
		expect(key.whole).to.be.false;
		expect(key.ring.current.id).to.equal(keyId);
		expect(key.unopenedTxIds).to.deep.equal([records[1].id]);

		let error: unknown;
		try {
			await dao.driveKeyForWriting(driveId as never, key, (await wallet.getAddress()) as never);
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(DriveKeyOutdatedError);
		expect((error as DriveKeyOutdatedError).unopenedTxIds).to.deep.equal([records[1].id]);
	});

	it('a wrong password is still wrong', async () => {
		let error: unknown;
		try {
			await dao.getPrivateDriveKey(driveId as never, 'not either password');
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(Error).and.not.instanceOf(DrivePasswordChangedError);
		expect((error as Error).message).to.include('Incorrect password');
	});
});
