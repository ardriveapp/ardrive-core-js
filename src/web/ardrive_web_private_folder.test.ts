import { expect } from 'chai';
import { randomBytes } from 'crypto';
import { JWKWallet } from '../jwk_wallet';
import { EntityKey } from '../types/entity_key';
import { readJWKFile } from '../utils/common';
import { ArDriveWeb } from './ardrive_web';

/**
 * A private folder is written with the key the DAO chooses for writing (the drive's newest key once its
 * password has changed), and the owner goes with it so the DAO can check that key before anything is sent.
 */
describe('ArDriveWeb createPrivateFolder', () => {
	const driveId = '3c3bc0e4-39d2-4c3f-8a6a-0d3f6f1c5d6a';
	const parentFolderId = '6b0e1a3e-3a1b-4c5d-9e8f-7a6b5c4d3e2f';

	it('writes with the key the DAO chose for writing, and passes the owner to both DAO calls', async () => {
		const wallet = readJWKFile('./test_wallet.json') as JWKWallet;
		const arDrive = new ArDriveWeb({ wallet: wallet as never });
		const givenKey = new EntityKey(randomBytes(32));
		const writingKey = new EntityKey(randomBytes(32));

		const calls: { forWriting?: unknown[]; create?: Record<string, unknown> } = {};
		const dao = (arDrive as unknown as { arFsDao: Record<string, unknown> }).arFsDao;
		dao.driveKeyForWriting = async (...args: unknown[]) => {
			calls.forWriting = args;
			return writingKey;
		};
		dao.createPrivateFolder = async (params: Record<string, unknown>) => {
			calls.create = params;
			return { folderId: 'folder-id', metaDataTxId: 'metadata-tx-id' };
		};

		const result = await arDrive.createPrivateFolder({
			driveId,
			parentFolderId,
			folderName: 'secrets',
			driveKey: givenKey
		});

		const owner = `${await wallet.getAddress()}`;
		expect(result).to.deep.equal({ folderId: 'folder-id', metaDataTxId: 'metadata-tx-id' });
		expect(`${calls.forWriting?.[0]}`).to.equal(driveId);
		expect(calls.forWriting?.[1]).to.equal(givenKey);
		expect(`${calls.forWriting?.[2]}`).to.equal(owner);

		expect(`${calls.create?.owner}`).to.equal(owner);
		expect(`${calls.create?.driveId}`).to.equal(driveId);
		expect(`${calls.create?.parentFolderId}`).to.equal(parentFolderId);
		const folderData = calls.create?.folderData as { driveKey: EntityKey };
		expect(folderData.driveKey).to.equal(writingKey);
	});
});
