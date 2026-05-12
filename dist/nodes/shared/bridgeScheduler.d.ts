export interface ScheduledBridgeTaskOptions<T> {
    bridgeKey: string;
    dedupeKey: string;
    nodeName: string;
    accountLabel: string;
    mailbox: string;
    run: () => Promise<T>;
    probe?: () => Promise<void>;
    cooldownMs?: number;
    gapMs?: number;
}
export type ScheduledBridgeTaskResult<T> = {
    kind: 'executed';
    value: T;
    durationMs: number;
    bridgeFailures: number;
    queueDepth: number;
    coalescedRequests: number;
} | {
    kind: 'coalesced' | 'cooldown' | 'bridge-error';
    durationMs?: number;
    bridgeFailures: number;
    queueDepth: number;
    coalescedRequests: number;
    reason?: string;
};
export interface BridgeStatusSnapshot {
    bridgeFailures: number;
    queueDepth: number;
    coalescedRequests: number;
    status: 'idle' | 'busy' | 'healthy' | 'suspect' | 'cooldown' | 'recovering' | 'recovered';
    lastError?: string;
}
export declare function scheduleBridgeTask<T>(options: ScheduledBridgeTaskOptions<T>): Promise<ScheduledBridgeTaskResult<T>>;
export declare function getBridgeStatusSnapshot(bridgeKey: string): BridgeStatusSnapshot;
