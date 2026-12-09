import { expect } from 'chai';
import { RingDriveKey } from '../arfs/drive_key_ring_resolver';
import {
	DriveKeyRing,
	DriveKeyVersion,
	ORIGINAL_DRIVE_KEY_ID,
	b64u,
	sealDriveKeyRecord
} from '../arfs/drive_key_versions';
import { EntityKey } from '../types/entity_key';
import { DriveSignatureType } from '../types';
import { deriveFileKey } from '../utils/crypto';
import { ringFromRecords } from '../arfs/drive_key_ring_resolver';
import { privateEntitiesFromContents, privateFileFromRow } from './drive_state_entities';
import { DriveStateFileRow, DriveStateFolderRow, DriveStateContents } from './drive_state_reader';
import { DriveStateProtection, decodeCipherIV, openDriveState, sealDriveState } from './drive_state_envelope';
import { DriveStateRefused } from './drive_state_outcome';

/** Drive State of a drive whose password was changed: opened with the key it names, rows too. */
describe('drive state of a drive with key versions', () => {
	const driveId = '6939b9e0-cc98-42cb-bae0-5888eca78885';
	const fileId = '33333333-3333-4333-8333-333333333333';
	const k1Id = '3f0e6c1a-8d2b-4f57-9a61-0c5d7e2b4a10';
	const k2Id = 'b7a4d9e2-15c3-4e88-a0f6-92d1c3b5e7f4';
	const k0 = new DriveKeyVersion(ORIGINAL_DRIVE_KEY_ID, new Uint8Array(32).fill(1));
	const k1 = new DriveKeyVersion(k1Id, new Uint8Array(32).fill(2));
	const record = (key: DriveKeyVersion, earlier: DriveKeyVersion[]) => {
		const sealed = sealDriveKeyRecord({ driveId, key, earlier });
		return { txId: `record-${key.id}`, keyId: key.id, iv: sealed.iv, data: sealed.data };
	};
	const ring: DriveKeyRing = ringFromRecords(driveId, k1.bytes, [record(k1, [k0])]).ring;
	const ringKey = new RingDriveKey(ring, true, DriveSignatureType.v2);
	const plain = (k: DriveKeyVersion) => new EntityKey(Buffer.from(k.bytes));
	const fileKeyOf = async (k: DriveKeyVersion) => (await deriveFileKey(fileId, plain(k))).keyData;

	const protectionOf = (key: RingDriveKey | EntityKey): DriveStateProtection => ({
		kind: 'private',
		driveKey: key.keyData,
		ring: key instanceof RingDriveKey ? key.ring : undefined
	});

	describe('opening the artifact', () => {
		const sqlite = Buffer.concat([Buffer.from('SQLite format 3', 'ascii'), Buffer.from([0]), Buffer.alloc(64, 7)]);
		const seal = (key: DriveKeyVersion) =>
			sealDriveState(sqlite, { kind: 'private', driveKey: key.bytes }).then((s) => ({
				body: s.body,
				nonce: decodeCipherIV(s.cipherIV!),
				cipher: s.cipher
			}));
		const refusal = async (promise: Promise<unknown>) => {
			try {
				await promise;
			} catch (e) {
				return e;
			}
			return undefined;
		};

		it('a tagged artifact opens with the key it names', async () => {
			const s = await seal(k1);
			const out = await openDriveState(s.body, { ...s, driveKeyId: k1Id }, protectionOf(ringKey));
			expect(Buffer.from(out).equals(sqlite)).to.be.true;
		});

		it('an untagged artifact opens with the original key, not the newest', async () => {
			const original = await seal(k0);
			const out = await openDriveState(original.body, original, protectionOf(ringKey));
			expect(Buffer.from(out).equals(sqlite)).to.be.true;

			// Under the newest key but untagged: a client that doesn't know key versions. Never guessed.
			const under1 = await seal(k1);
			const e = await refusal(openDriveState(under1.body, under1, protectionOf(ringKey)));
			expect(e).to.be.instanceOf(DriveStateRefused);
			expect((e as DriveStateRefused).outcome).to.equal('decrypt-failed');
		});

		it('a tag naming a key the ring lacks is decrypt-failed', async () => {
			const s = await seal(k1);
			const e = await refusal(openDriveState(s.body, { ...s, driveKeyId: k2Id }, protectionOf(ringKey)));
			expect((e as DriveStateRefused).outcome).to.equal('decrypt-failed');
		});

		it('a key without a ring cannot open a tagged artifact, and opens an untagged one as before', async () => {
			const s = await seal(k1);
			const e = await refusal(openDriveState(s.body, { ...s, driveKeyId: k1Id }, protectionOf(plain(k1))));
			expect((e as DriveStateRefused).outcome).to.equal('decrypt-failed');

			const out = await openDriveState(s.body, s, protectionOf(plain(k1)));
			expect(Buffer.from(out).equals(sqlite)).to.be.true;
		});
	});

	describe('reading rows', () => {
		const fileRow = (customGQLTags: string | null, customJsonMetadata: string | null): DriveStateFileRow => ({
			id: fileId,
			driveId,
			name: 'a.txt',
			parentFolderId: '11111111-1111-4111-8111-111111111111',
			size: 1,
			lastModifiedDate: 1,
			dataContentType: 'text/plain',
			dataTxId: 'd'.repeat(43),
			licenseTxId: null,
			bundledIn: null,
			thumbnail: null,
			pinnedDataOwnerAddress: null,
			customJsonMetadata,
			customGQLTags,
			isHidden: false,
			dateCreated: 1,
			lastUpdated: 1,
			assignedNames: null,
			fallbackTxId: null,
			originalOwner: null,
			importSource: null,
			metadataTxId: 'm'.repeat(43)
		});
		const keyTag = (id: string) => JSON.stringify([{ name: 'Drive-Key-Id', value: id }]);

		it('a file row without a key id takes the original key, with a ring', async () => {
			const file = await privateFileFromRow(fileRow(null, null), ringKey);
			expect(file.fileKey.keyData.equals(await fileKeyOf(k0))).to.be.true;
		});

		it('a file row names its key, and the newest key is not assumed', async () => {
			const file = await privateFileFromRow(fileRow(keyTag(k1Id), null), ringKey);
			expect(file.fileKey.keyData.equals(await fileKeyOf(k1))).to.be.true;
		});

		it('a dataKey is the file key, and neither it nor the key id stays in the custom fields', async () => {
			const dataKey = b64u(await fileKeyOf(k0));
			const tags = JSON.stringify([
				{ name: 'Drive-Key-Id', value: k1Id },
				{ name: 'Custom', value: 'kept' }
			]);
			const json = JSON.stringify({ dataKey, custom: 'kept' });
			const file = await privateFileFromRow(fileRow(tags, json), ringKey);
			expect(file.fileKey.keyData.equals(await fileKeyOf(k0))).to.be.true;
			expect(file.customMetaDataJson).to.deep.equal({ custom: 'kept' });
			expect(file.customMetaDataGqlTags).to.deep.equal({ Custom: 'kept' });
		});

		it('an empty dataKey is none: the key the row names', async () => {
			const json = JSON.stringify({ dataKey: '' });
			const file = await privateFileFromRow(fileRow(keyTag(k1Id), json), ringKey);
			expect(file.fileKey.keyData.equals(await fileKeyOf(k1))).to.be.true;
		});

		it('a plain key on a drive without versions reads as before', async () => {
			const file = await privateFileFromRow(fileRow(null, JSON.stringify({ custom: 1 })), plain(k0));
			expect(file.fileKey.keyData.equals(await fileKeyOf(k0))).to.be.true;
			expect(file.driveKey.keyData.equals(Buffer.from(k0.bytes))).to.be.true;
		});

		it('a row under a key the ring lacks refuses the artifact as decrypt-failed', async () => {
			const contents = {
				folders: [] as DriveStateFolderRow[],
				files: [fileRow(keyTag(k2Id), null)]
			} as unknown as DriveStateContents;
			let error: unknown;
			try {
				await privateEntitiesFromContents(contents, ringKey);
			} catch (e) {
				error = e;
			}
			expect(error).to.be.instanceOf(DriveStateRefused);
			expect((error as DriveStateRefused).outcome).to.equal('decrypt-failed');
		});

		it('a key id on a row refuses a plain key, which cannot know it', async () => {
			let error: unknown;
			try {
				await privateFileFromRow(fileRow(keyTag(k1Id), null), plain(k1));
			} catch (e) {
				error = e;
			}
			expect((error as DriveStateRefused).outcome).to.equal('decrypt-failed');
		});
	});
});
