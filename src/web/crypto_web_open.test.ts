import { expect } from 'chai';
import { v4 as uuidv4 } from 'uuid';
import { JWKWallet } from '../jwk_wallet';
import { readJWKFile } from '../utils/common';
import { DRIVE_KEY_ARGON2ID_V1 } from '../utils/drive_key_argon2id';
import { deriveDriveKey, generateWalletSignatureV2 } from '../utils/crypto';
import { openDriveWithSignerPassword } from './crypto_web';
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
	});
});
