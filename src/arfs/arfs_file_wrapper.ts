import { randomBytes } from 'crypto';
import {
	accessSync,
	chmodSync,
	constants as fsConstants,
	createWriteStream,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	Stats,
	statSync
} from 'fs';
import {
	basename,
	dirname,
	isAbsolute,
	join as joinPath,
	relative as relativePath,
	resolve as resolveAbsolutePath,
	sep
} from 'path';
import { Duplex, pipeline, Readable } from 'stream';
import { promisify } from 'util';
import {
	ByteCount,
	DataContentType,
	UnixTime,
	MANIFEST_CONTENT_TYPE,
	Manifest,
	ManifestPathMap,
	TransactionID,
	EntityID,
	EntityType,
	PRIVATE_CONTENT_TYPE
} from '../types';
import { errorOnConflict, skipOnConflicts, upsertOnConflicts } from '../types';
import { alphabeticalOrder } from '../utils/sort_functions';
import { encryptedDataSize, extToMime } from '../utils/common_browser';
import { ArFSPrivateFile, ArFSPublicFile, ArFSWithPath } from './arfs_entities';
import { ArFSPublicFileWithPaths, ArFSPublicFolderWithPaths } from './arfs_entities';
import { assertCustomMetaData, CustomMetaData } from '../types/custom_metadata_types';
import { SourceUri } from '../types/types';
import { defaultArweaveGatewayPath } from '../utils/constants';
import { renameWithRetry } from '../utils/rename_with_retry';

const pipelinePromise = promisify(pipeline);

type BaseName = string;
type LocalEntityPath = string;

/**
 *  Fs + Node implementation file size limitations -- tested on MacOS Sep 27, 2021
 *
 *  Public : 2147483647 bytes
 *  Private: 2147483646 bytes
 */
const maxFileSize = new ByteCount(2_147_483_646);

export interface FileInfo {
	dataContentType: DataContentType;
	lastModifiedDateMS: UnixTime;
	fileSize: ByteCount;
}

export function resolveEntityPathToLocalSourceUri(entityPath: LocalEntityPath): SourceUri {
	return `file://${resolveAbsolutePath(entityPath)}`;
}

/**
 * Reads stats of a file or folder  and constructs a File or Folder wrapper class
 *
 * @remarks import and use `isFolder` type-guard to later determine whether a folder or file
 *
 * @example
 *
 * const fileOrFolder = wrapFileOrFolder(myFilePath);
 *
 * if (isFolder(fileOrFolder)) {
 * 	// Type is: Folder
 * } else {
 * 	// Type is: File
 * }
 *
 */
export function wrapFileOrFolder(
	fileOrFolderPath: LocalEntityPath,
	customContentType?: DataContentType,
	customMetaData?: CustomMetaData
): ArFSFileToUpload | ArFSFolderToUpload {
	const entityStats = statSync(fileOrFolderPath);

	if (entityStats.isDirectory()) {
		return new ArFSFolderToUpload(fileOrFolderPath, entityStats, customMetaData);
	}

	return new ArFSFileToUpload(fileOrFolderPath, entityStats, customContentType, customMetaData);
}

/** Type-guard function to determine if returned class is a File or Folder */
export function isFolder(fileOrFolder: ArFSDataToUpload | ArFSFolderToUpload): fileOrFolder is ArFSFolderToUpload {
	return fileOrFolder instanceof ArFSFolderToUpload;
}

export abstract class ArFSBaseEntityToUpload {
	abstract getBaseName(): BaseName;
	abstract readonly entityType: EntityType;

	// Source URI is optional when an upload has no local or remote source (manifest use case). It remains
	// non-abstract so classes can choose not have to implement it, which will default the value to undefined
	readonly sourceUri?: SourceUri;

	readonly customMetaData?: CustomMetaData;

	destName?: string;
	existingId?: EntityID;

	public get destinationBaseName(): string {
		return this.destName ?? this.getBaseName();
	}

	constructor() {
		if (this.customMetaData !== undefined) {
			assertCustomMetaData(this.customMetaData);
		}
	}
}

