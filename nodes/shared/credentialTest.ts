import type {
	ICredentialDataDecryptedObject,
	ICredentialTestFunctions,
	ICredentialsDecrypted,
	INodeCredentialTestResult,
} from 'n8n-workflow';

import {
	getConfiguredAccounts,
	normalizeCredentialData,
	testHydroxideAccountConnection,
} from './protonHydroxideTransport';
import type { ProtonHydroxideCredentialData } from './types';

export async function runProtonHydroxideCredentialTest(
	this: ICredentialTestFunctions,
	credential: ICredentialsDecrypted<ICredentialDataDecryptedObject>,
): Promise<INodeCredentialTestResult> {
	try {
		const normalized = normalizeCredentialData(
			(credential.data ?? {}) as unknown as ProtonHydroxideCredentialData,
		);
		const accounts = getConfiguredAccounts(normalized);

		if (!accounts.length) {
			return {
				status: 'Error',
				message: 'Add at least one Proton account to this credential.',
			};
		}

		await testHydroxideAccountConnection(normalized, accounts[0]);
		return {
			status: 'OK',
			message: `Connection to Hydroxide IMAP succeeded for ${accounts[0].account.username}.`,
		};
	} catch (error) {
		return {
			status: 'Error',
			message:
				error instanceof Error
					? error.message
					: 'Unknown Proton Hydroxide connection error',
		};
	}
}
