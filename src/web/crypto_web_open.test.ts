import { expect } from 'chai';
import { v4 as uuidv4 } from 'uuid';
import { JWKWallet } from '../jwk_wallet';
import { readJWKFile } from '../utils/common';
import { DRIVE_KEY_ARGON2ID_V1 } from '../utils/drive_key_argon2id';
import { deriveDriveKey, generateWalletSignatureV2 } from '../utils/crypto';
import { ArweaveSigner } from '@dha-team/arbundles';
import { deriveDriveKeyWithSigner, openDriveWithSignerPassword } from './crypto_web';
import { DriveSignatureType } from '../types';
import { ArDriveSigner } from './ardrive_signer';

describe('openDriveWithSignerPassword', () => {
	const jwk = (readJWKFile('./test_wallet.json') as JWKWallet).getPrivateKey();
	/** A browser wallet that signs with the test wallet (RSA-PSS, salt length 0, as Wander does when asked) and
	 * counts its prompts. Only the signature bytes of the returned item are read. */
	const countingWallet = () => {
		const wallet = {
			prompts: 0,
			getActivePublicKey: async () => jwk.n,
			signDataItem: async (item: { data: Uint8Array }) => {
				wallet.prompts++;
				const signature = await generateWalletSignatureV2(jwk, item.data);
				return new Uint8Array([0, 0, ...signature]);
			}
		};
		return wallet;
	};

	it('asks a browser wallet once when it tries both keys', async () => {
		const driveId = uuidv4();
		const password = 'correct horse battery staple';
		const argonKey = (
			await deriveDriveKey({
				dataEncryptionKey: password,
				driveId,
				walletPrivateKey: JSON.stringify(jwk),
				driveSignatureType: DriveSignatureType.v2,
				driveKeyDerivation: DRIVE_KEY_ARGON2ID_V1
			})
		).keyData;
		const wallet = countingWallet();

		const opened = await openDriveWithSignerPassword({
			dataEncryptionKey: password,
			driveId,
			signer: wallet as unknown as ArDriveSigner,
			attempt: async (key) => (Buffer.from(key.keyData).equals(Buffer.from(argonKey)) ? true : undefined)
		});

		expect(opened).to.not.equal(undefined);
		expect(wallet.prompts).to.equal(1);
		// Argon2id runs here (64 MiB, in JavaScript): past mocha's 5 s default on a slower machine
	}).timeout(60_000);

	describe('deriveDriveKeyWithSigner', () => {
		const password = 'correct horse battery staple';
		const nodeKey = async (driveId: string, driveKeyDerivation?: string) =>
			Buffer.from(
				(
					await deriveDriveKey({
						dataEncryptionKey: password,
						driveId,
						walletPrivateKey: JSON.stringify(jwk),
						driveSignatureType: DriveSignatureType.v2,
						driveKeyDerivation
					})
				).keyData
			).toString('hex');
		const webKey = async (signer: unknown, driveId: string, driveKeyDerivation?: string) =>
			Buffer.from(
				await deriveDriveKeyWithSigner({
					dataEncryptionKey: password,
					driveId,
					signer: signer as ArDriveSigner,
					driveKeyDerivation
				})
			).toString('hex');

		it('a keyfile signer makes the same key as Node, every time', async function () {
			this.timeout(60_000);
			const driveId = uuidv4();
			const signer = new ArweaveSigner(jwk);
			const expected = await nodeKey(driveId);
			expect(await webKey(signer, driveId)).to.equal(expected);
			expect(await webKey(signer, driveId)).to.equal(expected);
			expect(await webKey(signer, driveId, DRIVE_KEY_ARGON2ID_V1)).to.equal(
				await nodeKey(driveId, DRIVE_KEY_ARGON2ID_V1)
			);
		});

		it('an ArconnectSigner signs through the wallet inside it', async () => {
			const driveId = uuidv4();
			const wallet = countingWallet();
			const arconnect = {
				signer: wallet,
				sign: async () => {
					throw new Error('salted signature');
				}
			};
			expect(await webKey(arconnect, driveId)).to.equal(await nodeKey(driveId));
			expect(wallet.prompts).to.equal(1);
		});

		it('refuses a signer that can only sign with a random salt', async () => {
			const salted = { publicKey: Buffer.alloc(512), sign: async () => new Uint8Array(512) };
			let error: unknown;
			try {
				await webKey(salted, uuidv4());
			} catch (e) {
				error = e;
			}
			expect(`${error}`).to.contain('random salt');
		});
	});
});
