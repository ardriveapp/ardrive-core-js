import Arweave from 'arweave';
import { expect } from 'chai';
import { AddressInfo } from 'net';
import { Server, createServer } from 'http';
import { Readable } from 'stream';
import { stubTxID } from '../../tests/stubs';
import { ArFSDAOAnonymous } from './arfsdao_anonymous';

/**
 * A public file's data is the bytes posted. At `/<txId>` a gateway resolves an Arweave manifest and serves the
 * page it points to, so a manifest uploaded as a file must be read from `/raw/<txId>`.
 */
describe('ArFSDAOAnonymous.getPublicDataStream', () => {
	const manifest = '{"manifest":"arweave/paths","version":"0.2.0","index":{"path":"index.html"},"paths":{}}';
	const page = '<html>the page the manifest points to</html>';
	let server: Server;
	let requested: string[];
	let hasRaw: boolean;
	let dao: ArFSDAOAnonymous;

	const read = async (stream: Readable) => {
		const chunks: Buffer[] = [];
		for await (const chunk of stream) chunks.push(Buffer.from(chunk));
		return Buffer.concat(chunks).toString();
	};

	before(async () => {
		server = createServer((req, res) => {
			requested.push(req.url ?? '');
			if (req.url === `/raw/${stubTxID}` && hasRaw) return void res.end(manifest);
			if (req.url === `/${stubTxID}`) return void res.end(page);
			res.statusCode = 404;
			res.end('not found');
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as AddressInfo;
		dao = new ArFSDAOAnonymous(Arweave.init({ host: '127.0.0.1', port, protocol: 'http' }));
	});
	after(() => new Promise((resolve) => server.close(resolve)));
	beforeEach(() => {
		requested = [];
		hasRaw = true;
	});

	it('reads the bytes posted, not the page a manifest points to', async () => {
		expect(await read(await dao.getPublicDataStream(stubTxID))).to.equal(manifest);
		expect(requested).to.deep.equal([`/raw/${stubTxID}`]);
	});

	it('asks a gateway without /raw/ for the transaction', async () => {
		hasRaw = false;
		expect(await read(await dao.getPublicDataStream(stubTxID))).to.equal(page);
		expect(requested).to.deep.equal([`/raw/${stubTxID}`, `/${stubTxID}`]);
	});
});
