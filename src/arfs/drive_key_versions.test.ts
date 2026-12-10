import { expect } from 'chai';
import {
	DriveKeyRecordError,
	DriveKeyRing,
	DriveKeyVersion,
	ORIGINAL_DRIVE_KEY_ID,
	b64u,
	driveKeyVersionFromStretched,
	openDriveKeyRecord,
	sealDriveKeyRecord
} from './drive_key_versions';
import vectors from '../../tests/fixtures/drive_key_versions_vectors.json';
import argon from '../../tests/fixtures/drive_key_argon2id_vectors.json';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const unhex = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));

/** The same vectors ArDrive web's Dart code passes: the two must agree byte for byte. */
describe('drive key versions', () => {
	const driveId = vectors.driveId;
	const sig = unhex(vectors.sig);
	const original = new DriveKeyVersion(ORIGINAL_DRIVE_KEY_ID, unhex(vectors.original));
	const keyOf = (r: { keyId: string; passwordRow: number }) =>
		driveKeyVersionFromStretched({
			stretched: unhex(argon.rows[r.passwordRow].stretched),
			walletSignature: sig,
			driveId,
			keyId: r.keyId
		});

	vectors.records.forEach((r, i) => {
		it(`derives the vector key and seals the vector record (record ${i})`, () => {
			const key = keyOf(r);
			expect(hex(key.bytes)).to.equal(r.key);

			const opened = openDriveKeyRecord({ driveId, key, iv: unhex(r.iv), data: unhex(r.ct) });
			expect(opened.keyId).to.equal(r.keyId);
			const listed = JSON.parse(r.json).keys as { id: string; key: string }[];
			expect(opened.earlier.map((k) => [k.id, b64u(k.bytes)])).to.deep.equal(listed.map((k) => [k.id, k.key]));

			const sealed = sealDriveKeyRecord({ driveId, key, earlier: opened.earlier, iv: unhex(r.iv) });
			expect(hex(sealed.data)).to.equal(r.ct);
		});
	});

	it('gives another key for the same password under another id', () => {
		expect(hex(keyOf(vectors.samePasswordOtherId).bytes)).to.equal(vectors.samePasswordOtherId.key);
	});

	it('refuses a record opened with the wrong key, or for another drive', () => {
		const r = vectors.records[0];
		const wrong = keyOf({ keyId: r.keyId, passwordRow: 3 });
		expect(() => openDriveKeyRecord({ driveId, key: wrong, iv: unhex(r.iv), data: unhex(r.ct) })).to.throw(
			DriveKeyRecordError
		);
		expect(() =>
			openDriveKeyRecord({
				driveId: '11111111-1111-4111-8111-111111111111',
				key: keyOf(r),
				iv: unhex(r.iv),
				data: unhex(r.ct)
			})
		).to.throw(DriveKeyRecordError);
	});

	it('the ring of both vector records has every key, the newest current', () => {
		const opened = vectors.records.map((r) => {
			const key = keyOf(r);
			return [key, openDriveKeyRecord({ driveId, key, iv: unhex(r.iv), data: unhex(r.ct) })] as [
				DriveKeyVersion,
				ReturnType<typeof openDriveKeyRecord>
			];
		});
		// Either order gives the same ring.
		for (const records of [opened, [...opened].reverse()]) {
			const ring = DriveKeyRing.fromRecords(records);
			expect(ring.keys.map((k) => k.id)).to.deep.equal([
				ORIGINAL_DRIVE_KEY_ID,
				vectors.records[0].keyId,
				vectors.records[1].keyId
			]);
			expect(ring.current.id).to.equal(vectors.records[1].keyId);
			expect(hex(ring.byId()!.bytes)).to.equal(vectors.original);
		}
	});

	describe('rings', () => {
		const k = (id: string, fill: number) => new DriveKeyVersion(id, new Uint8Array(32).fill(fill));
		const a = k('3f0e6c1a-8d2b-4f57-9a61-0c5d7e2b4a10', 2);
		const b = k('b7a4d9e2-15c3-4e88-a0f6-92d1c3b5e7f4', 3);

		it('two changes at once: the record listing more keys wins, then the greater id', () => {
			expect(
				DriveKeyRing.fromRecords([
					[a, { keyId: a.id, earlier: [original] }],
					[b, { keyId: b.id, earlier: [original] }]
				]).current.id
			).to.equal(b.id);
			const c = k('01234567-89ab-4cde-8f01-234567890abc', 4);
			expect(
				DriveKeyRing.fromRecords([
					[b, { keyId: b.id, earlier: [original] }],
					[c, { keyId: c.id, earlier: [original, a] }]
				]).current.id
			).to.equal(c.id);
		});

		it('refuses records that disagree or list each other', () => {
			const otherOriginal = k(ORIGINAL_DRIVE_KEY_ID, 9);
			expect(() =>
				DriveKeyRing.fromRecords([
					[a, { keyId: a.id, earlier: [original] }],
					[b, { keyId: b.id, earlier: [otherOriginal] }]
				])
			).to.throw(DriveKeyRecordError);
			expect(() =>
				DriveKeyRing.fromRecords([
					[a, { keyId: a.id, earlier: [original, b] }],
					[b, { keyId: b.id, earlier: [original, a] }]
				])
			).to.throw(DriveKeyRecordError);
		});

		it('tries the hinted key, then the current one, then the rest', () => {
			const ring = DriveKeyRing.fromRecords([[b, { keyId: b.id, earlier: [original, a] }]]);
			expect(ring.inTrialOrder(a.id.toUpperCase()).map((x) => x.id)).to.deep.equal([
				a.id,
				b.id,
				ORIGINAL_DRIVE_KEY_ID
			]);
			expect(ring.inTrialOrder().map((x) => x.id)).to.deep.equal([ORIGINAL_DRIVE_KEY_ID, b.id, a.id]);
			expect(ring.inTrialOrder('ffffffff-ffff-4fff-8fff-ffffffffffff').map((x) => x.id)).to.deep.equal([
				b.id,
				ORIGINAL_DRIVE_KEY_ID,
				a.id
			]);
		});

		it('never seals a record that lists its own key or lacks the original first', () => {
			expect(() => sealDriveKeyRecord({ driveId, key: a, earlier: [a] })).to.throw(DriveKeyRecordError);
			expect(() => sealDriveKeyRecord({ driveId, key: a, earlier: [b, original] })).to.throw(DriveKeyRecordError);
			expect(() => sealDriveKeyRecord({ driveId, key: original, earlier: [a] })).to.throw(DriveKeyRecordError);
		});

		it('refuses an uppercase or nil key id', () => {
			expect(() => k(a.id.toUpperCase(), 1)).to.throw(DriveKeyRecordError);
			expect(() => k('00000000-0000-0000-0000-000000000000', 1)).to.throw(DriveKeyRecordError);
		});
	});
});
