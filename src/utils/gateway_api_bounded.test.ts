import { expect } from 'chai';
import { createServer, Server } from 'http';
import { GatewayAPI, TxDataTooLargeError, readBoundedBody } from './gateway_api';
import { TxID } from '../types';

describe('GatewayAPI.getTxDataBounded', () => {
	let server: Server;
	let gateway: GatewayAPI;
	const hits: Record<string, number> = {};
	const TX = (c: string) => TxID(c.repeat(43));

	before(async () => {
		server = createServer((req, res) => {
			const id = (req.url ?? '').slice(1);
			hits[id] = (hits[id] ?? 0) + 1;
			if (id.startsWith('b')) {
				res.end(Buffer.alloc(2048, 1));
			} else if (id.startsWith('n')) {
				res.writeHead(404);
				res.end();
			} else if (id.startsWith('e')) {
				res.writeHead(hits[id] < 2 ? 502 : 200);
				res.end(Buffer.alloc(10, 2));
			} else {
				res.end(Buffer.alloc(100, 3));
			}
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const address = server.address();
		const port = typeof address === 'object' && address ? address.port : 0;
		gateway = new GatewayAPI({ gatewayUrl: new URL(`http://127.0.0.1:${port}/`), initialErrorDelayMS: 1 });
	});

	after(async () => {
		await new Promise((resolve) => server.close(resolve));
	});

	it('returns a body within the bound', async () => {
		expect((await gateway.getTxDataBounded(TX('a'), 1024)).byteLength).to.equal(100);
	});

	it('refuses a body past the bound, without retrying', async () => {
		let error: unknown;
		try {
			await gateway.getTxDataBounded(TX('b'), 1024);
		} catch (e) {
			error = e;
		}
		// Typed, so a caller can tell a body proved too big from a read that failed
		expect(error).to.be.instanceOf(TxDataTooLargeError);
		expect(hits['b'.repeat(43)]).to.equal(1);
	});

	it('does not retry a 404, and retries a server error', async () => {
		let error = '';
		try {
			await gateway.getTxDataBounded(TX('n'), 1024);
		} catch (e) {
			error = `${e}`;
		}
		expect(error).to.match(/404/);
		expect(hits['n'.repeat(43)]).to.equal(1);

		expect((await gateway.getTxDataBounded(TX('e'), 1024)).byteLength).to.equal(10);
		expect(hits['e'.repeat(43)]).to.equal(2);
	});
});

/**
 * In a browser, axios's XHR adapter buffers a whole body before checking its size, so getTxDataBounded reads
 * it with fetch as a stream and stops at the bound.
 */
describe('getTxDataBounded in a browser', () => {
	const TX = (c: string) => TxID(c.repeat(43));
	const g = globalThis as unknown as { XMLHttpRequest?: unknown; fetch: typeof fetch };
	const realFetch = g.fetch;
	let pulled = 0;

	/** A body of [chunks] chunks of 1 KiB, counting how many were pulled. */
	function body(chunks: number): ReadableStream<Uint8Array> {
		let sent = 0;
		return new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				if (sent++ >= chunks) controller.close();
				else controller.enqueue(new Uint8Array(1024));
			}
		});
	}

	beforeEach(() => {
		pulled = 0;
		g.XMLHttpRequest = function () {
			// present, as in a browser
		};
	});
	afterEach(() => {
		delete g.XMLHttpRequest;
		g.fetch = realFetch;
	});

	const gateway = () => new GatewayAPI({ gatewayUrl: new URL('http://localhost:1'), initialErrorDelayMS: 1 });

	it('returns a body within the bound', async () => {
		g.fetch = (async () => new Response(body(3), { status: 200 })) as typeof fetch;
		expect((await gateway().getTxDataBounded(TX('a'), 4096)).length).to.equal(3072);
	});

	it('stops reading a body as soon as it passes the bound', async () => {
		g.fetch = (async () => new Response(body(1_000_000), { status: 200 })) as typeof fetch;
		let error: unknown;
		try {
			await gateway().getTxDataBounded(TX('b'), 4096);
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(TxDataTooLargeError);
		// 5 KiB read past a 4 KiB bound, never the gigabyte offered
		expect(pulled).to.be.lessThan(10);
	});

	it('a declared length past the bound is not taken as too large: the bytes received decide', async () => {
		g.fetch = (async () =>
			new Response(body(3), {
				status: 200,
				headers: { 'content-length': `${1024 * 1024 * 1024}` }
			})) as typeof fetch;
		expect((await gateway().getTxDataBounded(TX('c'), 4096)).length).to.equal(3072);
	});

	it('a body past the bound is refused once its bytes pass it, whatever length it declared', async () => {
		g.fetch = (async () =>
			new Response(body(1_000_000), {
				status: 200,
				headers: { 'content-length': '10' }
			})) as typeof fetch;
		let error: unknown;
		try {
			await gateway().getTxDataBounded(TX('d'), 4096);
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(TxDataTooLargeError);
		expect(pulled).to.be.lessThan(10);
	});

	it('does not retry a 404, and retries a 503', async () => {
		let calls = 0;
		g.fetch = (async () => {
			calls++;
			return new Response(null, { status: 404 });
		}) as typeof fetch;
		let error: unknown;
		try {
			await gateway().getTxDataBounded(TX('d'), 4096, 3);
		} catch (e) {
			error = e;
		}
		expect(calls).to.equal(1);
		expect(error).to.be.instanceOf(Error).and.not.instanceOf(TxDataTooLargeError);

		calls = 0;
		g.fetch = (async () => {
			calls++;
			return calls < 3 ? new Response(null, { status: 503 }) : new Response(body(1), { status: 200 });
		}) as typeof fetch;
		expect((await gateway().getTxDataBounded(TX('e'), 4096, 3)).length).to.equal(1024);
		expect(calls).to.equal(3);
	});
});

describe('readBoundedBody', () => {
	it('cancels the stream and stops the request once past the bound', async () => {
		let cancelled = false;
		let stopped = false;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(1024));
			},
			cancel() {
				cancelled = true;
			}
		});
		let error: unknown;
		try {
			await readBoundedBody(stream, 2048, () => (stopped = true), 'tx');
		} catch (e) {
			error = e;
		}
		expect(error).to.be.instanceOf(TxDataTooLargeError);
		expect(cancelled).to.be.true;
		expect(stopped).to.be.true;
	});

	it('reads an empty body as no bytes', async () => {
		expect((await readBoundedBody(null, 10, () => undefined, 'tx')).length).to.equal(0);
	});
});
