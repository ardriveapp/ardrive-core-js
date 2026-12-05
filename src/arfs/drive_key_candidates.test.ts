import { expect } from 'chai';
import { stub } from 'sinon';
import { v4 as uuidv4 } from 'uuid';
import { fakeArweave } from '../../tests/stubs';
import { JWKWallet } from '../jwk_wallet';
import { DriveKey, EID, GQLNodeInterface, GQLTransactionsResultInterface } from '../types';
import { DriveSignatureType } from '../types/types';
import { VersionedDriveKey, getDriveKeyDerivation, withDriveKeyDerivation } from '../types/entity_key';
import { deriveDriveKey, driveEncrypt, generateWalletSignatureV2 } from '../utils/crypto';
import {
	DRIVE_KEY_ARGON2ID_V1,
	DRIVE_KEY_DERIVATION_TAG,
	argon2idDriveKeyFromStretched,
	argon2idRunCount,
	clearStretchedPasswordCache,
	ownerAddressFromModulus,
	stretchDrivePassword
} from '../utils/drive_key_argon2id';
import { gatewayUrlForArweave, readJWKFile } from '../utils/common';
import { GatewayAPI } from '../utils/gateway_api';
import { PrivateKeyData } from './private_key_data';
import { openDriveWithPassword } from './drive_key_candidates';
import { PrivateDriveKeyData } from './arfsdao';
import { ArFSPrivateDriveBuilder, SafeArFSDriveBuilder } from './arfs_builders/arfs_drive_builders';
import { ArFSPrivateDriveMetaDataPrototype } from './tx/arfs_prototypes';
import { ArFSPrivateDriveTransactionData } from './tx/arfs_tx_data_types';
import { ENCRYPTED_DATA_PLACEHOLDER } from '../utils/constants';

