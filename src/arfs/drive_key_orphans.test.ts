import { expect } from 'chai';
import { SinonStub, restore, stub } from 'sinon';
import { DriveSignatureType, GQLNodeInterface, GQLTransactionsResultInterface } from '../types';
import { VersionedDriveKey } from '../types/entity_key';
import { CIPHER_AES_256_CTR, deriveFileKey } from '../utils/crypto';
import { GatewayAPI } from '../utils/gateway_api';
import {
	DriveKeyOutdatedError,
	DriveKeyRecordTx,
	ORPHANED_RECORD_MIN_AGE_MS,
	checkDataKey,
	clearDriveKeyRingCache,
	driveKeyForReading,
	driveKeyForWriting,
	withoutOrphanedRecords
} from './drive_key_ring_resolver';
import { DriveKeyVersion, ORIGINAL_DRIVE_KEY_ID, sealDriveKeyRecord } from './drive_key_versions';

/**
 * ArweaveFS.md, "Orphaned records": a client that gives up a password change leaves its drive-key record
 * behind, under a key nothing was written with. A reader leaves it out once it is over an hour old and no
 * drive entity the owner posted names its key; until then, or when the chain can't be asked, it counts.
 */
describe('orphaned drive-key records', () => {
	const driveId = '6939b9e0-cc98-42cb-bae0-5888eca78885';
	const owner = 'drive-owner-address-000000000000000000000000';
	const k1Id = '3f0e6c1a-8d2b-4f57-9a61-0c5d7e2b4a10';
	const lostId = 'b7a4d9e2-15c3-4e88-a0f6-92d1c3b5e7f4';
	const k0 = new DriveKeyVersion(ORIGINAL_DRIVE_KEY_ID, new Uint8Array(32).fill(1));
	const k1 = new DriveKeyVersion(k1Id, new Uint8Array(32).fill(2));
	// The key of the change another client gave up: it was never written with
	const lost = new DriveKeyVersion(lostId, new Uint8Array(32).fill(3));
	const asDriveKey = (k: DriveKeyVersion) => new VersionedDriveKey(Buffer.from(k.bytes), DriveSignatureType.v2);

	const now = 1_800_000_000_000;
	const hoursAgo = (h: number) => now - h * 60 * 60 * 1000;

	function record(key: DriveKeyVersion, earlier: DriveKeyVersion[], minedAtMs?: number, txId?: string) {
		const sealed = sealDriveKeyRecord({ driveId, key, earlier });
		return {
			txId: txId ?? `record-${key.id}`,
			keyId: key.id,
			keyIdTag: key.id,
			iv: sealed.iv,
			data: sealed.data,
			minedAtMs
		};
	}

	let gatewayApi: GatewayAPI;
	let gqlRequest: SinonStub;
	/** The key ids a drive entity the owner posted names. */
	let namedByDriveEntities: string[];
	/** Whether the drive-entity query fails, as a gateway that is down. */
	let driveQueryFails: boolean;
	/** Called on each drive-entity query, before it is answered. */
	let onDriveQuery: () => void;
	let bodies = new Map<string, Buffer>();

	const page = (nodes: GQLNodeInterface[]): GQLTransactionsResultInterface => ({
		pageInfo: { hasNextPage: false },
		edges: nodes.map((node) => ({ cursor: node.id, node }))
	});

	/** The gateway: lists `records` for a drive-key query, and answers a drive-entity query by key id. */
	function gatewayHas(records: DriveKeyRecordTx[]) {
		gqlRequest.callsFake(async ({ query }: { query: string }) => {
			if (query.includes('"drive-key"')) {
				return page(
					records.map(
						(r) =>
							({
								id: r.txId,
								owner: { address: owner },
								block: r.minedAtMs === undefined ? null : { height: 1, timestamp: r.minedAtMs / 1000 },
								tags: [
									{ name: 'Entity-Type', value: 'drive-key' },
									{ name: 'Cipher', value: 'AES256-GCM' },
									{ name: 'Drive-Id', value: driveId },
									{ name: 'Drive-Key-Id', value: r.keyIdTag ?? r.keyId },
									{ name: 'Cipher-IV', value: Buffer.from(r.iv).toString('base64') }
								]
							}) as unknown as GQLNodeInterface
					)
				);
			}
			onDriveQuery();
			if (driveQueryFails) throw new Error('gateway down');
			const named = namedByDriveEntities.filter((id) => query.includes(`"${id}"`));
			return page(
				named.map(
					(id) =>
						({
							id: `drive-${id}`,
							tags: [
								{ name: 'Entity-Type', value: 'drive' },
								{ name: 'Drive-Key-Id', value: id }
							]
						}) as GQLNodeInterface
				)
			);
		});
		bodies = new Map(records.map((r) => [r.txId, Buffer.from(r.data)]));
	}

	beforeEach(() => {
		clearDriveKeyRingCache();
		namedByDriveEntities = [];
		driveQueryFails = false;
		onDriveQuery = () => undefined;
		gatewayApi = new GatewayAPI({ gatewayUrl: new URL('http://localhost:1'), maxRetriesPerRequest: 1 });
		gqlRequest = stub(gatewayApi, 'gqlRequest');
		stub(gatewayApi, 'getTxDataBounded').callsFake(async (id) => bodies.get(`${id}`)!);
		gatewayHas([]);
	});
	afterEach(() => restore());

	const kept = async (records: DriveKeyRecordTx[], held: (id: string) => boolean = () => false) =>
		(await withoutOrphanedRecords({ gatewayApi, driveId, owner, records, held, now })).map((r) => r.txId);

	describe('withoutOrphanedRecords', () => {
		it('leaves out a record over an hour old whose key no drive entity names', async () => {
			expect(await kept([record(lost, [k0], hoursAgo(2))])).to.deep.equal([]);
		});

		it('keeps one whose key a drive entity names: a finished change', async () => {
			namedByDriveEntities = [lostId];
			expect(await kept([record(lost, [k0], hoursAgo(2))])).to.deep.equal([`record-${lostId}`]);
		});

		it('keeps one mined within the hour: a change still in progress', async () => {
			expect(await kept([record(lost, [k0], hoursAgo(0.5))])).to.deep.equal([`record-${lostId}`]);
			expect(gqlRequest.called).to.be.false;
		});

		it('counts the hour exactly: one mined an hour ago to the millisecond still counts', async () => {
			const atTheHour = record(lost, [k0], now - ORPHANED_RECORD_MIN_AGE_MS);
			expect(await kept([atTheHour])).to.deep.equal([`record-${lostId}`]);
			const pastIt = record(lost, [k0], now - ORPHANED_RECORD_MIN_AGE_MS - 1);
			expect(await kept([pastIt])).to.deep.equal([]);
		});

		it('keeps a pending one', async () => {
			expect(await kept([record(lost, [k0], undefined)])).to.deep.equal([`record-${lostId}`]);
		});

		it('keeps every record of a key while any of them is young', async () => {
			const old = record(lost, [k0], hoursAgo(5), 'old-repost');
			const young = record(lost, [k0], hoursAgo(0.1), 'young-repost');
			expect(await kept([old, young])).to.deep.equal(['old-repost', 'young-repost']);
		});

		it('keeps one whose key the caller holds, without asking the chain', async () => {
			expect(await kept([record(lost, [k0], hoursAgo(2))], (id) => id === lostId)).to.deep.equal([
				`record-${lostId}`
			]);
			expect(gqlRequest.called).to.be.false;
		});

		it('keeps everything when the chain can’t be asked', async () => {
			gqlRequest.rejects(new Error('gateway down'));
			const records = [record(lost, [k0], hoursAgo(2)), record(k1, [k0], hoursAgo(3))];
			expect(await kept(records)).to.deep.equal(records.map((r) => r.txId));
		});

		it('asks for the key id and drive id in every case they may be posted in', async () => {
			const upper = { ...record(lost, [k0], hoursAgo(2)), keyIdTag: lostId.toUpperCase() };
			await kept([upper]);
			const { query } = gqlRequest.firstCall.args[0] as { query: string };
			for (const v of [lostId, lostId.toUpperCase(), driveId, driveId.toUpperCase()]) {
				expect(query).to.include(`"${v}"`);
			}
			expect(query).to.include(`owners: ["${owner}"]`);
			expect(query).to.include('"drive"');
		});

		it('asks so that an answer with errors beside it counts as unknown, not absent', async () => {
			await kept([record(lost, [k0], hoursAgo(2))]);
			expect(gqlRequest.firstCall.args[1]).to.deep.equal({ failOnErrors: true });
		});

		it('keeps one whose key a drive entity the caller read names, without asking the chain', async () => {
			const records = [record(lost, [k0], hoursAgo(2))];
			const left = await withoutOrphanedRecords({
				gatewayApi,
				driveId,
				owner,
				records,
				held: () => false,
				inUse: [undefined, lostId.toUpperCase()],
				now
			});
			expect(left).to.deep.equal(records);
			expect(gqlRequest.called).to.be.false;
		});

		it('a drive entity naming the key in capitals still keeps it', async () => {
			gqlRequest.resolves(
				page([
					{
						id: 'drive-tx',
						tags: [{ name: 'Drive-Key-Id', value: lostId.toUpperCase() }]
					} as GQLNodeInterface
				])
			);
			expect(await kept([record(lost, [k0], hoursAgo(2))])).to.deep.equal([`record-${lostId}`]);
		});
	});

	describe('reading and writing a drive', () => {
		let clock: number;
		beforeEach(() => {
			clock = now;
			stub(Date, 'now').callsFake(() => clock);
		});
		const refusal = (p: Promise<unknown>) =>
			p.then(
				() => undefined,
				(e) => e
			);

		it('the original key writes a drive whose only change was given up', async () => {
			gatewayHas([record(lost, [k0], hoursAgo(2))]);
			const writing = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
			expect(writing.ring.current.id).to.equal(ORIGINAL_DRIVE_KEY_ID);
			expect(writing.whole).to.be.true;
		});

		it('but not while the change may still be in progress', async () => {
			gatewayHas([record(lost, [k0], hoursAgo(0.5))]);
			const error = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) }).then(
				() => undefined,
				(e) => e
			);
			expect(error).to.be.instanceOf(DriveKeyOutdatedError);
		});

		it('the newest key writes beside a change given up after it', async () => {
			namedByDriveEntities = [k1Id];
			gatewayHas([record(k1, [k0], hoursAgo(3)), record(lost, [k0, k1], hoursAgo(2))]);
			const reading = await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k1) });
			expect(reading.whole).to.be.true;
			expect(reading.unopenedTxIds).to.deep.equal([]);
			const writing = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k1) });
			expect(writing.ring.current.id).to.equal(k1Id);
		});

		it('a finished change still makes an older key outdated', async () => {
			namedByDriveEntities = [k1Id];
			gatewayHas([record(k1, [k0], hoursAgo(3)), record(lost, [k0, k1], hoursAgo(2))]);
			const error = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) }).then(
				() => undefined,
				(e) => e
			);
			expect(error).to.be.instanceOf(DriveKeyOutdatedError);
			expect((error as DriveKeyOutdatedError).unopenedTxIds).to.deep.equal([`record-${k1Id}`]);
		});

		it('a later read checks again: a record that comes of age is left out', async () => {
			gatewayHas([record(lost, [k0], hoursAgo(0.5))]);
			expect((await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) })).whole).to.be
				.false;
			clock += ORPHANED_RECORD_MIN_AGE_MS;
			expect((await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) })).whole).to.be
				.true;
		});

		it('a failed check is not kept: once the gateway answers, the record is left out', async () => {
			gatewayHas([record(lost, [k0], hoursAgo(2))]);
			driveQueryFails = true;
			expect((await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) })).whole).to.be
				.false;
			driveQueryFails = false;
			clock += 61_000;
			expect((await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) })).whole).to.be
				.true;
		});

		const isListing = (c: { args: unknown[] }) => (c.args[0] as { query: string }).query.includes('"drive-key"');
		const isNewestLookup = (c: { args: unknown[] }) => {
			const { query } = c.args[0] as { query: string };
			return !query.includes('"drive-key"') && !query.includes('"Drive-Key-Id"');
		};

		it('lists the records taking no partial answer: a page with errors may leave a record out', async () => {
			gatewayHas([record(lost, [k0], hoursAgo(2))]);
			await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
			const listings = gqlRequest.getCalls().filter(isListing);
			expect(listings).to.not.be.empty;
			for (const c of listings) expect(c.args[1]).to.deep.equal({ failOnErrors: true });
		});

		it('a write a record found to be an orphan let through asks the newest drive entity afresh', async () => {
			gatewayHas([record(lost, [k0], hoursAgo(2))]);
			await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
			await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
			const lookups = gqlRequest.getCalls().filter(isNewestLookup);
			expect(lookups).to.have.length(2);
			for (const c of lookups) expect(c.args[1]).to.deep.equal({ failOnErrors: true });
		});

		it('a drive with no records reuses its newest-entity check within the minute, as before', async () => {
			await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
			await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
			expect(gqlRequest.getCalls().filter(isNewestLookup)).to.have.length(1);
		});

		it('what one gateway showed is never taken for what another would', async () => {
			const other = new GatewayAPI({ gatewayUrl: new URL('http://localhost:2'), maxRetriesPerRequest: 1 });
			stub(other, 'gqlRequest').callsFake((...args) => gqlRequest(...args));
			stub(other, 'getTxDataBounded').callsFake(async (id) => bodies.get(`${id}`)!);
			const read = (g: GatewayAPI) =>
				driveKeyForReading({ gatewayApi: g, driveId, owner, driveKey: asDriveKey(k0) });
			expect((await read(gatewayApi)).whole).to.be.true;
			gatewayHas([record(lost, [k0], hoursAgo(0.5))]);
			// The first gateway's read stands for it; the second is asked
			expect((await read(gatewayApi)).whole).to.be.true;
			expect((await read(other)).whole).to.be.false;
		});

		it('a ring read again for large data leaves orphans out too', async () => {
			const fileId = 'abcdef01-0000-4000-8000-000000000000';
			// Read while the drive showed no records: the key given is taken for the original
			await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k1) });
			namedByDriveEntities = [k1Id];
			gatewayHas([record(k1, [k0], hoursAgo(3)), record(lost, [k0, k1], hoursAgo(2))]);
			await checkDataKey({
				gatewayApi,
				driveId,
				owner,
				driveKey: asDriveKey(k1),
				fileId,
				fileKey: await deriveFileKey(fileId, asDriveKey(k1)),
				dataTxId: 'data-tx',
				cipher: CIPHER_AES_256_CTR,
				dataKeyIdTag: k1Id
			});
			const reading = await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k1) });
			expect(reading.whole).to.be.true;
			expect(reading.ring.current.id).to.equal(k1Id);
		});

		describe('a key read after the change was given up', () => {
			let reading: Awaited<ReturnType<typeof driveKeyForReading>>;
			beforeEach(async () => {
				gatewayHas([record(lost, [k0], hoursAgo(2))]);
				reading = await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
				expect(reading.whole).to.be.true;
				expect(reading.orphanedTxIds).to.deep.equal([`record-${lostId}`]);
				clock += 61_000;
			});

			it('writes while the record is listed still and found to be an orphan', async () => {
				const writing = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: reading });
				expect(writing.ring.current.id).to.equal(ORIGINAL_DRIVE_KEY_ID);
				expect(writing.orphanedTxIds).to.deep.equal([`record-${lostId}`]);
			});

			it('is refused when a gateway no longer lists the record', async () => {
				gatewayHas([]);
				const error = await refusal(driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: reading }));
				expect(error).to.be.instanceOf(DriveKeyOutdatedError);
				expect((error as DriveKeyOutdatedError).unopenedTxIds).to.deep.equal([`record-${lostId}`]);
			});

			it('is refused when a gateway stops listing the record right after a write, in the same millisecond', async () => {
				await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: reading });
				gatewayHas([]);
				const error = await refusal(driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: reading }));
				expect(error).to.be.instanceOf(DriveKeyOutdatedError);
			});

			it('a plain key reads the listing again before orphans from the last minute let it write', async () => {
				const listings = () =>
					gqlRequest.getCalls().filter((c) => (c.args[0] as { query: string }).query.includes('"drive-key"'))
						.length;
				await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
				const before = listings();
				clock += 1_000;
				await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
				expect(listings() - before).to.equal(1);
			});

			it('a plain key is refused when the gateway stops listing orphans it was let through by a minute ago', async () => {
				await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
				gatewayHas([]);
				clock += 1_000;
				const error = await refusal(
					driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) })
				);
				expect(error).to.be.instanceOf(DriveKeyOutdatedError);
				expect((error as DriveKeyOutdatedError).unopenedTxIds).to.deep.equal([`record-${lostId}`]);
				// The refused write's own listing doesn't let a retry through, nor does one read after the minute
				expect(
					await refusal(driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) }))
				).to.be.instanceOf(DriveKeyOutdatedError);
				clock += 61_000;
				expect(
					await refusal(driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) }))
				).to.be.instanceOf(DriveKeyOutdatedError);
				// Until the user names it to ignore
				const ignoredRecords = new Set([`record-${lostId}`]);
				const writing = await driveKeyForWriting({
					gatewayApi,
					driveId,
					owner,
					driveKey: asDriveKey(k0),
					ignoredRecords
				});
				expect(writing.ring.current.id).to.equal(ORIGINAL_DRIVE_KEY_ID);
			});

			it('a write naming the drive in capitals is refused too', async () => {
				await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
				gatewayHas([]);
				const error = await refusal(
					driveKeyForWriting({ gatewayApi, driveId: driveId.toUpperCase(), owner, driveKey: asDriveKey(k0) })
				);
				expect(error).to.be.instanceOf(DriveKeyOutdatedError);
			});

			it('gets the gateway’s error, not a password change, when the records can’t be listed', async () => {
				gqlRequest.rejects(new Error('listing down'));
				const error = await refusal(driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: reading }));
				expect(error).not.to.be.instanceOf(DriveKeyOutdatedError);
				expect((error as Error).message).to.equal('listing down');
			});

			it('is refused when the change turns out finished', async () => {
				namedByDriveEntities = [lostId];
				expect(
					await refusal(driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: reading }))
				).to.be.instanceOf(DriveKeyOutdatedError);
			});

			it('keeps what it saw when its derivation changes', () => {
				expect(reading.withDriveKeyDerivation('argon2id-v1').orphanedTxIds).to.deep.equal([`record-${lostId}`]);
			});
		});

		describe('a key read while the change was in progress', () => {
			let reading: Awaited<ReturnType<typeof driveKeyForReading>>;
			beforeEach(async () => {
				gatewayHas([record(lost, [k0], hoursAgo(0.5))]);
				reading = await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
				expect(reading.whole).to.be.false;
				clock += ORPHANED_RECORD_MIN_AGE_MS;
			});

			it('writes once the record is listed still and found to be an orphan', async () => {
				const writing = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: reading });
				expect(writing.ring.current.id).to.equal(ORIGINAL_DRIVE_KEY_ID);
			});

			it('decides from the one listing its checks read, however long the lookup takes', async () => {
				const listings = () =>
					gqlRequest.getCalls().filter((c) => (c.args[0] as { query: string }).query.includes('"drive-key"'))
						.length;
				const before = listings();
				// Each drive-entity lookup takes over a minute: a second listing would be read fresh
				onDriveQuery = () => {
					clock += 61_000;
				};
				const writing = await driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: reading });
				expect(writing.ring.current.id).to.equal(ORIGINAL_DRIVE_KEY_ID);
				expect(listings() - before).to.equal(1);
			});

			it('stays refused when a gateway no longer lists the record', async () => {
				gatewayHas([]);
				expect(
					await refusal(driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: reading }))
				).to.be.instanceOf(DriveKeyOutdatedError);
			});

			it('stays refused when the chain can’t be asked', async () => {
				driveQueryFails = true;
				expect(
					await refusal(driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: reading }))
				).to.be.instanceOf(DriveKeyOutdatedError);
			});

			it('stays refused when the change turns out finished', async () => {
				namedByDriveEntities = [lostId];
				expect(
					await refusal(driveKeyForWriting({ gatewayApi, driveId, owner, driveKey: reading }))
				).to.be.instanceOf(DriveKeyOutdatedError);
			});
		});

		it('keeps the record when the chain can’t be asked whether its key is in use', async () => {
			gatewayHas([record(lost, [k0], hoursAgo(2))]);
			driveQueryFails = true;
			const reading = await driveKeyForReading({ gatewayApi, driveId, owner, driveKey: asDriveKey(k0) });
			expect(reading.whole).to.be.false;
			expect(reading.unopenedTxIds).to.deep.equal([`record-${lostId}`]);
		});
	});
});
