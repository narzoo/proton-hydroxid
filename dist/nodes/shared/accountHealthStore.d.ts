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
export declare function heartbeatAccountHealthMonitor(): void;
export declare function shouldAttemptAccount(identity: AccountHealthIdentity): AccountAttemptDecision;
export declare function recordAccountAuthFailure(identity: AccountHealthIdentity, error: unknown): AccountHealthRecord;
export declare function recordAccountSuccess(identity: AccountHealthIdentity): AccountHealthRecord | undefined;
export declare function recordBridgeTimeoutHealthEvent(input: BridgeTimeoutHealthEventInput): void;
export declare function recordBridgeRecoveryHealthEvent(input: BridgeRecoveryHealthEventInput): void;
export declare function resetAccountHealthStoreForTests(): void;