describe('argon2id-v1 private drive keys', function () {
	this.timeout(60_000);

	const wallet = readJWKFile('./test_wallet.json') as JWKWallet;
	const jwk = wallet.getPrivateKey();
	const walletPrivateKey = JSON.stringify(jwk);
	const password = 'a drive password';
	const rootFolderId = uuidv4();

	const gatewayApi = new GatewayAPI({
		gatewayUrl: gatewayUrlForArweave(fakeArweave),
		maxRetriesPerRequest: 1,
		initialErrorDelayMS: 1
	});

	beforeEach(() => clearStretchedPasswordCache());
	afterEach(() => (gatewayApi.gqlRequest as { restore?: () => void }).restore?.());

	async function makeDrive(opts: {
		derivation?: 'argon2id-v1' | 'hkdf';
		password?: string;
		tag?: boolean;
		arFS?: string;
	}) {
		const driveId = uuidv4();
		const derivation = opts.derivation ?? DRIVE_KEY_ARGON2ID_V1;
		const key = await deriveDriveKey({
			dataEncryptionKey: opts.password ?? password,
			driveId,
			walletPrivateKey,
			driveSignatureType: DriveSignatureType.v2,
			driveKeyDerivation: derivation === 'hkdf' ? undefined : derivation
		});
		const encrypted = await driveEncrypt(key, Buffer.from(JSON.stringify({ name: 'my drive', rootFolderId })));
		const tags = [
			{ name: 'App-Name', value: 'ArDrive-Core' },
			{ name: 'App-Version', value: '1' },
			{ name: 'ArFS', value: opts.arFS ?? '0.15' },
			{ name: 'Content-Type', value: 'application/octet-stream' },
			{ name: 'Drive-Id', value: driveId },
			{ name: 'Entity-Type', value: 'drive' },
			{ name: 'Unix-Time', value: '1700000000' },
			{ name: 'Drive-Privacy', value: 'private' },
			{ name: 'Drive-Auth-Mode', value: 'password' },
			{ name: 'Cipher', value: encrypted.cipher },
			{ name: 'Cipher-IV', value: encrypted.cipherIV },
			{ name: 'Signature-Type', value: '2' },
			...(derivation !== 'hkdf' && opts.tag !== false
				? [{ name: DRIVE_KEY_DERIVATION_TAG, value: derivation }]
				: [])
		];
		const node = { id: '0000000000000000000000000000000000000000001', tags } as GQLNodeInterface;
		return { driveId, key, data: encrypted.data, node };
	}

	async function readDrive(drive: Awaited<ReturnType<typeof makeDrive>>, pw: string, keyData?: PrivateKeyData) {
		stub(gatewayApi, 'gqlRequest').resolves({ edges: [{ node: drive.node }] } as GQLTransactionsResultInterface);
		const builder = new SafeArFSDriveBuilder({
			entityId: EID(drive.driveId),
			gatewayApi,
			privateKeyData: keyData ?? new PrivateKeyData({ password: pw, wallet })
		});
		stub(builder, 'getDataForTxID').resolves(drive.data);
		const entity = await builder.build();
		(gatewayApi.gqlRequest as unknown as { restore: () => void }).restore();
		return entity;
	}

	it('derives the documented key from the wallet signature', async () => {
		const driveId = uuidv4();
		const key = await deriveDriveKey({
			dataEncryptionKey: password,
			driveId,
			walletPrivateKey,
			driveSignatureType: DriveSignatureType.v2,
			driveKeyDerivation: DRIVE_KEY_ARGON2ID_V1
		});
		const owner = ownerAddressFromModulus(Buffer.from(jwk.n, 'base64url'));
		expect(owner).to.equal(await wallet.getAddress().then((a) => `${a}`));

		const signInput = Buffer.concat([Buffer.from('drive'), Buffer.from(driveId.replace(/-/g, ''), 'hex')]);
		const sig = await generateWalletSignatureV2(jwk, signInput);
		const expected = argon2idDriveKeyFromStretched(await stretchDrivePassword(password, owner), sig, driveId);
		expect(key.keyData.toString('hex')).to.equal(Buffer.from(expected).toString('hex'));
		expect(getDriveKeyDerivation(key)).to.equal(DRIVE_KEY_ARGON2ID_V1);

		const hkdfKey = await deriveDriveKey({
			dataEncryptionKey: password,
			driveId,
			walletPrivateKey,
			driveSignatureType: DriveSignatureType.v2
		});
		expect(hkdfKey.keyData.equals(key.keyData)).to.be.false;
		expect(getDriveKeyDerivation(hkdfKey)).to.equal(undefined);
	});

	it('refuses argon2id-v1 for a v1 signature and unknown derivations', async () => {
		const base = { dataEncryptionKey: password, driveId: uuidv4(), walletPrivateKey };
		const messageOf = (p: Promise<unknown>) =>
			p.then(
				() => '',
				(e: Error) => e.message
			);
		expect(await messageOf(deriveDriveKey({ ...base, driveKeyDerivation: DRIVE_KEY_ARGON2ID_V1 }))).to.contain(
			'needs a v2'
		);
		expect(
			await messageOf(
				deriveDriveKey({ ...base, driveSignatureType: DriveSignatureType.v2, driveKeyDerivation: 'scrypt-v9' })
			)
		).to.contain('Unknown drive key derivation');
	});

	it('reads an argon2id-v1 drive with the tag', async () => {
		const drive = await makeDrive({});
		const entity = (await readDrive(drive, password)) as { name: string; driveKeyDerivation?: string };
		expect(entity.name).to.equal('my drive');
		expect(entity.driveKeyDerivation).to.equal(DRIVE_KEY_ARGON2ID_V1);
	});

	it('reads an argon2id-v1 drive whose tag was dropped, and a 0.16 ArFS version', async () => {
		const drive = await makeDrive({ tag: false, arFS: '0.16' });
		const entity = (await readDrive(drive, password)) as {
			name: string;
			arFS: string;
			driveKeyDerivation?: string;
		};
		expect(entity.name).to.equal('my drive');
		expect(entity.arFS).to.equal('0.16');
		expect(entity.driveKeyDerivation).to.equal(undefined);
	});

	it('opens an old HKDF drive without running Argon2id', async () => {
		const drive = await makeDrive({ derivation: 'hkdf' });
		const before = argon2idRunCount();
		const entity = await readDrive(drive, password);
		expect(entity.name).to.equal('my drive');
		expect(argon2idRunCount()).to.equal(before);
	});

	it('does not call a wrong password right, and does not decrypt', async () => {
		const drive = await makeDrive({});
		const before = argon2idRunCount();
		const entity = await readDrive(drive, 'not the password');
		expect(entity.name).to.equal(ENCRYPTED_DATA_PLACEHOLDER);
		expect(argon2idRunCount() - before).to.equal(1); // the wrong password was hashed, once, and rejected
	});

	it('hashes once per password however many drives are opened', async () => {
		const drives = await Promise.all([makeDrive({}), makeDrive({}), makeDrive({})]);
		const before = argon2idRunCount();
		const keyData = new PrivateKeyData({ password, wallet });
		for (const drive of drives) {
			expect((await readDrive(drive, password, keyData)).name).to.equal('my drive');
		}
		// a fresh PrivateKeyData still shares the process-wide stretched password
		expect((await readDrive(drives[0], password)).name).to.equal('my drive');
		expect(argon2idRunCount() - before).to.equal(0); // makeDrive already stretched this password once
		clearStretchedPasswordCache();
		await readDrive(drives[1], password);
		await readDrive(drives[2], password);
		expect(argon2idRunCount() - before).to.equal(1);
	});

	it('returns the key that opened the drive, marked with its derivation', async () => {
		const argonDrive = await makeDrive({});
		const hkdfDrive = await makeDrive({ derivation: 'hkdf' });
		const attemptFor = (drive: typeof argonDrive) => async (key: DriveKey) => {
			const { driveDecrypt } = await import('../utils/crypto');
			await driveDecrypt(drive.node.tags.find((t) => t.name === 'Cipher-IV')!.value, key, drive.data);
			return true;
		};
		const argon = await openDriveWithPassword({
			password,
			wallet,
			driveId: argonDrive.driveId,
			driveSignatureType: DriveSignatureType.v2,
			attempt: attemptFor(argonDrive)
		});
		expect(argon?.driveKey.keyData.equals(argonDrive.key.keyData)).to.be.true;
		expect(getDriveKeyDerivation(argon!.driveKey)).to.equal(DRIVE_KEY_ARGON2ID_V1);

		const before = argon2idRunCount();
		const hkdf = await openDriveWithPassword({
			password,
			wallet,
			driveId: hkdfDrive.driveId,
			driveSignatureType: DriveSignatureType.v2,
			attempt: attemptFor(hkdfDrive)
		});
		expect(hkdf?.driveKey.keyData.equals(hkdfDrive.key.keyData)).to.be.true;
		expect(getDriveKeyDerivation(hkdf!.driveKey)).to.equal(undefined);
		expect(argon2idRunCount()).to.equal(before);

		const wrong = await openDriveWithPassword({
			password: 'nope',
			wallet,
			driveId: hkdfDrive.driveId,
			driveSignatureType: DriveSignatureType.v2,
			attempt: attemptFor(hkdfDrive)
		});
		expect(wrong).to.equal(undefined);
	});

	it('never tries Argon2id for a Signature-Type 1 drive', async () => {
		const before = argon2idRunCount();
		const result = await openDriveWithPassword({
			password,
			wallet,
			driveId: uuidv4(),
			driveSignatureType: DriveSignatureType.v1,
			attempt: async () => undefined
		});
		expect(result).to.equal(undefined);
		expect(argon2idRunCount()).to.equal(before);
	});

	it('a wrong password for a Signature-Type 1 drive with a stored signature is a wrong password', async () => {
		const driveId = uuidv4();
		const v2Key = await deriveDriveKey({
			dataEncryptionKey: password,
			driveId,
			walletPrivateKey: JSON.stringify(jwk),
			driveSignatureType: DriveSignatureType.v2
		});
		const stored = await driveEncrypt(v2Key, Buffer.alloc(512, 7));
		const result = await openDriveWithPassword({
			password: 'not the password',
			wallet,
			driveId,
			driveSignatureType: DriveSignatureType.v1,
			encryptedSignatureData: { cipherIV: stored.cipherIV, encryptedData: stored.data },
			attempt: async () => true
		});
		expect(result).to.equal(undefined);
	});

	describe('creating', () => {
		const tagsOf = async (key: DriveKey) => {
			const data = await ArFSPrivateDriveTransactionData.from('name', EID(rootFolderId), key);
			return new ArFSPrivateDriveMetaDataPrototype(EID(uuidv4()), data).gqlTags;
		};

		it('argon2id-v1 drives tag the drive entity', async () => {
			const { driveId, driveKey } = await PrivateDriveKeyData.from(password, jwk, {
				driveKeyDerivation: DRIVE_KEY_ARGON2ID_V1
			});
			expect(getDriveKeyDerivation(driveKey)).to.equal(DRIVE_KEY_ARGON2ID_V1);
			const tags = await tagsOf(driveKey as VersionedDriveKey);
			expect(tags.filter((t) => t.name === DRIVE_KEY_DERIVATION_TAG)).to.deep.equal([
				{ name: DRIVE_KEY_DERIVATION_TAG, value: DRIVE_KEY_ARGON2ID_V1 }
			]);
			expect(tags).to.deep.include({ name: 'Signature-Type', value: '2' });

			// and the key matches what a reader derives for that drive
			const opened = await openDriveWithPassword({
				password,
				wallet,
				driveId,
				driveSignatureType: DriveSignatureType.v2,
				attempt: async (key) => (key.keyData.equals(driveKey.keyData) ? true : undefined)
			});
			expect(opened).to.not.equal(undefined);
		});

		it('hkdf is the default until web 3.0 ships, and then there is no tag', async () => {
			const { driveKey } = await PrivateDriveKeyData.from(password, jwk);
			expect(getDriveKeyDerivation(driveKey)).to.equal(undefined);
			const tags = await tagsOf(driveKey as VersionedDriveKey);
			expect(tags.some((t) => t.name === DRIVE_KEY_DERIVATION_TAG)).to.be.false;
		});

		it('a rename keeps the tag even if the key handed in has lost it', async () => {
			const drive = await makeDrive({});
			const built = await (async () => {
				const b = ArFSPrivateDriveBuilder.fromArweaveNode(drive.node, gatewayApi, drive.key);
				stub(b, 'getDataForTxID').resolves(drive.data);
				return b.build(drive.node);
			})();
			expect(built.driveKeyDerivation).to.equal(DRIVE_KEY_ARGON2ID_V1);
			// the tag is a first-class field, not custom metadata that a rename would re-emit
			expect(built.customMetaDataGqlTags?.[DRIVE_KEY_DERIVATION_TAG]).to.equal(undefined);

			const plainKey = new VersionedDriveKey(drive.key.keyData, DriveSignatureType.v2);
			const data = await ArFSPrivateDriveTransactionData.from(
				'renamed',
				built.rootFolderId,
				withDriveKeyDerivation(plainKey, built.driveKeyDerivation),
				built.customMetaDataJson
			);
			const tags = new ArFSPrivateDriveMetaDataPrototype(built.driveId, data, built.customMetaDataGqlTags)
				.gqlTags;
			expect(tags.filter((t) => t.name === DRIVE_KEY_DERIVATION_TAG)).to.have.length(1);
		});
	});
});