export abstract class ArFSDataToUpload extends ArFSBaseEntityToUpload {
	abstract gatherFileInfo(): FileInfo;
	abstract getFileDataBuffer(): Buffer;

	abstract readonly contentType: DataContentType;
	abstract readonly lastModifiedDate: UnixTime;
	abstract readonly size: ByteCount;

	conflictResolution?: FileConflictResolution;
	readonly customContentType?: DataContentType;

	readonly entityType = 'file';
}

export class ArFSManifestToUpload extends ArFSDataToUpload {
	manifest: Manifest;
	lastModifiedDateMS: UnixTime;

	constructor(
		public readonly folderToGenManifest: (ArFSPublicFolderWithPaths | ArFSPublicFileWithPaths)[],
		public readonly destManifestName: string,
		public readonly customMetaData?: CustomMetaData
	) {
		super();

		const sortedChildren = folderToGenManifest.sort((a, b) => alphabeticalOrder(a.path, b.path));
		const baseFolderPath = sortedChildren[0].path;

		// TODO: Fix base types so deleting un-used values is not necessary; Tickets: PE-525 + PE-556
		const castedChildren = sortedChildren as Partial<ArFSPublicFolderWithPaths | ArFSPublicFileWithPaths>[];
		castedChildren.map((fileOrFolderMetaData) => {
			if (fileOrFolderMetaData.entityType === 'folder') {
				delete fileOrFolderMetaData.lastModifiedDate;
				delete fileOrFolderMetaData.size;
				delete fileOrFolderMetaData.dataTxId;
				delete fileOrFolderMetaData.dataContentType;
			}
		});

		// TURN SORTED CHILDREN INTO MANIFEST
		// Deduplicate files by dataTxId - keep only unique data transactions
		const uniqueFiles = new Map<string, Partial<ArFSPublicFolderWithPaths | ArFSPublicFileWithPaths>>();

		castedChildren.forEach((child) => {
			if (child.dataTxId && child.path && child.dataContentType !== MANIFEST_CONTENT_TYPE) {
				// Only include files whose path starts with the base folder path
				if (!child.path.startsWith(baseFolderPath)) {
					return;
				}

				const dataTxIdStr = `${child.dataTxId}`;
				const existing = uniqueFiles.get(dataTxIdStr);

				// Keep the entity with the highest unixTime (latest revision)
				if (!existing || (child.unixTime && existing.unixTime && child.unixTime > existing.unixTime)) {
					uniqueFiles.set(dataTxIdStr, child);
				}
			}
		});

		// Build path map from deduplicated files
		const pathMap: ManifestPathMap = {};
		uniqueFiles.forEach((child) => {
			if (child.dataTxId && child.path) {
				const path = child.path
					// Slice off base folder path and the leading "/" so manifest URLs path correctly
					.slice(baseFolderPath.length + 1)
					// Replace spaces with underscores for sharing links
					.replace(/ /g, '_');

				pathMap[path] = { id: `${child.dataTxId}` };
			}
		});

		if (Object.keys(pathMap).length === 0) {
			throw new Error('Cannot construct a manifest of a folder that has no file entities!');
		}

		// Use index.html in the specified folder if it exists, otherwise show first file found
		const indexPath = Object.keys(pathMap).includes(`index.html`) ? `index.html` : Object.keys(pathMap)[0];

		this.manifest = {
			manifest: 'arweave/paths',
			version: '0.1.0',
			index: {
				path: indexPath
			},
			paths: pathMap
		};

		// Create new current unix, as we just created this manifest
		this.lastModifiedDateMS = new UnixTime(Date.now());
	}

	public getLinksOutput(dataTxId: TransactionID, gateway = new URL(defaultArweaveGatewayPath)): string[] {
		const allPaths = Object.keys(this.manifest.paths);

		const encodedPaths = allPaths.map((path) =>
			path
				// Split each path by `/` to avoid encoding the separation between folders and files
				.split('/')
				// Encode file/folder names for URL safe links
				.map((path) => encodeURIComponent(path))
				// Rejoin the paths
				.join('/')
		);

		const pathsToFiles = encodedPaths.map((encodedPath) => `${gateway.href}${dataTxId}/${encodedPath}`);
		const pathToManifestTx = `${gateway.href}${dataTxId}`;

		return [pathToManifestTx, ...pathsToFiles];
	}

