import { expect } from 'chai';
import { restore, stub } from 'sinon';
import { fakeArweave } from '../../tests/stubs';
import { DriveSignatureType, GQLNodeInterface, GQLTransactionsResultInterface } from '../types';
import { EntityKey, VersionedDriveKey } from '../types/entity_key';
import { gatewayUrlForArweave } from '../utils/common';
import { deriveFileKey, fileEncrypt } from '../utils/crypto';
import { GatewayAPI } from '../utils/gateway_api';
import { ArFSPrivateFileBuilder } from './arfs_builders/arfs_file_builders';
import {
	DataKeyMismatchError,
	DriveKeyNotHeldError,
	DriveKeyOutdatedError,
	DriveKeyRecordsUnreadError,
	RingDriveKey,
	WRITE_RECORDS_MAX_AGE_MS,
	checkDataKey,
	clearDriveKeyRingCache,
	driveKeyForWriting,
	ringFromRecords
} from './drive_key_ring_resolver';
import { DriveKeyVersion, ORIGINAL_DRIVE_KEY_ID, b64u, sealDriveKeyRecord } from './drive_key_versions';

/**
 * A drive whose password was changed once: the original key K0, then K1, whose record lists K0.
 * Callers pass one key, as before; what each key reads and may write follows ArweaveFS.md,
 * "Drive key versions".
 */
