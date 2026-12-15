import { expect } from 'chai';
import { randomBytes } from 'crypto';
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'fs';
import { tmpdir } from 'os';
import { join, sep } from 'path';
import { PassThrough, Readable } from 'stream';
import { EntityKey } from '../types/entity_key';
import { fileEncrypt } from '../utils/crypto';
import { StreamDecrypt } from '../utils/stream_decrypt';
import { ArFSPrivateFileToDownload, ArFSPublicFileToDownload, removeDownloadsInProgress } from './arfs_file_wrapper';
import { ArFSPrivateFile, ArFSPublicFile } from './arfs_entities';

/**
 * A download is written to a temporary file and moved into place only once it is complete and, for private
 * GCM data, its authentication tag has verified. A failed download leaves the target as it was and removes
 * its temporary file. A removal the system refuses is left tracked, for removeDownloadsInProgress() to retry.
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

	it('removeDownloadsInProgress removes the temporary file of a download still being written', async () => {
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

		removeDownloadsInProgress();
		// Gone while the download is still open: the cleanup itself removed it, not the error path
		expect(readdirSync(dir)).to.deep.equal([]);

		source.destroy(new Error('interrupted'));
		await writing;
		expect(existsSync(target)).to.be.false;
	});

	it('installs no signal handler', async () => {
		const before = process.listenerCount('SIGINT') + process.listenerCount('SIGTERM');
		const source = new PassThrough();
		const writing = new ArFSPublicFileToDownload(
			{ lastModifiedDate: 0 } as unknown as ArFSPublicFile,
			source,
			join(dir, 'f.bin')
		).write();
		expect(process.listenerCount('SIGINT') + process.listenerCount('SIGTERM')).to.equal(before);
		source.end(Buffer.from('x'));
		await writing;
	});

	it('a file name as long as the file system allows still downloads', async () => {
		const target = join(dir, `${'n'.repeat(240)}.bin`);
		await new ArFSPublicFileToDownload(
			{ lastModifiedDate: 0 } as unknown as ArFSPublicFile,
			Readable.from([plaintext]),
			target
		).write();
		expect(readFileSync(target).equals(plaintext)).to.be.true;
	});

	it('a symbolic link at the target is kept, and the file it points to is replaced', async function () {
		const real = join(dir, 'real.bin');
		const link = join(dir, 'link.bin');
		writeFileSync(real, 'old');
		try {
			symlinkSync(real, link);
		} catch {
			// Windows needs developer mode or an elevated shell to make links
			this.skip();
		}
		await new ArFSPublicFileToDownload(
			{ lastModifiedDate: 0 } as unknown as ArFSPublicFile,
			Readable.from([plaintext]),
			link
		).write();
		expect(lstatSync(link).isSymbolicLink()).to.be.true;
		expect(readFileSync(real).equals(plaintext)).to.be.true;
	});

	/** Makes a symbolic link, or skips the test where the platform will not let it. */
	function linkOrSkip(ctx: Mocha.Context, to: string, at: string): void {
		try {
			symlinkSync(to, at);
		} catch {
			// Windows needs developer mode or an elevated shell to make links
			ctx.skip();
		}
	}

	const publicEntity = { lastModifiedDate: 0 } as unknown as ArFSPublicFile;

	it('a symbolic link to a file not yet there is kept, and the download creates that file', async function () {
		const real = join(dir, 'real.bin');
		const link = join(dir, 'link.bin');
		linkOrSkip(this, real, link);
		await new ArFSPublicFileToDownload(publicEntity, Readable.from([plaintext]), link).write();
		expect(lstatSync(link).isSymbolicLink()).to.be.true;
		expect(readFileSync(real).equals(plaintext)).to.be.true;
	});

	it('a loop of symbolic links fails the download and leaves the links as they were', async function () {
		const a = join(dir, 'a.bin');
		const b = join(dir, 'b.bin');
		linkOrSkip(this, b, a);
		linkOrSkip(this, a, b);
		let error: NodeJS.ErrnoException | undefined;
		try {
			await new ArFSPublicFileToDownload(publicEntity, Readable.from([plaintext]), a).write();
		} catch (e) {
			error = e as NodeJS.ErrnoException;
		}
		expect(error?.code).to.equal('ELOOP');
		expect(lstatSync(a).isSymbolicLink()).to.be.true;
		expect(readdirSync(dir).sort()).to.deep.equal(['a.bin', 'b.bin']);
	});

	it('a link through another link and then .. names the file the system would open', async function () {
		// a/link -> jump/../file.bin, and a/jump -> ../b/sub: the link names b/file.bin, not a/file.bin
		mkdirSync(join(dir, 'a'));
		mkdirSync(join(dir, 'b', 'sub'), { recursive: true });
		writeFileSync(join(dir, 'a', 'file.bin'), 'not this one');
		writeFileSync(join(dir, 'b', 'file.bin'), 'old');
		linkOrSkip(this, join('..', 'b', 'sub'), join(dir, 'a', 'jump'));
		linkOrSkip(this, ['jump', '..', 'file.bin'].join(sep), join(dir, 'a', 'link'));
		await new ArFSPublicFileToDownload(publicEntity, Readable.from([plaintext]), join(dir, 'a', 'link')).write();
		expect(readFileSync(join(dir, 'b', 'file.bin')).equals(plaintext)).to.be.true;
		expect(readFileSync(join(dir, 'a', 'file.bin'), 'utf8')).to.equal('not this one');
		expect(lstatSync(join(dir, 'a', 'link')).isSymbolicLink()).to.be.true;
	});

	it('the same link to a file not yet there creates it where the system would', async function () {
		mkdirSync(join(dir, 'a'));
		mkdirSync(join(dir, 'b', 'sub'), { recursive: true });
		linkOrSkip(this, join('..', 'b', 'sub'), join(dir, 'a', 'jump'));
		linkOrSkip(this, ['jump', '..', 'file.bin'].join(sep), join(dir, 'a', 'link'));
		await new ArFSPublicFileToDownload(publicEntity, Readable.from([plaintext]), join(dir, 'a', 'link')).write();
		expect(readFileSync(join(dir, 'b', 'file.bin')).equals(plaintext)).to.be.true;
		expect(existsSync(join(dir, 'a', 'file.bin'))).to.be.false;
	});

	it('on POSIX, a backslash in a link target is part of the file name, not a separator', async function () {
		if (process.platform === 'win32') this.skip();
		mkdirSync(join(dir, 'real'));
		writeFileSync(join(dir, 'real', 'name.bin'), 'not this one');
		linkOrSkip(this, 'real\\name.bin', join(dir, 'link.bin'));
		await new ArFSPublicFileToDownload(publicEntity, Readable.from([plaintext]), join(dir, 'link.bin')).write();
		expect(readFileSync(join(dir, 'real\\name.bin')).equals(plaintext)).to.be.true;
		expect(readFileSync(join(dir, 'real', 'name.bin'), 'utf8')).to.equal('not this one');
	});

	it('a link through links that each hold a .. names the file the system would open', async function () {
		// link -> outer/file, outer -> jump/../folder, jump -> a/b: the system opens a/folder/file
		mkdirSync(join(dir, 'a', 'b'), { recursive: true });
		mkdirSync(join(dir, 'a', 'folder'));
		mkdirSync(join(dir, 'folder'));
		writeFileSync(join(dir, 'folder', 'file'), 'not this one');
		linkOrSkip(this, ['a', 'b'].join(sep), join(dir, 'jump'));
		linkOrSkip(this, ['jump', '..', 'folder'].join(sep), join(dir, 'outer'));
		linkOrSkip(this, ['outer', 'file'].join(sep), join(dir, 'link'));
		await new ArFSPublicFileToDownload(publicEntity, Readable.from([plaintext]), join(dir, 'link')).write();
		expect(readFileSync(join(dir, 'a', 'folder', 'file')).equals(plaintext)).to.be.true;
		expect(readFileSync(join(dir, 'folder', 'file'), 'utf8')).to.equal('not this one');
	});

	it('a link whose target ends in /. fails as a direct write would, and replaces nothing', async function () {
		if (process.platform === 'win32') this.skip();
		writeFileSync(join(dir, 'file.bin'), 'keep me');
		linkOrSkip(this, 'file.bin/.', join(dir, 'link.bin'));
		let error: NodeJS.ErrnoException | undefined;
		try {
			await new ArFSPublicFileToDownload(publicEntity, Readable.from([plaintext]), join(dir, 'link.bin')).write();
		} catch (e) {
			error = e as NodeJS.ErrnoException;
		}
		expect(error?.code).to.equal('ENOTDIR');
		expect(readFileSync(join(dir, 'file.bin'), 'utf8')).to.equal('keep me');
		expect(readdirSync(dir).sort()).to.deep.equal(['file.bin', 'link.bin']);
	});

	it('a failed download through a link to a file not yet there leaves no file, and keeps the link', async function () {
		const real = join(dir, 'real.bin');
		const link = join(dir, 'link.bin');
		linkOrSkip(this, real, link);
		const failing = new Readable({
			read() {
				this.destroy(new Error('connection reset'));
			}
		});
		let error: unknown;
		try {
			await new ArFSPublicFileToDownload(publicEntity, failing, link).write();
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(Error);
		expect(existsSync(real)).to.be.false;
		expect(lstatSync(link).isSymbolicLink()).to.be.true;
		expect(readdirSync(dir)).to.deep.equal(['link.bin']);
	});

	it('a target path with a link and then .. writes its temporary file beside the real target', async function () {
		// dir/a/jump -> ../b/sub, so dir/a/jump/../file.bin is dir/b/file.bin to the system
		mkdirSync(join(dir, 'a'));
		mkdirSync(join(dir, 'b', 'sub'), { recursive: true });
		linkOrSkip(this, ['..', 'b', 'sub'].join(sep), join(dir, 'a', 'jump'));
		const source = new PassThrough();
		const writing = new ArFSPublicFileToDownload(
			publicEntity,
			source,
			[dir, 'a', 'jump', '..', 'file.bin'].join(sep)
		).write();
		source.write(randomBytes(1024));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(readdirSync(join(dir, 'b')).filter((n) => n.endsWith('.download'))).to.have.length(1);
		expect(readdirSync(join(dir, 'a'))).to.deep.equal(['jump']);
		source.end(randomBytes(1024));
		await writing;
		expect(readFileSync(join(dir, 'b', 'file.bin'))).to.have.length(2048);
		expect(existsSync(join(dir, 'a', 'file.bin'))).to.be.false;
	});

	it('a link to a file not yet there gets no file until the download finishes', async function () {
		const real = join(dir, 'real.bin');
		linkOrSkip(this, real, join(dir, 'link.bin'));
		const source = new PassThrough();
		const writing = new ArFSPublicFileToDownload(publicEntity, source, join(dir, 'link.bin')).write();
		source.write(randomBytes(1024));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(existsSync(real)).to.be.false;
		source.end(randomBytes(1024));
		await writing;
		expect(readFileSync(real)).to.have.length(2048);
	});

	it('removeDownloadsInProgress called as the download starts still removes its temporary file', async () => {
		const source = new PassThrough();
		const writing = new ArFSPublicFileToDownload(publicEntity, source, join(dir, 'f.bin'))
			.write()
			.catch(() => undefined);
		removeDownloadsInProgress(); // Before any file open could have settled
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(readdirSync(dir)).to.deep.equal([]);
		source.destroy(new Error('interrupted'));
		await writing;
	});

	it('a file that could not be written in place is not replaced, and the download stream is closed', async () => {
		const target = join(dir, 'locked.bin');
		writeFileSync(target, 'keep me');
		chmodSync(target, 0o444);
		const source = new PassThrough();
		let error: NodeJS.ErrnoException | undefined;
		try {
			await new ArFSPublicFileToDownload(publicEntity, source, target).write();
		} catch (e) {
			error = e as NodeJS.ErrnoException;
		} finally {
			chmodSync(target, 0o644);
		}
		expect(error?.code).to.be.oneOf(['EACCES', 'EPERM']);
		expect(readFileSync(target, 'utf8')).to.equal('keep me');
		expect(source.destroyed).to.be.true;
		expect(readdirSync(dir)).to.deep.equal(['locked.bin']);
	});

	describe('permissions (POSIX)', () => {
		before(function () {
			if (process.platform === 'win32') this.skip();
		});

		it('a replaced file keeps its permissions, and its replacement is never more open while written', async () => {
			const target = join(dir, 'private.bin');
			writeFileSync(target, 'old');
			chmodSync(target, 0o600);
			const source = new PassThrough();
			const writing = new ArFSPublicFileToDownload(publicEntity, source, target).write();
			source.write(randomBytes(1024));
			await new Promise((resolve) => setTimeout(resolve, 50));
			const temp = readdirSync(dir).find((name) => name.endsWith('.download'));
			expect(temp).to.not.be.undefined;
			expect(statSync(join(dir, temp as string)).mode & 0o777).to.equal(0o600);
			source.end(randomBytes(1024));
			await writing;
			expect(statSync(target).mode & 0o777).to.equal(0o600);
		});

		it('a replaced file that others may read stays that way', async () => {
			const target = join(dir, 'shared.bin');
			writeFileSync(target, 'old');
			chmodSync(target, 0o640);
			await new ArFSPublicFileToDownload(publicEntity, Readable.from([plaintext]), target).write();
			expect(statSync(target).mode & 0o777).to.equal(0o640);
		});

		it('a replaced setuid or setgid file keeps its other permissions, but not those bits', async () => {
			const target = join(dir, 'setuid.bin');
			writeFileSync(target, 'old');
			chmodSync(target, 0o6755);
			if ((statSync(target).mode & 0o6000) === 0) return; // This file system keeps neither bit
			await new ArFSPublicFileToDownload(publicEntity, Readable.from([plaintext]), target).write();
			expect(statSync(target).mode & 0o7777).to.equal(0o755);
		});

		it('permissions changed during the download are the ones the replacement takes', async () => {
			const target = join(dir, 'changing.bin');
			writeFileSync(target, 'old');
			chmodSync(target, 0o644);
			const source = new PassThrough();
			const writing = new ArFSPublicFileToDownload(publicEntity, source, target).write();
			source.write(randomBytes(1024));
			await new Promise((resolve) => setTimeout(resolve, 20));
			chmodSync(target, 0o600);
			source.end(randomBytes(1024));
			await writing;
			expect(statSync(target).mode & 0o777).to.equal(0o600);
		});

		it('a temporary file that could not be removed stays tracked, so a later cleanup removes it', async () => {
			const sub = join(dir, 'sub');
			mkdirSync(sub);
			const source = new PassThrough();
			const writing = new ArFSPublicFileToDownload(publicEntity, source, join(sub, 'f.bin'))
				.write()
				.catch((e) => e);
			source.write(randomBytes(1024));
			await new Promise((resolve) => setTimeout(resolve, 20));
			chmodSync(sub, 0o500); // Nothing in it can be removed now
			try {
				source.destroy(new Error('interrupted'));
				expect(await writing).to.be.instanceOf(Error);
				expect(readdirSync(sub)).to.have.length(1);
			} finally {
				chmodSync(sub, 0o700);
			}
			removeDownloadsInProgress();
			expect(readdirSync(sub)).to.deep.equal([]);
		});

		it('a new file gets the permissions a direct write would give it', async () => {
			const target = join(dir, 'new.bin');
			const direct = join(dir, 'direct.bin');
			writeFileSync(direct, 'x');
			await new ArFSPublicFileToDownload(publicEntity, Readable.from([plaintext]), target).write();
			expect(statSync(target).mode & 0o777).to.equal(statSync(direct).mode & 0o777);
		});
	});
});