	public gatherFileInfo(): FileInfo {
		return { dataContentType: this.contentType, lastModifiedDateMS: this.lastModifiedDateMS, fileSize: this.size };
	}

	public get contentType(): DataContentType {
		return this.customContentType ?? MANIFEST_CONTENT_TYPE;
	}

	public getBaseName(): BaseName {
		return this.destName ?? this.destManifestName;
	}

	public getFileDataBuffer(): Buffer {
		return Buffer.from(JSON.stringify(this.manifest));
	}

	public get size(): ByteCount {
		return new ByteCount(Buffer.byteLength(JSON.stringify(this.manifest)));
	}

	public get lastModifiedDate(): UnixTime {
		return this.lastModifiedDateMS;
	}
}

export type FolderConflictResolution = typeof skipOnConflicts | typeof errorOnConflict | undefined;
export type FileConflictResolution = FolderConflictResolution | typeof upsertOnConflicts;

export class ArFSFileToUpload extends ArFSDataToUpload {
	constructor(
		public readonly filePath: LocalEntityPath,
		public readonly fileStats: Stats,
		public readonly customContentType?: DataContentType,
		public readonly customMetaData?: CustomMetaData
	) {
		super();
		if (+this.fileStats.size > +maxFileSize) {
			throw new Error(`Files greater than "${maxFileSize}" bytes are not yet supported!`);
		}
	}

	public readonly sourceUri = resolveEntityPathToLocalSourceUri(this.filePath);

	public gatherFileInfo(): FileInfo {
		const dataContentType = this.contentType;
		const lastModifiedDateMS = this.lastModifiedDate;
		const fileSize = this.size;

		return { dataContentType, lastModifiedDateMS, fileSize };
	}

	public get size(): ByteCount {
		return new ByteCount(this.fileStats.size);
	}

	public get lastModifiedDate(): UnixTime {
		return new UnixTime(Math.floor(this.fileStats.mtimeMs));
	}

	public getFileDataBuffer(): Buffer {
		return readFileSync(this.filePath);
	}

	public get contentType(): DataContentType {
		if (this.customContentType) {
			return this.customContentType;
		}

		const mimeType = extToMime(this.filePath);

		if (mimeType === 'unknown') {
			// If mime type cannot be derived from the file extension, use octet stream content type
			return PRIVATE_CONTENT_TYPE;
		}
		return mimeType;
	}

	public getBaseName(): BaseName {
		return basename(this.filePath);
	}

	/** Computes the size of a private file encrypted with AES256-GCM */
	public encryptedDataSize(): ByteCount {
		return encryptedDataSize(this.size);
	}
}

export class ArFSFolderToUpload extends ArFSBaseEntityToUpload {
	files: ArFSFileToUpload[] = [];
	folders: ArFSFolderToUpload[] = [];

	conflictResolution: FolderConflictResolution = undefined;

	public readonly entityType = 'folder';
	public readonly sourceUri = resolveEntityPathToLocalSourceUri(this.filePath);

	constructor(
		public readonly filePath: LocalEntityPath,
		public readonly fileStats: Stats,
		public readonly customMetaData?: CustomMetaData
	) {
		super();

		const entitiesInFolder = readdirSync(this.filePath);

		for (const entityPath of entitiesInFolder) {
			const absoluteEntityPath = joinPath(this.filePath, entityPath);
			const entityStats = statSync(absoluteEntityPath);

			if (entityStats.isDirectory()) {
				// Child is a folder, build a new folder which will construct it's own children
				const childFolder = new ArFSFolderToUpload(absoluteEntityPath, entityStats, customMetaData);
				this.folders.push(childFolder);
			} else {
				// Child is a file, build a new file
				const childFile = new ArFSFileToUpload(absoluteEntityPath, entityStats, undefined, customMetaData);
				if (childFile.getBaseName() !== '.DS_Store') {
					this.files.push(childFile);
				}
			}
		}
	}

	public getBaseName(): BaseName {
		return basename(this.filePath);
	}