describe('drive key rings', () => {
	const driveId = '6939b9e0-cc98-42cb-bae0-5888eca78885';
	const owner = 'drive-owner-address-000000000000000000000000';
	const k1Id = '3f0e6c1a-8d2b-4f57-9a61-0c5d7e2b4a10';
	const k2Id = 'b7a4d9e2-15c3-4e88-a0f6-92d1c3b5e7f4';
	const k0 = new DriveKeyVersion(ORIGINAL_DRIVE_KEY_ID, new Uint8Array(32).fill(1));
	const k1 = new DriveKeyVersion(k1Id, new Uint8Array(32).fill(2));
	const k2 = new DriveKeyVersion(k2Id, new Uint8Array(32).fill(3));
	const asDriveKey = (k: DriveKeyVersion) => new VersionedDriveKey(Buffer.from(k.bytes), DriveSignatureType.v2);

	const record = (key: DriveKeyVersion, earlier: DriveKeyVersion[]) => {
		const sealed = sealDriveKeyRecord({ driveId, key, earlier });
		return { txId: `record-${key.id}`, keyId: key.id, iv: sealed.iv, data: sealed.data };
	};
	const r1 = record(k1, [k0]);
	const r2 = record(k2, [k0, k1]);

	describe('from records', () => {
		it('the newest key opens its record and holds every key', () => {
			const { ring, whole, outdated } = ringFromRecords(driveId, k2.bytes, [r1, r2]);
			expect(ring.keys.map((k) => k.id)).to.deep.equal([ORIGINAL_DRIVE_KEY_ID, k1Id, k2Id]);
			expect(ring.current.id).to.equal(k2Id);
			expect(whole).to.be.true;
			expect(outdated).to.be.false;
		});

		it('a key between changes holds the keys before it, and is not whole', () => {
			const { ring, whole } = ringFromRecords(driveId, k1.bytes, [r1, r2]);
			expect(ring.current.id).to.equal(k1Id);
			expect(whole).to.be.false;
		});

		it('the original key of a changed drive is outdated', () => {
			const { ring, whole, outdated } = ringFromRecords(driveId, k0.bytes, [r1, r2]);
			expect(ring.keys).to.have.length(1);
			expect(whole).to.be.false;
			expect(outdated).to.be.true;
		});

		it('a drive with no records is its one key', () => {
			const { ring, whole, outdated } = ringFromRecords(driveId, k0.bytes, []);
			expect(ring.hasVersions).to.be.false;
			expect(whole).to.be.true;
			expect(outdated).to.be.false;
		});
	});

	describe('reading and writing', () => {
		let gatewayApi: GatewayAPI;
		let gqlRequest: sinon.SinonStub;
		const entityData = new Map<string, Buffer>();

		const recordNodes: GQLTransactionsResultInterface = {
			pageInfo: { hasNextPage: false },
			edges: [r1, r2].map((r) => ({
				cursor: r.txId,
				node: {
					id: r.txId,
					owner: { address: owner },
					tags: [
						{ name: 'Entity-Type', value: 'drive-key' },
						{ name: 'Cipher', value: 'AES256-GCM' },
						{ name: 'Drive-Id', value: driveId },
						{ name: 'Drive-Key-Id', value: r.keyId },
						{ name: 'Cipher-IV', value: Buffer.from(r.iv).toString('base64') }
					]
				} as GQLNodeInterface
			}))
		};

		/** A private file's metadata written under `key`, optionally carrying another key's file key as `dataKey`. */
		async function fileNode(
			name: string,
			key: DriveKeyVersion,
			dataUnder?: DriveKeyVersion
		): Promise<GQLNodeInterface> {
			const fileId = `${Buffer.from(name).toString('hex').padEnd(8, '0').slice(0, 8)}-0000-4000-8000-000000000000`;
			const json: Record<string, unknown> = {
				name,
				size: 1,
				lastModifiedDate: 1,
				dataTxId: 'd'.repeat(43),
				dataContentType: 'text/plain'
			};
			if (dataUnder) {
				json.dataKey = b64u((await deriveFileKey(fileId, asDriveKey(dataUnder))).keyData);
			}
			const fileKey = await deriveFileKey(fileId, asDriveKey(key));
			const sealed = await fileEncrypt(fileKey, Buffer.from(JSON.stringify(json)));
			const id = `meta-${name}`.padEnd(43, '0');
			entityData.set(id, sealed.data);
			return {
				id,
				owner: { address: owner },
				tags: [
					{ name: 'App-Name', value: 'ArDrive-Web' },
					{ name: 'ArFS', value: '0.15' },
					{ name: 'Content-Type', value: 'application/octet-stream' },
					{ name: 'Drive-Id', value: driveId },
					{ name: 'Entity-Type', value: 'file' },
					{ name: 'File-Id', value: fileId },
					{ name: 'Parent-Folder-Id', value: '11111111-1111-4111-8111-111111111111' },
					{ name: 'Unix-Time', value: '1700000000' },
					{ name: 'Cipher', value: sealed.cipher },
					{ name: 'Cipher-IV', value: sealed.cipherIV },
					...(key.tagValue ? [{ name: 'Drive-Key-Id', value: key.tagValue }] : [])
				]
			} as GQLNodeInterface;
		}

		async function read(node: GQLNodeInterface, key: DriveKeyVersion) {
			const builder = ArFSPrivateFileBuilder.fromArweaveNode(node, gatewayApi, asDriveKey(key));
			stub(builder, 'getDataForTxID').callsFake(async (txId) => entityData.get(`${txId}`)!);
			return builder.build(node);
		}

		beforeEach(() => {
			clearDriveKeyRingCache();
			gatewayApi = new GatewayAPI({
				gatewayUrl: gatewayUrlForArweave(fakeArweave),
				maxRetriesPerRequest: 1,
				initialErrorDelayMS: 1
			});
			gqlRequest = stub(gatewayApi, 'gqlRequest').resolves(recordNodes);
			stub(gatewayApi, 'getTxData').callsFake(async (txId) =>
				Buffer.from([r1, r2].find((r) => r.txId === `${txId}`)!.data)
			);
			stub(gatewayApi, 'getTxDataBounded').callsFake(async (txId) =>
				Buffer.from([r1, r2].find((r) => r.txId === `${txId}`)!.data)
			);
		});
		afterEach(() => restore());

		// AES256-CTR data has no tag of its own: a wrong key opens it to garbage. The data's Drive-Key-Id
		// must name the key its file key came from.
		describe('large data', () => {
			const fileId = 'abcdef01-0000-4000-8000-000000000000';
			const fileKeyOf = (k: DriveKeyVersion) => deriveFileKey(fileId, asDriveKey(k));
			const check = async (given: DriveKeyVersion, under: DriveKeyVersion, tag?: string, cipher = 'AES256-CTR') =>
				checkDataKey({
					gatewayApi,
					driveId,
					owner,
					driveKey: asDriveKey(given),
					fileId,
					fileKey: await fileKeyOf(under),
					dataTxId: 'data-tx',
					cipher,
					dataKeyIdTag: tag
				});
			const rejection = (p: Promise<unknown>) =>
				p.then(
					() => expect.fail('expected a rejection'),
					(e) => e
				);

			it('a drive never changed opens with its one key', async () => {
				gqlRequest.resolves({ pageInfo: { hasNextPage: false }, edges: [] });
				await check(k0, k0);
			});

			it('untagged data is under the original key, even when the key given made the file key', async () => {
				expect(await rejection(check(k2, k2))).to.be.instanceOf(DataKeyMismatchError);
			});

			it('data tagged with the key its file key came from opens, from any key on the ring', async () => {
				await check(k2, k1, k1Id);
				await check(k2, k0);
				await check(k1, k0);
			});

			it('data tagged with another key is refused', async () => {
				expect(await rejection(check(k2, k0, k1Id))).to.be.instanceOf(DataKeyMismatchError);
			});

			it('untagged data, which is under the original key, is refused with a newer file key', async () => {
				expect(await rejection(check(k2, k1))).to.be.instanceOf(DataKeyMismatchError);
			});

			it('data tagged with a key the ring lacks is refused', async () => {
				expect(await rejection(check(k1, k2, k2Id))).to.be.instanceOf(DriveKeyNotHeldError);
			});

			it('records read before the gateway had them all are read again before a refusal', async () => {
				gqlRequest.resolves({ pageInfo: { hasNextPage: false }, edges: [] });
				expect(await rejection(check(k2, k0))).to.be.instanceOf(DataKeyMismatchError);

				gqlRequest.resolves(recordNodes);
				await check(k2, k0);
			});

			it('a ring resolved before the records were indexed is read again before a refusal', async () => {
				gqlRequest.resolves({ pageInfo: { hasNextPage: false }, edges: [] });
				const early = new RingDriveKey(ringFromRecords(driveId, k2.bytes, []).ring, true);

				gqlRequest.resolves(recordNodes);
				await checkDataKey({
					gatewayApi,
					driveId,
					owner,
					driveKey: early,
					fileId,
					fileKey: await fileKeyOf(k0),
					dataTxId: 'data-tx',
					cipher: 'AES256-CTR'
				});
			});

			it('a gateway showing fewer records than a ring knows never relabels its newest key', async () => {
				const known = new RingDriveKey(ringFromRecords(driveId, k2.bytes, [r1, r2]).ring, true);
				// A plain K2 whose versioned ring is cached, then a gateway that shows no records
				await check(k2, k0);
				gqlRequest.resolves({ pageInfo: { hasNextPage: false }, edges: [] });
				for (const driveKey of [known, asDriveKey(k2), asDriveKey(k2)]) {
					const error = await rejection(
						checkDataKey({
							gatewayApi,
							driveId,
							owner,
							driveKey,
							fileId,
							// Untagged data is under K0: a file key from K2 opens it to garbage
							fileKey: await fileKeyOf(k2),
							dataTxId: 'data-tx',
							cipher: 'AES256-CTR'
						})
					);
					expect(error).to.be.instanceOf(DataKeyMismatchError);
				}
			});

			it('GCM data checks itself', async () => {
				await check(k2, k0, k1Id, 'AES256-GCM');
				expect(gqlRequest.callCount).to.equal(0);
			});
		});

		it('the newest key reads what was written before the change and after it', async () => {
			const before = await read(await fileNode('before', k0), k1);
			const after = await read(await fileNode('after', k1), k1);
			expect(before.name).to.equal('before');
			expect(after.name).to.equal('after');
			// The records were read once for the drive.
			expect(gqlRequest.callCount).to.equal(1);
		});

		it('the tag is a hint: an entity without one still opens with any key on the ring', async () => {
			const node = await fileNode('untagged', k1);
			node.tags = node.tags.filter((t) => t.name !== 'Drive-Key-Id');
			expect((await read(node, k2)).name).to.equal('untagged');
		});

		it("a file whose metadata is newer than its data downloads with the data's key", async () => {
			const node = await fileNode('renamed', k1, k0);
			const file = await read(node, k1);
			const fileId = node.tags.find((t) => t.name === 'File-Id')!.value;
			expect(file.fileKey.keyData.equals((await deriveFileKey(fileId, asDriveKey(k0))).keyData)).to.be.true;
			expect(file).to.not.have.nested.property('customMetaData.metaDataJson.dataKey');
		});

		it('an unchanged drive costs no extra request', async () => {
			gqlRequest.resolves({ pageInfo: { hasNextPage: false }, edges: [] });
			await read(await fileNode('plain', k0), k0);
			expect(gqlRequest.callCount).to.equal(0);
		});

		it('the original key reads what it wrote, and is told what it cannot read', async () => {
			expect((await read(await fileNode('before', k0), k0)).name).to.equal('before');
			let error: unknown;
			try {
				await read(await fileNode('after', k1), k0);
			} catch (e) {
				error = e;
			}
			expect(error).to.be.instanceOf(DriveKeyNotHeldError);
			expect((error as Error).message).to.include(k1Id);
		});

		it('writes take the newest key, carrying the ring, and refuse an earlier one', async () => {
			const writing = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k2) });
			expect(writing).to.be.instanceOf(RingDriveKey);
			expect(writing.ring.current.id).to.equal(k2Id);
			expect(writing.keyData.equals(Buffer.from(k2.bytes))).to.be.true;

			// A key between the two changes reads, but is not the newest.
			let between: unknown;
			try {
				await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k1) });
			} catch (e) {
				between = e;
			}
			expect(between).to.be.instanceOf(DriveKeyOutdatedError);

			let error: unknown;
			try {
				await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
			} catch (e) {
				error = e;
			}
			expect(error).to.be.instanceOf(DriveKeyOutdatedError);
		});

		// The drive entity is rewritten under the new key when the password changes. A gateway that
		// indexed that but not the records must not lead to a write under an older key.
		describe('records a gateway has not indexed yet', () => {
			const driveEntity = (keyId?: string): GQLTransactionsResultInterface => ({
				pageInfo: { hasNextPage: false },
				edges: [
					{
						cursor: 'd',
						node: {
							id: 'drive-tx',
							tags: [
								{ name: 'Entity-Type', value: 'drive' },
								...(keyId ? [{ name: 'Drive-Key-Id', value: keyId }] : [])
							]
						} as GQLNodeInterface
					}
				]
			});
			const none: GQLTransactionsResultInterface = { pageInfo: { hasNextPage: false }, edges: [] };
			const gatewayHas = (records: GQLTransactionsResultInterface, drive: GQLTransactionsResultInterface) =>
				gqlRequest.callsFake(async (q: { query: string }) =>
					q.query.includes('"drive-key"') ? records : drive
				);

			it('a write is refused, and goes through once the records are read', async () => {
				gatewayHas(none, driveEntity(k2Id));
				const error = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k2) }).then(
					() => undefined,
					(e) => e
				);
				expect(error).to.be.instanceOf(DriveKeyRecordsUnreadError);

				gatewayHas(recordNodes, driveEntity(k2Id));
				const writing = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k2) });
				expect(writing.ring.current.id).to.equal(k2Id);
			});

			it('a write over a minute after the last check reads the records again', async () => {
				const onlyK1 = { ...recordNodes, edges: recordNodes.edges.slice(0, 1) };
				gatewayHas(onlyK1, driveEntity(k1Id));
				const writing = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k1) });
				expect(writing.ring.current.id).to.equal(k1Id);

				// Another device changes the password again
				gatewayHas(recordNodes, driveEntity(k2Id));
				const now = Date.now();
				stub(Date, 'now').returns(now + WRITE_RECORDS_MAX_AGE_MS + 1);
				for (const driveKey of [asDriveKey(k1), writing]) {
					const error = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey }).then(
						() => undefined,
						(e) => e
					);
					expect(error).to.be.instanceOf(DriveKeyOutdatedError);
				}
			});

			it('a ring known not whole stays refused when a lagging gateway shows less', async () => {
				const onlyK1 = { ...recordNodes, edges: recordNodes.edges.slice(0, 1) };
				gatewayHas(onlyK1, driveEntity(k1Id));
				const partial = new RingDriveKey(ringFromRecords(driveId, k1.bytes, [r1, r2]).ring, false);
				const error = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: partial }).then(
					() => undefined,
					(e) => e
				);
				expect(error).to.be.instanceOf(DriveKeyOutdatedError);
			});

			it('a ring a password between two changes opened is not written with', async () => {
				gatewayHas(recordNodes, driveEntity(k2Id));
				const partial = new RingDriveKey(ringFromRecords(driveId, k1.bytes, [r1, r2]).ring, false);
				const error = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: partial }).then(
					() => undefined,
					(e) => e
				);
				expect(error).to.be.instanceOf(DriveKeyOutdatedError);
			});

			it('the newest revision in the newest block is the one checked', async () => {
				const onlyK1 = { ...recordNodes, edges: recordNodes.edges.slice(0, 1) };
				const revision = (id: string, keyId: string, unixTime: number) => ({
					cursor: id,
					node: {
						id,
						block: { height: 5 },
						tags: [
							{ name: 'Entity-Type', value: 'drive' },
							{ name: 'Unix-Time', value: `${unixTime}` },
							{ name: 'Drive-Key-Id', value: keyId }
						]
					} as GQLNodeInterface
				});
				// The gateway lists K1's revision first, though K2's is later in the same block
				gatewayHas(onlyK1, {
					pageInfo: { hasNextPage: false },
					edges: [revision('drive-k1', k1Id, 100), revision('drive-k2', k2Id, 200)]
				});
				const error = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k1) }).then(
					() => undefined,
					(e) => e
				);
				expect(error).to.be.instanceOf(DriveKeyRecordsUnreadError);
			});

			it('a drive never changed writes as before', async () => {
				gatewayHas(none, driveEntity());
				const writing = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
				expect(writing.ring.hasVersions).to.be.false;
			});
		});

		it('a key given as a plain EntityKey still opens the ring', async () => {
			const node = await fileNode('before', k0);
			const builder = ArFSPrivateFileBuilder.fromArweaveNode(
				node,
				gatewayApi,
				new EntityKey(Buffer.from(k1.bytes))
			);
			stub(builder, 'getDataForTxID').callsFake(async (txId) => entityData.get(`${txId}`)!);
			expect((await builder.build(node)).name).to.equal('before');
		});
	});
});
