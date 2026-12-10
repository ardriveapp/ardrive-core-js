import { expect } from 'chai';
import { randomBytes } from 'crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough, Readable } from 'stream';
import { EntityKey } from '../types/entity_key';
import { fileEncrypt } from '../utils/crypto';
import { StreamDecrypt } from '../utils/stream_decrypt';
import { ArFSPrivateFileToDownload, ArFSPublicFileToDownload } from './arfs_file_wrapper';
import { ArFSPrivateFile, ArFSPublicFile } from './arfs_entities';

/**
 * A download is written to a temporary file and moved into place only once it is complete and, for private
 * GCM data, its authentication tag has verified. A failed or interrupted download leaves nothing behind:
 * unverified plaintext never stays on disk.
 */
describe('downloads are written whole or not at all', () => {
	let dir: string;
	const key = new EntityKey(randomBytes(32));
	const plaintext = randomBytes(5 * 1024 * 1024);
	const privateFile = { lastModifiedDate: 0 } as unknown as ArFSPrivateFile;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'ardrive-download-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	/** The GCM ciphertext in 16 KiB chunks, as a gateway streams it, and its tag. */
	async function encrypted(): Promise<{ cipherIV: string; chunks: () => Readable; tag: Buffer }> {
		const enc = await fileEncrypt(key, plaintext);
		const body = enc.data.subarray(0, enc.data.length - 16);
		return {
			cipherIV: enc.cipherIV,
			tag: enc.data.subarray(enc.data.length - 16),
			chunks: () =>
				Readable.from(
					(function* () {
						for (let i = 0; i < body.length; i += 16384) yield body.subarray(i, i + 16384);
					})()
				)
		};
	}

	it('a private file whose tag verifies is written', async () => {
		const { cipherIV, chunks, tag } = await encrypted();
		const target = join(dir, 'file.bin');
		await new ArFSPrivateFileToDownload(
			privateFile,
			chunks(),
			target,
			new StreamDecrypt(cipherIV, key, tag)
		).write();
		expect(readFileSync(target).equals(plaintext)).to.be.true;
		expect(readdirSync(dir)).to.deep.equal(['file.bin']);
	});

	it('a private file whose tag fails leaves nothing: no file, no temporary file', async () => {
		const { cipherIV, chunks } = await encrypted();
		const target = join(dir, 'file.bin');
		let error: unknown;
		try {
			await new ArFSPrivateFileToDownload(
				privateFile,
				chunks(),
				target,
				new StreamDecrypt(cipherIV, key, randomBytes(16))
			).write();
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(Error);
		expect(readdirSync(dir)).to.deep.equal([]);
	});

	it('a failed download leaves a file already at the target as it was', async () => {
		const { cipherIV, chunks } = await encrypted();
		const target = join(dir, 'file.bin');
		writeFileSync(target, 'the earlier copy');
		try {
			await new ArFSPrivateFileToDownload(
				privateFile,
				chunks(),
				target,
				new StreamDecrypt(cipherIV, key, randomBytes(16))
			).write();
		} catch {
			// expected
		}
		expect(readFileSync(target, 'utf8')).to.equal('the earlier copy');
		expect(readdirSync(dir)).to.deep.equal(['file.bin']);
	});

	it('a successful download replaces a file already at the target', async () => {
		const { cipherIV, chunks, tag } = await encrypted();
		const target = join(dir, 'file.bin');
		writeFileSync(target, 'the earlier copy');
		await new ArFSPrivateFileToDownload(
			privateFile,
			chunks(),
			target,
			new StreamDecrypt(cipherIV, key, tag)
		).write();
		expect(readFileSync(target).equals(plaintext)).to.be.true;
	});

	it('a public download is complete when write() returns, and a failed one leaves nothing', async () => {
		const target = join(dir, 'public.bin');
		const publicFile = { lastModifiedDate: 0 } as unknown as ArFSPublicFile;
		await new ArFSPublicFileToDownload(publicFile, Readable.from([plaintext]), target).write();
		expect(readFileSync(target).equals(plaintext)).to.be.true;

		const failing = new Readable({
			read() {
				this.destroy(new Error('connection reset'));
			}
		});
		let error: unknown;
		try {
			await new ArFSPublicFileToDownload(publicFile, failing, join(dir, 'broken.bin')).write();
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(Error);
		expect(readdirSync(dir)).to.deep.equal(['public.bin']);
	});

	it('an interrupt removes the temporary file of a download in progress', async () => {
		const listenersBefore = process.listenerCount('SIGINT');
		const source = new PassThrough();
		const target = join(dir, 'slow.bin');
		const writing = new ArFSPublicFileToDownload(
			{ lastModifiedDate: 0 } as unknown as ArFSPublicFile,
			source,
			target
		)
			.write()
			.catch(() => undefined);
		source.write(randomBytes(1024));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(readdirSync(dir)).to.have.length(1);

		// The application's own handler stands in for the process exiting, so the test runner survives
		const applicationHandler = () => undefined;
		process.on('SIGINT', applicationHandler);
		try {
			process.emit('SIGINT', 'SIGINT');
		} finally {
			process.removeListener('SIGINT', applicationHandler);
		}
		source.destroy(new Error('interrupted'));
		await writing;
		expect(readdirSync(dir)).to.deep.equal([]);
		expect(existsSync(target)).to.be.false;
		// The download's own listener is gone; any other module's is untouched
		expect(process.listenerCount('SIGINT')).to.equal(listenersBefore);
	});
});
