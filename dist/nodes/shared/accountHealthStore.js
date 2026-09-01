"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.heartbeatAccountHealthMonitor = heartbeatAccountHealthMonitor;
exports.shouldAttemptAccount = shouldAttemptAccount;
exports.recordAccountAuthFailure = recordAccountAuthFailure;
exports.recordAccountSuccess = recordAccountSuccess;
exports.recordBridgeTimeoutHealthEvent = recordBridgeTimeoutHealthEvent;
exports.recordBridgeRecoveryHealthEvent = recordBridgeRecoveryHealthEvent;
exports.resetAccountHealthStoreForTests = resetAccountHealthStoreForTests;
const node_crypto_1 = require("node:crypto");
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const FAILURE_THRESHOLD = 5;
const STARTUP_GRACE_MS = 10 * 60_000;
const RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000];
const RETRY_LEASE_MS = 2 * 60_000;
const BRIDGE_EVENT_BUCKET_MS = 15 * 60_000;
const processStartedAt = Date.now();
function getHealthFilePath() {
    if (process.env.PROTON_HEALTH_FILE?.trim()) {
        return process.env.PROTON_HEALTH_FILE.trim();
    }
    const n8nUserFolder = process.env.N8N_USER_FOLDER?.trim() || (0, node_path_1.join)(process.env.HOME || '.', '.n8n');
    return (0, node_path_1.join)(n8nUserFolder, 'proton-health', 'quarantine.json');
}
function emptyDocument() {
    return {
        version: 1,
        updatedAt: new Date().toISOString(),
        processStartedAt: new Date(processStartedAt).toISOString(),
        accounts: {},
        events: [],
    };
}
function readDocument() {
    const filePath = getHealthFilePath();
    try {
        const parsed = JSON.parse((0, node_fs_1.readFileSync)(filePath, 'utf8'));
        return {
            version: 1,
            updatedAt: parsed.updatedAt || new Date().toISOString(),
            processStartedAt: parsed.processStartedAt || new Date(processStartedAt).toISOString(),
            accounts: parsed.accounts || {},
            events: parsed.events || [],
        };
    }
    catch {
        return emptyDocument();
    }
}
function appendEvent(document, event) {
    if (document.events.some((existing) => existing.eventId === event.eventId)) {
        return;
    }
    document.events.push(event);
    if (document.events.length > 5_000) {
        document.events.splice(0, document.events.length - 5_000);
    }
}
function removeDeferredQuarantineEvent(document, record, now) {
    const notifyAfter = record.notifyAfter ? Date.parse(record.notifyAfter) : 0;
    if (!notifyAfter || notifyAfter <= now) {
        return false;
    }
    document.events = document.events.filter((event) => event.eventId !== record.eventId);
    return true;
}
function writeDocument(document) {
    const filePath = getHealthFilePath();
    const directory = (0, node_path_1.dirname)(filePath);
    (0, node_fs_1.mkdirSync)(directory, { recursive: true, mode: 0o700 });
    document.updatedAt = new Date().toISOString();
    document.processStartedAt = new Date(processStartedAt).toISOString();
    const temporaryPath = `${filePath}.${process.pid}.${(0, node_crypto_1.randomUUID)()}.tmp`;
    (0, node_fs_1.writeFileSync)(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
    });
    (0, node_fs_1.renameSync)(temporaryPath, filePath);
}
function accountKey(identity) {
    return (0, node_crypto_1.createHash)('sha256')
        .update(`${identity.bridgeKey}\0${identity.account.trim().toLowerCase()}`)
        .digest('hex');
}
function credentialFingerprint(identity) {
    return (0, node_crypto_1.createHash)('sha256').update(identity.password).digest('hex');
}
function extractReason(error) {
    const reason = error instanceof Error ? error.message : String(error);
    const codeMatch = reason.match(/\[(\d+)\]/);
    return {
        code: codeMatch?.[1],
        reason,
    };
}
function retryDelay(retryAttempt) {
    return RETRY_DELAYS_MS[Math.min(Math.max(retryAttempt, 0), RETRY_DELAYS_MS.length - 1)];
}
function bridgeEventBucket(now) {
    return Math.floor(now / BRIDGE_EVENT_BUCKET_MS) * BRIDGE_EVENT_BUCKET_MS;
}
function bridgeEventKey(input) {
    return (0, node_crypto_1.createHash)('sha256')
        .update(`${input.bridgeKey}\0${input.nodeName}\0${input.accountLabel}\0${input.mailbox}\0${input.kind}`)
        .digest('hex');
}
function heartbeatAccountHealthMonitor() {
    const document = readDocument();
    writeDocument(document);
}
function shouldAttemptAccount(identity) {
    const document = readDocument();
    const key = accountKey(identity);
    const record = document.accounts[key];
    if (!record) {
        return { allowed: true, status: 'healthy' };
    }
    const fingerprint = credentialFingerprint(identity);
    if (record.credentialFingerprint !== fingerprint) {
        const now = Date.now();
        const deferredEventRemoved = removeDeferredQuarantineEvent(document, record, now);
        document.accounts[key] = {
            ...record,
            status: 'pending',
            consecutiveFailures: 0,
            retryAttempt: 0,
            reasonCode: undefined,
            reason: 'Credential changed; awaiting a successful verification.',
            firstFailureAt: new Date(now).toISOString(),
            lastFailureAt: new Date(now).toISOString(),
            nextRetryAt: undefined,
            retryLeaseUntil: undefined,
            credentialFingerprint: fingerprint,
            awaitingRecovery: !deferredEventRemoved && record.status === 'quarantined',
        };
        writeDocument(document);
        return { allowed: true, status: 'healthy', reason: 'credential changed' };
    }
    if (record.status !== 'quarantined') {
        return { allowed: true, status: record.status };
    }
    const now = Date.now();
    const nextRetryAt = record.nextRetryAt ? Date.parse(record.nextRetryAt) : 0;
    const retryLeaseUntil = record.retryLeaseUntil ? Date.parse(record.retryLeaseUntil) : 0;
    if (nextRetryAt > now || retryLeaseUntil > now) {
        return {
            allowed: false,
            status: 'quarantined',
            reason: record.reason,
            nextRetryAt: record.nextRetryAt,
        };
    }
    record.retryLeaseUntil = new Date(now + RETRY_LEASE_MS).toISOString();
    writeDocument(document);
    return { allowed: true, status: 'quarantined', reason: 'scheduled recovery probe' };
}
function recordAccountAuthFailure(identity, error) {
    const document = readDocument();
    const key = accountKey(identity);
    const fingerprint = credentialFingerprint(identity);
    const now = Date.now();
    const timestamp = new Date(now).toISOString();
    const parsedReason = extractReason(error);
    const previous = document.accounts[key];
    const isSameCredential = previous?.credentialFingerprint === fingerprint;
    const continuesFailureSequence = isSameCredential && (previous.status === 'pending' || previous.status === 'quarantined');
    const consecutiveFailures = continuesFailureSequence
        ? previous.consecutiveFailures + 1
        : 1;
    const shouldQuarantine = consecutiveFailures >= FAILURE_THRESHOLD;
    const wasQuarantined = isSameCredential && previous.status === 'quarantined';
    const retryAttempt = wasQuarantined ? previous.retryAttempt + 1 : 0;
    const quarantinedAt = wasQuarantined ? previous.quarantinedAt : shouldQuarantine ? timestamp : undefined;
    const graceEndsAt = processStartedAt + STARTUP_GRACE_MS;
    const record = {
        key,
        bridge: identity.bridgeKey,
        account: identity.account,
        label: identity.label,
        status: shouldQuarantine ? 'quarantined' : 'pending',
        consecutiveFailures,
        retryAttempt,
        reasonCode: parsedReason.code,
        reason: parsedReason.reason,
        firstFailureAt: continuesFailureSequence ? previous.firstFailureAt : timestamp,
        lastFailureAt: timestamp,
        lastSuccessAt: previous?.lastSuccessAt,
        quarantinedAt,
        notifyAfter: shouldQuarantine
            ? previous?.notifyAfter || new Date(Math.max(now, graceEndsAt)).toISOString()
            : undefined,
        nextRetryAt: shouldQuarantine
            ? new Date(now + retryDelay(retryAttempt)).toISOString()
            : undefined,
        credentialFingerprint: fingerprint,
        eventId: wasQuarantined && previous.eventId
            ? previous.eventId
            : shouldQuarantine
                ? `${key}:quarantined:${timestamp}`
                : `${key}:pending:${timestamp}`,
        awaitingRecovery: previous?.awaitingRecovery,
    };
    document.accounts[key] = record;
    if (shouldQuarantine && !wasQuarantined) {
        appendEvent(document, {
            eventId: record.eventId,
            type: 'quarantined',
            accountKey: key,
            account: record.account,
            label: record.label,
            bridge: record.bridge,
            reasonCode: record.reasonCode,
            reason: record.reason,
            createdAt: timestamp,
            notifyAfter: record.notifyAfter || timestamp,
            quarantinedAt: record.quarantinedAt,
            nextRetryAt: record.nextRetryAt,
        });
    }
    writeDocument(document);
    return record;
}
function recordAccountSuccess(identity) {
    const document = readDocument();
    const key = accountKey(identity);
    const previous = document.accounts[key];
    if (!previous) {
        return undefined;
    }
    const fingerprint = credentialFingerprint(identity);
    if (previous.credentialFingerprint !== fingerprint || previous.status === 'pending') {
        if (previous.status === 'pending' && previous.awaitingRecovery) {
            const timestamp = new Date().toISOString();
            const recovered = {
                ...previous,
                status: 'recovered',
                consecutiveFailures: 0,
                retryAttempt: 0,
                lastSuccessAt: timestamp,
                recoveredAt: timestamp,
                nextRetryAt: undefined,
                retryLeaseUntil: undefined,
                awaitingRecovery: false,
                eventId: `${key}:recovered:${timestamp}`,
            };
            document.accounts[key] = recovered;
            appendEvent(document, {
                eventId: recovered.eventId,
                type: 'recovered',
                accountKey: key,
                account: recovered.account,
                label: recovered.label,
                bridge: recovered.bridge,
                reasonCode: recovered.reasonCode,
                reason: recovered.reason,
                createdAt: timestamp,
                notifyAfter: timestamp,
                quarantinedAt: recovered.quarantinedAt,
                recoveredAt: recovered.recoveredAt,
            });
            writeDocument(document);
            return recovered;
        }
        delete document.accounts[key];
        writeDocument(document);
        return undefined;
    }
    if (previous.status === 'recovered') {
        return previous;
    }
    if (previous.status === 'quarantined' && removeDeferredQuarantineEvent(document, previous, Date.now())) {
        delete document.accounts[key];
        writeDocument(document);
        return undefined;
    }
    const timestamp = new Date().toISOString();
    const recovered = {
        ...previous,
        status: 'recovered',
        consecutiveFailures: 0,
        retryAttempt: 0,
        lastSuccessAt: timestamp,
        recoveredAt: timestamp,
        nextRetryAt: undefined,
        retryLeaseUntil: undefined,
        eventId: `${key}:recovered:${timestamp}`,
    };
    document.accounts[key] = recovered;
    appendEvent(document, {
        eventId: recovered.eventId,
        type: 'recovered',
        accountKey: key,
        account: recovered.account,
        label: recovered.label,
        bridge: recovered.bridge,
        reasonCode: recovered.reasonCode,
        reason: recovered.reason,
        createdAt: timestamp,
        notifyAfter: timestamp,
        quarantinedAt: recovered.quarantinedAt,
        recoveredAt: recovered.recoveredAt,
    });
    writeDocument(document);
    return recovered;
}
function recordBridgeTimeoutHealthEvent(input) {
    const document = readDocument();
    const now = Date.now();
    const timestamp = new Date(now).toISOString();
    const eventKey = bridgeEventKey(input);
    const bucket = bridgeEventBucket(now);
    const type = input.kind === 'cooldown' ? 'bridge_cooldown' : 'bridge_timeout';
    const eventId = `${eventKey}:${type}:${new Date(bucket).toISOString()}`;
    appendEvent(document, {
        eventId,
        type,
        bridge: input.bridgeKey,
        nodeName: input.nodeName,
        label: input.accountLabel,
        mailbox: input.mailbox,
        bridgeFailures: input.bridgeFailures,
        queueDepth: input.queueDepth,
        coalescedRequests: input.coalescedRequests,
        reason: input.reason,
        createdAt: timestamp,
        notifyAfter: timestamp,
    });
    writeDocument(document);
}
function recordBridgeRecoveryHealthEvent(input) {
    const document = readDocument();
    const now = new Date().toISOString();
    const eventId = `${(0, node_crypto_1.createHash)('sha256')
        .update(`${input.bridgeKey}\0${input.nodeName}\0${input.accountLabel}\0${input.mailbox}`)
        .digest('hex')}:bridge_recovered:${now}`;
    appendEvent(document, {
        eventId,
        type: 'bridge_recovered',
        bridge: input.bridgeKey,
        nodeName: input.nodeName,
        label: input.accountLabel,
        mailbox: input.mailbox,
        reason: `Verified IMAP recovery after ${Math.max(0, Math.round(input.downtimeMs / 1000))} seconds of bridge cooldown.`,
        createdAt: now,
        notifyAfter: now,
    });
    writeDocument(document);
}
function resetAccountHealthStoreForTests() {
    const filePath = getHealthFilePath();
    try {
        if ((0, node_fs_1.statSync)(filePath).isFile()) {
            (0, node_fs_1.unlinkSync)(filePath);
        }
    }
    catch {
        // The test store may not exist yet.
    }
}
//# sourceMappingURL=accountHealthStore.js.map