import { createHash, randomUUID } from 'node:crypto';
import {
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const FAILURE_THRESHOLD = 5;
const STARTUP_GRACE_MS = 10 * 60_000;
const RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000];
const RETRY_LEASE_MS = 2 * 60_000;
const BRIDGE_EVENT_BUCKET_MS = 15 * 60_000;
const processStartedAt = Date.now();

export type AccountHealthStatus = 'pending' | 'quarantined' | 'recovered';

export interface AccountHealthRecord {
	key: string;
	bridge: string;
	account: string;
	label: string;
	status: AccountHealthStatus;
	consecutiveFailures: number;
	retryAttempt: number;
	reasonCode?: string;
	reason: string;
	firstFailureAt: string;
	lastFailureAt: string;
	lastSuccessAt?: string;
	quarantinedAt?: string;
	recoveredAt?: string;
	notifyAfter?: string;
	nextRetryAt?: string;
	retryLeaseUntil?: string;
	credentialFingerprint: string;
	eventId: string;
	awaitingRecovery?: boolean;
}

interface AccountHealthDocument {
	version: 1;
	updatedAt: string;
	processStartedAt: string;
	accounts: Record<string, AccountHealthRecord>;
	events: AccountHealthEvent[];
}

export interface AccountHealthEvent {
	eventId: string;
	type: 'quarantined' | 'recovered' | 'bridge_timeout' | 'bridge_cooldown' | 'bridge_recovered';
	accountKey?: string;
	account?: string;
	label?: string;
	bridge: string;
	nodeName?: string;
	mailbox?: string;
	bridgeFailures?: number;
	queueDepth?: number;
	coalescedRequests?: number;
	reasonCode?: string;
	reason: string;
	createdAt: string;
	notifyAfter: string;
	quarantinedAt?: string;
	recoveredAt?: string;
	nextRetryAt?: string;
}

export interface AccountHealthIdentity {
	bridgeKey: string;
	account: string;
	label: string;
	password: string;
}

export interface AccountAttemptDecision {
	allowed: boolean;
	status: AccountHealthStatus | 'healthy';
	reason?: string;
	nextRetryAt?: string;
}

export interface BridgeTimeoutHealthEventInput {
	bridgeKey: string;
	nodeName: string;
	accountLabel: string;
	mailbox: string;
	reason: string;
	kind: 'timeout' | 'cooldown';
	bridgeFailures: number;
	queueDepth: number;
	coalescedRequests: number;
}

export interface BridgeRecoveryHealthEventInput {
	bridgeKey: string;
	nodeName: string;
	accountLabel: string;
	mailbox: string;
	downtimeMs: number;
}

function getHealthFilePath(): string {
	if (process.env.PROTON_HEALTH_FILE?.trim()) {
		return process.env.PROTON_HEALTH_FILE.trim();
	}

	const n8nUserFolder = process.env.N8N_USER_FOLDER?.trim() || join(process.env.HOME || '.', '.n8n');
	return join(n8nUserFolder, 'proton-health', 'quarantine.json');
}

function emptyDocument(): AccountHealthDocument {
	return {
		version: 1,
		updatedAt: new Date().toISOString(),
		processStartedAt: new Date(processStartedAt).toISOString(),
		accounts: {},
		events: [],
	};
}

function readDocument(): AccountHealthDocument {
	const filePath = getHealthFilePath();

	try {
		const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<AccountHealthDocument>;
		return {
			version: 1,
			updatedAt: parsed.updatedAt || new Date().toISOString(),
			processStartedAt: parsed.processStartedAt || new Date(processStartedAt).toISOString(),
			accounts: parsed.accounts || {},
			events: parsed.events || [],
		};
	} catch {
		return emptyDocument();
	}
}

function appendEvent(document: AccountHealthDocument, event: AccountHealthEvent): void {
	if (document.events.some((existing) => existing.eventId === event.eventId)) {
		return;
	}

	document.events.push(event);
	if (document.events.length > 5_000) {
		document.events.splice(0, document.events.length - 5_000);
	}
}

