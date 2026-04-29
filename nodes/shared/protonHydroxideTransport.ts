import { connect } from '@n8n/imap';
import type { ImapSimple } from '@n8n/imap';

import type {
	NormalizedProtonHydroxideCredential,
	ProtonHydroxideConnectionContext,
	ProtonHydroxideCredentialData,
} from './types';

const DEFAULT_HYDROXIDE_HOST = 'n8n-hydroxide';
const DEFAULT_HYDROXIDE_PORT = 1143;
const DEFAULT_CONNECTION_TIMEOUT_MS = 20_000;
const DEFAULT_AUTH_TIMEOUT_MS = 20_000;
const DEFAULT_SOCKET_TIMEOUT_MS = 30_000;
const DEFAULT_CONCURRENCY_LIMIT = 3;

export function normalizeCredentialData(
	raw: ProtonHydroxideCredentialData,
): NormalizedProtonHydroxideCredential {
	const accounts = (raw.accounts?.account ?? [])
		.map((account) => ({
			label: `${account.label ?? ''}`.trim(),
			username: `${account.username ?? ''}`.trim(),
			password: `${account.password ?? ''}`,
			notes: account.notes ? `${account.notes}`.trim() : undefined,
		}))
		.filter((account) => account.label && account.username && account.password);

	return {
		hydroxide: {
			host:
				`${raw.hydroxideHost ?? DEFAULT_HYDROXIDE_HOST}`.trim() || DEFAULT_HYDROXIDE_HOST,
			port: Number(raw.hydroxidePort ?? DEFAULT_HYDROXIDE_PORT),
			connectionTimeoutMs: Number(raw.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS),
			authTimeoutMs: Number(raw.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS),
			socketTimeoutMs: Number(raw.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS),
			concurrencyLimit: Math.max(
				1,
				Number(raw.concurrencyLimit ?? DEFAULT_CONCURRENCY_LIMIT),
			),
		},
		accounts,
	};
}

export function getConfiguredAccounts(
	credential: NormalizedProtonHydroxideCredential,
): ProtonHydroxideConnectionContext[] {
	return credential.accounts.map((account, index) => {
		const accountKey = `${account.label}::${account.username}`.toLowerCase();

		return {
			account,
			accountIndex: index,
			accountKey,
			mailbox: 'INBOX',
		};
	});
}

export function getAccountByKey(
	credential: NormalizedProtonHydroxideCredential,
	accountKey: string,
): ProtonHydroxideConnectionContext | undefined {
	return getConfiguredAccounts(credential).find((account) => account.accountKey === accountKey);
}

export async function connectHydroxideAccount(
	credential: NormalizedProtonHydroxideCredential,
	context: ProtonHydroxideConnectionContext,
): Promise<ImapSimple> {
	return await connect({
		imap: {
			user: context.account.username,
			password: context.account.password,
			host: credential.hydroxide.host,
			port: credential.hydroxide.port,
			tls: false,
			connTimeout: credential.hydroxide.connectionTimeoutMs,
			authTimeout: credential.hydroxide.authTimeoutMs,
			socketTimeout: credential.hydroxide.socketTimeoutMs,
		} as never,
	});
}

export async function testHydroxideAccountConnection(
	credential: NormalizedProtonHydroxideCredential,
	context: ProtonHydroxideConnectionContext,
): Promise<void> {
	const connection = await connectHydroxideAccount(credential, context);

	try {
		await connection.getBoxes();
	} finally {
		connection.end();
	}
}

export async function withHydroxideConnection<T>(
	credential: NormalizedProtonHydroxideCredential,
	context: ProtonHydroxideConnectionContext,
	callback: (connection: ImapSimple) => Promise<T>,
): Promise<T> {
	const connection = await connectHydroxideAccount(credential, context);

	try {
		return await callback(connection);
	} finally {
		connection.end();
	}
}

export async function mapWithConcurrency<T, R>(
	items: T[],
	concurrency: number,
	task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let cursor = 0;

	const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
		while (true) {
			const current = cursor;
			cursor += 1;
			if (current >= items.length) {
				return;
			}
			results[current] = await task(items[current], current);
		}
	});

	await Promise.all(workers);
	return results;
}

export function ensureMailboxName(mailbox?: string): string {
	return mailbox?.trim() || 'INBOX';
}

export function parseCustomEmailRules(value?: string): Array<string | [string, string]> {
	if (!value?.trim()) {
		return ['UNSEEN', 'UNFLAGGED'];
	}

	const parsed = JSON.parse(value) as Array<string | [string, string]>;
	if (!Array.isArray(parsed)) {
		throw new Error('Custom email rules must be a JSON array');
	}

	return parsed;
}
