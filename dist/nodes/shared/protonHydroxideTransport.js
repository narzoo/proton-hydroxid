"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeCredentialData = normalizeCredentialData;
exports.getConfiguredAccounts = getConfiguredAccounts;
exports.getAccountByKey = getAccountByKey;
exports.connectHydroxideAccount = connectHydroxideAccount;
exports.testHydroxideAccountConnection = testHydroxideAccountConnection;
exports.withHydroxideConnection = withHydroxideConnection;
exports.mapWithConcurrency = mapWithConcurrency;
exports.ensureMailboxName = ensureMailboxName;
exports.parseCustomEmailRules = parseCustomEmailRules;
const imap_1 = require("@n8n/imap");
const DEFAULT_HYDROXIDE_HOST = 'n8n-hydroxide';
const DEFAULT_HYDROXIDE_PORT = 1143;
const DEFAULT_CONNECTION_TIMEOUT_MS = 45_000;
const DEFAULT_AUTH_TIMEOUT_MS = 45_000;
const DEFAULT_SOCKET_TIMEOUT_MS = 60_000;
const DEFAULT_CONCURRENCY_LIMIT = 1;
function normalizeCredentialData(raw) {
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
            host: `${raw.hydroxideHost ?? DEFAULT_HYDROXIDE_HOST}`.trim() || DEFAULT_HYDROXIDE_HOST,
            port: Number(raw.hydroxidePort ?? DEFAULT_HYDROXIDE_PORT),
            connectionTimeoutMs: Number(raw.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS),
            authTimeoutMs: Number(raw.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS),
            socketTimeoutMs: Number(raw.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS),
            concurrencyLimit: Math.max(1, Number(raw.concurrencyLimit ?? DEFAULT_CONCURRENCY_LIMIT)),
        },
        accounts,
    };
}
function getConfiguredAccounts(credential) {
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
function getAccountByKey(credential, accountKey) {
    return getConfiguredAccounts(credential).find((account) => account.accountKey === accountKey);
}
async function connectHydroxideAccount(credential, context) {
    return await (0, imap_1.connect)({
        imap: {
            user: context.account.username,
            password: context.account.password,
            host: credential.hydroxide.host,
            port: credential.hydroxide.port,
            tls: false,
            connTimeout: credential.hydroxide.connectionTimeoutMs,
            authTimeout: credential.hydroxide.authTimeoutMs,
            socketTimeout: credential.hydroxide.socketTimeoutMs,
        },
    });
}
async function testHydroxideAccountConnection(credential, context) {
    const connection = await connectHydroxideAccount(credential, context);
    try {
        await connection.getBoxes();
    }
    finally {
        connection.end();
    }
}
async function withHydroxideConnection(credential, context, callback) {
    const connection = await connectHydroxideAccount(credential, context);
    try {
        return await callback(connection);
    }
    finally {
        connection.end();
    }
}
async function mapWithConcurrency(items, concurrency, task) {
    const results = new Array(items.length);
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
function ensureMailboxName(mailbox) {
    return mailbox?.trim() || 'INBOX';
}
function parseCustomEmailRules(value) {
    if (!value?.trim()) {
        return ['UNSEEN', 'UNFLAGGED'];
    }
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) {
        throw new Error('Custom email rules must be a JSON array');
    }
    return parsed;
}
//# sourceMappingURL=protonHydroxideTransport.js.map