	getTotalByteCount(encrypted = false): ByteCount {
		let totalByteCount = 0;

		for (const file of this.files) {
			totalByteCount += encrypted ? +file.encryptedDataSize() : file.fileStats.size;
		}
		for (const folder of this.folders) {
			totalByteCount += +folder.getTotalByteCount(encrypted);
		}

		return new ByteCount(totalByteCount);
	}

	public getContentToUploadCounts(): { numFiles: number; numFolders: number } {
		let numFiles = 0;
		let numFolders = 0;

		// There is no existing ID. We will create this folder
		if (!this.existingId) {
			numFolders++;
		}

		for (let i = 0; i < this.files.length; i++) {
			numFiles++;
		}
		for (const folder of this.folders) {
			const contentCounts = folder.getContentToUploadCounts();
			numFiles += contentCounts.numFiles;
			numFolders += contentCounts.numFolders;
		}

		return { numFiles, numFolders };
	}
}

/** The temporary files of downloads being written. */
const downloadsInProgress = new Set<string>();

/**
 * Removes the temporary file of every download still being written, synchronously. A download is written to
 * a temporary file and moved into place only once complete and verified, so an interrupted one leaves its
 * unverified part behind in that file. An application that handles SIGINT or SIGTERM can call this from its
 * handler before it exits. The library installs no signal handler of its own.
 */
export function removeDownloadsInProgress(): void {
	for (const tempPath of downloadsInProgress) {
		try {
			rmSync(tempPath, { force: true });
			downloadsInProgress.delete(tempPath);
		} catch {
			// Kept, so a later call can try again
		}
	}
}

/** Symbolic links followed before a target is given up on, as the operating systems do. */
const maxSymlinkHops = 40;

/** A separator at the end of a path: what it names must be a folder. */
const trailingSeparator = process.platform === 'win32' ? /[\\/]$/ : /\/$/;

/**
 * The file a download replaces, in its real folder, so the temporary file sits beside it and the final
 * rename stays on one file system. A symbolic link at [path] is kept, and the file it points to is replaced.
 * The system resolves every folder on the way (`realpathSync.native`), so a `..` after a link goes where a
 * direct write would go. Only the last part is looked at here: a link is followed, and a file not there yet
 * is the file the download creates. Nothing is created before the download finishes.
 */
function writeTargetOf(path: string): string {
	let current = path;
	for (let hops = 0; hops <= maxSymlinkHops; hops++) {
		const name = basename(current);
		if (trailingSeparator.test(current) || name === '' || name === '.' || name === '..') {
			throw Object.assign(new Error(`ENOTDIR: '${path}' names a folder, not a file`), { code: 'ENOTDIR', path });
		}
		const folder = realpathSync.native(dirname(current));
		const candidate = joinPath(folder, name);
		let isLink: boolean;
		try {
			isLink = lstatSync(candidate).isSymbolicLink();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return candidate; // A new file
			throw error;
		}
		if (!isLink) return candidate;
		const linkTarget = readlinkSync(candidate);
		// Joined as text, not normalized: the next pass has the system resolve its folders
		current = isAbsolute(linkTarget) ? linkTarget : `${folder}${sep}${linkTarget}`;
	}
	throw Object.assign(new Error(`ELOOP: too many symbolic links, '${path}'`), { code: 'ELOOP', path });
}

/**
 * The read, write and execute bits of the file at [path], or undefined when there is none. Never setuid,
 * setgid or sticky: a direct write by an unprivileged process clears setuid and setgid, and downloaded
 * data never takes them on.
 */
function permissionsOf(path: string): number | undefined {
	try {
		return statSync(path).mode & 0o777;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
		throw error;
	}
}

export abstract class ArFSFileToDownload {
	constructor(
		readonly fileEntity: ArFSPublicFile | ArFSPrivateFile,
		readonly dataStream: Readable,
		readonly localFilePath: string
	) {}

	abstract write(): Promise<void>;

