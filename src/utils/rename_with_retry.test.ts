import { expect } from 'chai';
import { RENAME_ATTEMPTS, renameWithRetry } from './rename_with_retry';

const refused = (code: string) => Object.assign(new Error(`${code}: operation not permitted`), { code });

/** On Windows another program can hold a file open for a moment; the final rename of a download waits it out. */
describe('renameWithRetry', () => {
	const noDelay = () => 0;

	it('on Windows, retries a rename refused with EPERM, EACCES or EBUSY until it succeeds', async () => {
		for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
			let calls = 0;
			await renameWithRetry(
				'a',
				'b',
				() => {
					if (++calls < 3) throw refused(code);
				},
				'win32',
				noDelay
			);
			expect(calls).to.equal(3);
		}
	});

	it(`on Windows, gives up after ${RENAME_ATTEMPTS} attempts with the rename's own error`, async () => {
		let calls = 0;
		let error: unknown;
		try {
			await renameWithRetry(
				'a',
				'b',
				() => {
					calls++;
					throw refused('EPERM');
				},
				'win32',
				noDelay
			);
		} catch (e) {
			error = e;
		}
		expect(calls).to.equal(RENAME_ATTEMPTS);
		expect((error as NodeJS.ErrnoException).code).to.equal('EPERM');
	});

	it('does not retry any other error, or on any other platform', async () => {
		for (const [code, platform] of [
			['ENOENT', 'win32'],
			['EPERM', 'linux']
		]) {
			let calls = 0;
			let error: unknown;
			try {
				await renameWithRetry(
					'a',
					'b',
					() => {
						calls++;
						throw refused(code);
					},
					platform,
					noDelay
				);
			} catch (e) {
				error = e;
			}
			expect(calls).to.equal(1);
			expect((error as NodeJS.ErrnoException).code).to.equal(code);
		}
	});

	it('waits longer between each attempt', async () => {
		const waits: number[] = [];
		let calls = 0;
		await renameWithRetry(
			'a',
			'b',
			() => {
				if (++calls < 4) throw refused('EBUSY');
			},
			'win32',
			(attempt) => {
				waits.push(attempt * 50);
				return 0;
			}
		);
		expect(waits).to.deep.equal([50, 100, 150]);
	});
});
