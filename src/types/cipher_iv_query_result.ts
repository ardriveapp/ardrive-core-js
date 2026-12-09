import { TransactionID } from './transaction_id';
import { CipherIV } from './types';

export interface CipherIVQueryResult {
	txId: TransactionID;
	cipherIV: CipherIV;
	/**
	 * The on-chain `Cipher` tag of the data transaction (e.g. 'AES256-GCM' or 'AES256-CTR').
	 * Optional: absent for legacy data or callers that only queried the Cipher-IV; consumers
	 * treat an absent value as the AES256-GCM default.
	 */
	cipher?: string;
	/** The data transaction's `Drive-Key-Id` tag: which drive key its file key came from. Absent: the original. */
	driveKeyId?: string;
}
