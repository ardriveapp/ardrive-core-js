import { expect } from 'chai';
import { createDecipheriv } from 'crypto';
import {
	argon2idDriveKeyFromStretched,
	argon2idRunCount,
	argon2idSalt,
	clearStretchedPasswordCache,
	deriveArgon2idDriveKeyBytes,
	ownerAddressFromModulus,
	stretchDrivePassword
} from './drive_key_argon2id';
import vectors from '../../tests/fixtures/drive_key_argon2id_vectors.json';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const b64url = (h: string) => Buffer.from(h, 'hex').toString('base64url');

describe('argon2id-v1 drive keys', () => {
	const owner = b64url(vectors.address);
	const sig = Buffer.from(vectors.sig, 'hex');

	beforeEach(() => clearStretchedPasswordCache());

	it('derives the published salt', () => {
		expect(hex(argon2idSalt(owner))).to.equal(vectors.salt);
	});

	vectors.rows.forEach((row, i) => {
		it(`matches the vector stretched password and key (row ${i})`, async function () {
			this.timeout(60_000);
			const stretched = await stretchDrivePassword(row.password, owner);
			expect(hex(stretched)).to.equal(row.stretched);
			const key = argon2idDriveKeyFromStretched(stretched, sig, vectors.driveId);
			expect(hex(key)).to.equal(row.key);

			// the key opens the vector's AES-256-GCM ciphertext
			const ct = Buffer.from(row.ct, 'hex');
			const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(row.iv, 'hex'), { authTagLength: 16 });
			decipher.setAuthTag(ct.subarray(ct.length - 16));
			expect(() =>
				Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()])
			).to.not.throw();
		});
	});

	it('gives the same key for NFC and NFD forms of a password', async function () {
		this.timeout(60_000);
		const nfc = await deriveArgon2idDriveKeyBytes({
			password: 'pässwörd ä',
			ownerAddress: owner,
			driveId: vectors.driveId,
			walletSignature: sig
		});
		const nfd = await deriveArgon2idDriveKeyBytes({
			password: 'pässwörd ä',
			ownerAddress: owner,
			driveId: vectors.driveId,
			walletSignature: sig
		});
		expect(hex(nfd)).to.equal(hex(nfc));
	});

	it('runs Argon2id once per password however many drives', async function () {
		this.timeout(60_000);
		const before = argon2idRunCount();
		const [a, b, c] = await Promise.all([
			stretchDrivePassword('one password', owner),
			stretchDrivePassword('one password', owner),
			stretchDrivePassword('one password', owner)
		]);
		expect(argon2idRunCount() - before).to.equal(1);
		expect(hex(b)).to.equal(hex(a));
		expect(hex(c)).to.equal(hex(a));
		await stretchDrivePassword('another password', owner);
		expect(argon2idRunCount() - before).to.equal(2);
	});

	it('gives each caller its own copy of a cached hash', async function () {
		this.timeout(60_000);
		const first = await stretchDrivePassword('one password', owner);
		const expected = hex(first);
		first.fill(0);
		expect(hex(await stretchDrivePassword('one password', owner))).to.equal(expected);
	});

	it('rejects an empty password and a short owner address', () => {
		expect(() => stretchDrivePassword('', owner)).to.throw('empty');
		expect(() => argon2idSalt('AAAA')).to.throw('32 bytes');
	});

	it('addresses are the SHA-256 of the modulus', () => {
		expect(ownerAddressFromModulus(new Uint8Array(512))).to.have.length(43);
	});
});