function removeDeferredQuarantineEvent(
	document: AccountHealthDocument,
	record: AccountHealthRecord,
	now: number,
): boolean {
	const notifyAfter = record.notifyAfter ? Date.parse(record.notifyAfter) : 0;
	if (!notifyAfter || notifyAfter <= now) {
		return false;
	}

	document.events = document.events.filter((event) => event.eventId !== record.eventId);
	return true;
}

function writeDocument(document: AccountHealthDocument): void {
	const filePath = getHealthFilePath();
	const directory = dirname(filePath);
	mkdirSync(directory, { recursive: true, mode: 0o700 });

	document.updatedAt = new Date().toISOString();
	document.processStartedAt = new Date(processStartedAt).toISOString();

	const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	writeFileSync(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, {
		encoding: 'utf8',
		mode: 0o600,
	});
	renameSync(temporaryPath, filePath);
}

function accountKey(identity: AccountHealthIdentity): string {
	return createHash('sha256')
		.update(`${identity.bridgeKey}\0${identity.account.trim().toLowerCase()}`)
		.digest('hex');
}

function credentialFingerprint(identity: AccountHealthIdentity): string {
	return createHash('sha256').update(identity.password).digest('hex');
}

function extractReason(error: unknown): { code?: string; reason: string } {
	const reason = error instanceof Error ? error.message : String(error);
	const codeMatch = reason.match(/\[(\d+)\]/);
	return {
		code: codeMatch?.[1],
		reason,
	};
}

function retryDelay(retryAttempt: number): number {
	return RETRY_DELAYS_MS[Math.min(Math.max(retryAttempt, 0), RETRY_DELAYS_MS.length - 1)];
}

function bridgeEventBucket(now: number): number {
	return Math.floor(now / BRIDGE_EVENT_BUCKET_MS) * BRIDGE_EVENT_BUCKET_MS;
}

function bridgeEventKey(input: BridgeTimeoutHealthEventInput): string {
	return createHash('sha256')
		.update(
			`${input.bridgeKey}\0${input.nodeName}\0${input.accountLabel}\0${input.mailbox}\0${input.kind}`,
		)
		.digest('hex');
}

export function heartbeatAccountHealthMonitor(): void {
	const document = readDocument();
	writeDocument(document);
}

export function shouldAttemptAccount(identity: AccountHealthIdentity): AccountAttemptDecision {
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

export function recordAccountAuthFailure(
	identity: AccountHealthIdentity,
	error: unknown,
): AccountHealthRecord {
	const document = readDocument();
	const key = accountKey(identity);
	const fingerprint = credentialFingerprint(identity);
	const now = Date.now();
	const timestamp = new Date(now).toISOString();
	const parsedReason = extractReason(error);
	const previous = document.accounts[key];

	const isSameCredential = previous?.credentialFingerprint === fingerprint;
	const continuesFailureSequence =
		isSameCredential && (previous.status === 'pending' || previous.status === 'quarantined');
	const consecutiveFailures = continuesFailureSequence
		? previous.consecutiveFailures + 1
		: 1;
	const shouldQuarantine = consecutiveFailures >= FAILURE_THRESHOLD;
	const wasQuarantined = isSameCredential && previous.status === 'quarantined';
	const retryAttempt = wasQuarantined ? previous.retryAttempt + 1 : 0;
	const quarantinedAt = wasQuarantined ? previous.quarantinedAt : shouldQuarantine ? timestamp : undefined;
	const graceEndsAt = processStartedAt + STARTUP_GRACE_MS;

	const record: AccountHealthRecord = {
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
		eventId:
			wasQuarantined && previous.eventId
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

export function recordAccountSuccess(
	identity: AccountHealthIdentity,
): AccountHealthRecord | undefined {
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
			const recovered: AccountHealthRecord = {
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
	const recovered: AccountHealthRecord = {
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

export function recordBridgeTimeoutHealthEvent(input: BridgeTimeoutHealthEventInput): void {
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

export function recordBridgeRecoveryHealthEvent(input: BridgeRecoveryHealthEventInput): void {
	const document = readDocument();
	const now = new Date().toISOString();
	const eventId = `${createHash('sha256')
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

export function resetAccountHealthStoreForTests(): void {
	const filePath = getHealthFilePath();
	try {
		if (statSync(filePath).isFile()) {
			unlinkSync(filePath);
		}
	} catch {
		// The test store may not exist yet.
	}
}