	/**
	 * Writes the download to a temporary file in the target's folder and moves it over [localFilePath] only
	 * once the streams finish: for private GCM data, once the authentication tag has verified. A download
	 * that fails leaves a file already at [localFilePath] as it was, and removes its temporary file. If the
	 * system refuses that removal (the folder's permissions changed meanwhile, say), the temporary file stays
	 * tracked, and {@link removeDownloadsInProgress} removes it once it can: call it again then. A process
	 * that is killed mid-download leaves its temporary file (`.ardrive-<random>.download`), unless it calls
	 * {@link removeDownloadsInProgress} as it exits.
	 */
	protected async writeAtomically(transform?: Duplex): Promise<void> {
		let target: string;
		let tempPath: string;
		let fd: number;
		try {
			target = writeTargetOf(this.localFilePath);
			const existing = permissionsOf(target) !== undefined;
			if (existing) {
				// A file that could not be written in place is not replaced either
				accessSync(target, fsConstants.W_OK);
			}
			// A short name of its own, so any name the target can have still works
			tempPath = joinPath(dirname(target), `.ardrive-${randomBytes(8).toString('hex')}.download`);
			// Created here, before anything else runs, so removeDownloadsInProgress always finds it. Replacing a
			// file, it starts readable by its owner alone and takes that file's permissions before it moves.
			fd = openSync(tempPath, 'wx', existing ? 0o600 : 0o666);
		} catch (error) {
			// Refused before the streams were piped: nothing else closes them
			this.dataStream.destroy();
			transform?.destroy();
			throw error;
		}
		downloadsInProgress.add(tempPath);
		let settled = false;
		try {
			const writeStream = createWriteStream(tempPath, { fd }); // TODO: wrap 'fs' in a browser-safe class
			await (transform
				? pipelinePromise(this.dataStream, transform, writeStream)
				: pipelinePromise(this.dataStream, writeStream));
			// The permissions the target has now, not when the download began: one changed meanwhile is kept
			const permissions = permissionsOf(target);
			if (permissions !== undefined) chmodSync(tempPath, permissions);
			await renameWithRetry(tempPath, target);
			settled = true;
		} catch (error) {
			try {
				rmSync(tempPath, { force: true });
				settled = true;
			} catch {
				// Left tracked, so removeDownloadsInProgress can try again. The download's own error is reported.
			}
			throw error;
		} finally {
			if (settled) downloadsInProgress.delete(tempPath);
			this.setLastModifiedDate();
		}
	}

	// FIXME: make it compatible with Windows
	protected setLastModifiedDate = (): void => {
		// update the last-modified-date
		// const remoteFileLastModifiedDate = Math.ceil(+this.fileEntity.lastModifiedDate / 1000);
		// const accessTime = Date.now();
		// utimesSync(this.localFilePath, accessTime, remoteFileLastModifiedDate);
	};
}

export class ArFSPublicFileToDownload extends ArFSFileToDownload {
	constructor(fileEntity: ArFSPublicFile, dataStream: Readable, localFilePath: string) {
		super(fileEntity, dataStream, localFilePath);
	}

	async write(): Promise<void> {
		return this.writeAtomically();
	}
}

export class ArFSPrivateFileToDownload extends ArFSFileToDownload {
	constructor(
		fileEntity: ArFSPrivateFile,
		dataStream: Readable,
		localFilePath: string,
		private readonly decryptingStream: Duplex
	) {
		super(fileEntity, dataStream, localFilePath);
	}

	async write(): Promise<void> {
		return this.writeAtomically(this.decryptingStream);
	}
}

export class ArFSFolderToDownload<P extends ArFSWithPath> {
	constructor(
		readonly folderWithPaths: P,
		protected readonly customBaseName?: string
	) {}

	getRelativePathOf(childPath: string): string {
		const treeRootPath = this.folderWithPaths.path;
		const treeRootParentPath = dirname(treeRootPath);
		if (this.customBaseName) {
			return joinPath(this.customBaseName, relativePath(treeRootPath, childPath));
		} else {
			return relativePath(treeRootParentPath, childPath);
		}
	}

	ensureFolderExistence(folderPath: string, recursive = false): void {
		try {
			const stat = statSync(folderPath);
			if (!stat.isDirectory()) {
				// FIXME: this error will be caught by the try..catch
				throw new Error(`Path is not a directory: "${folderPath}"`);
			}
		} catch {
			mkdirSync(folderPath, { recursive });
		}
	}
}
