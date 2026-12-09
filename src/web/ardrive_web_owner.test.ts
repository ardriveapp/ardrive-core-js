import { expect } from 'chai';
import { JWKWallet } from '../jwk_wallet';
import { readJWKFile } from '../utils/common';
import { ArDriveWeb } from './ardrive_web';

describe('ArDriveWeb owner address', () => {
	it("is the signer's wallet address", async () => {
		const wallet = readJWKFile('./test_wallet.json') as JWKWallet;
		const arDrive = new ArDriveWeb({ wallet: wallet as never });
		const owner = await (arDrive as unknown as { getOwnerAddress(): Promise<unknown> }).getOwnerAddress();
		expect(`${owner}`).to.equal(`${await wallet.getAddress()}`);
	});
});
