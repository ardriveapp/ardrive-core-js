import { renameSync } from 'fs';

/** Windows refuses a rename while another program (an indexer, antivirus) briefly holds either file open. */
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
export const RENAME_ATTEMPTS = 10;

/**
 * Renames `from` over `to`. On Windows, a rename refused because another program holds a file open is
 * retried with a growing delay, as graceful-fs does; anything else, or any refusal elsewhere, throws at once.
 * The rename, platform and delay are parameters for tests.
 */
export async function renameWithRetry(
	from: string,
	to: string,
	rename: (from: string, to: string) => void = renameSync,
	platform: string = process.platform,
	delayMs: (attempt: number) => number = (attempt) => attempt * 50
): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			rename(from, to);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (platform !== 'win32' || !code || !RETRY_CODES.has(code) || attempt >= RENAME_ATTEMPTS) {
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, delayMs(attempt)));
		}
	}
}
