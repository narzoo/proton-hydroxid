import { setTimeout as delay } from 'node:timers/promises';

import { recordBridgeRecoveryHealthEvent, recordBridgeTimeoutHealthEvent } from './accountHealthStore';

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

export type ScheduledBridgeTaskResult<T> =
	| {
			kind: 'executed';
			value: T;
			durationMs: number;
			bridgeFailures: number;
			queueDepth: number;
			coalescedRequests: number;
	  }
	| {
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
	status:
		| 'idle'
		| 'busy'
		| 'healthy'
		| 'suspect'
		| 'cooldown'
		| 'recovering'
		| 'recovered';
	lastError?: string;
}

interface BridgeTask<T> {
	dedupeKey: string;
	nodeName: string;
	accountLabel: string;
	mailbox: string;
	run: () => Promise<T>;
	probe?: () => Promise<void>;
	resolve: (value: ScheduledBridgeTaskResult<T>) => void;
	reject: (reason?: unknown) => void;
}

interface BridgeState {
	running: boolean;
	queueOrder: string[];
	queuedByKey: Map<string, BridgeTask<any>>;
	bridgeFailures: number;
	coalescedRequests: number;
	cooldownUntil: number;
	probeDueAt: number;
	probeInFlight: boolean;
	probe?: () => Promise<void>;
	probeLabel?: string;
	probeNodeName?: string;
	probeMailbox?: string;
	bridgeOutageStartedAt?: number;
	bridgeRecoveryPending: boolean;
	lastError?: string;
	lastStatus?: BridgeStatusSnapshot['status'];
	lastStatusMessage?: string;
	recentBridgeErrorLabels: Map<string, number>;
}

const DEFAULT_BRIDGE_COOLDOWN_MS = 30_000;
const DEFAULT_BRIDGE_GAP_MS = 750;
const DEFAULT_RECENT_BRIDGE_ERROR_WINDOW_MS = Math.max(
	1_000,
	Number(process.env.PROTON_BRIDGE_ERROR_WINDOW_MS ?? 2 * 60_000),
);
const bridgeStates = new Map<string, BridgeState>();

function getBridgeState(bridgeKey: string): BridgeState {
	let state = bridgeStates.get(bridgeKey);

	if (!state) {
		state = {
			running: false,
			queueOrder: [],
			queuedByKey: new Map(),
			bridgeFailures: 0,
			coalescedRequests: 0,
			cooldownUntil: 0,
			probeDueAt: 0,
			probeInFlight: false,
			recentBridgeErrorLabels: new Map(),
			bridgeRecoveryPending: false,
		};
		bridgeStates.set(bridgeKey, state);
	}

	return state;
}

function markBridgeOutage(state: BridgeState): void {
	state.bridgeOutageStartedAt ??= Date.now();
	state.bridgeRecoveryPending = true;
}

function recordVerifiedRecovery(bridgeKey: string, state: BridgeState, nodeName: string, accountLabel: string, mailbox: string): void {
	if (!state.bridgeRecoveryPending) return;
	try {
		recordBridgeRecoveryHealthEvent({ bridgeKey, nodeName, accountLabel, mailbox, downtimeMs: Date.now() - (state.bridgeOutageStartedAt ?? Date.now()) });
	} catch (error) {
		console.warn(`Proton Hydroxide bridge "${bridgeKey}" could not write recovery health event: ${error instanceof Error ? error.message : String(error)}`);
	}
	state.bridgeRecoveryPending = false;
	state.bridgeOutageStartedAt = undefined;
}

function pruneRecentBridgeErrorLabels(state: BridgeState, now = Date.now()): void {
	for (const [label, timestamp] of state.recentBridgeErrorLabels.entries()) {
		if (now - timestamp > DEFAULT_RECENT_BRIDGE_ERROR_WINDOW_MS) {
			state.recentBridgeErrorLabels.delete(label);
		}
	}
}

function markRecentBridgeError(state: BridgeState, accountLabel: string, now = Date.now()): number {
	pruneRecentBridgeErrorLabels(state, now);
	state.recentBridgeErrorLabels.set(accountLabel, now);
	return state.recentBridgeErrorLabels.size;
}

function clearBridgeErrorHistory(state: BridgeState): void {
	state.recentBridgeErrorLabels.clear();
}

function getQueueDepth(state: BridgeState): number {
	return state.queueOrder.length + (state.running ? 1 : 0);
}

function logStateOnce(
	bridgeKey: string,
	state: BridgeState,
	status: BridgeStatusSnapshot['status'],
	message: string,
) {
	if (state.lastStatus === status && state.lastStatusMessage === message) {
		return;
	}

	state.lastStatus = status;
	state.lastStatusMessage = message;
	const log = status === 'suspect' || status === 'cooldown' ? console.warn : console.info;
	log(`Proton Hydroxide bridge "${bridgeKey}" ${message}`);
}

function isBridgeLevelError(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	return [
		'connection timed out',
		'timeout',
		'econnrefused',
		'econnreset',
		'connection closed unexpectedly',
		'socket closed',
		'not connected',
	].some((needle) => message.includes(needle));
}

function isGlobalBridgeOutageError(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	return [
		'econnrefused',
		'not connected',
		'socket closed',
	].some((needle) => message.includes(needle));
}

function resolveCooldownTask<T>(
	task: BridgeTask<T>,
	state: BridgeState,
	reason: string,
) {
	task.resolve({
		kind: 'cooldown',
		bridgeFailures: state.bridgeFailures,
		queueDepth: getQueueDepth(state),
		coalescedRequests: state.coalescedRequests,
		reason,
	});
}

function drainQueueToCooldown(bridgeKey: string, state: BridgeState, reason: string) {
	for (const queuedKey of state.queueOrder.splice(0)) {
		const task = state.queuedByKey.get(queuedKey);
		state.queuedByKey.delete(queuedKey);
		if (task) {
			resolveCooldownTask(task, state, reason);
		}
	}

	logStateOnce(
		bridgeKey,
		state,
		'cooldown',
		`entered cooldown for ${Math.round((state.cooldownUntil - Date.now()) / 1000)}s after bridge timeout (bridgeFailures=${state.bridgeFailures}/1, queueDepth=${getQueueDepth(
			state,
		)}, coalescedRequests=${state.coalescedRequests}).`,
	);
}

function recordBridgeTimeoutEvent(
	bridgeKey: string,
	state: BridgeState,
	task: BridgeTask<any>,
	kind: 'timeout' | 'cooldown',
) {
	try {
		recordBridgeTimeoutHealthEvent({
			bridgeKey,
			nodeName: task.nodeName,
			accountLabel: task.accountLabel,
			mailbox: task.mailbox,
			reason: state.lastError || 'Bridge timeout',
			kind,
			bridgeFailures: state.bridgeFailures,
			queueDepth: getQueueDepth(state),
			coalescedRequests: state.coalescedRequests,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`Proton Hydroxide bridge "${bridgeKey}" could not write timeout health event: ${message}`);
	}
}

async function maybeProbeBridge(
	bridgeKey: string,
	state: BridgeState,
	fallbackProbe?: () => Promise<void>,
	fallbackLabel?: string,
): Promise<boolean> {
	if (!state.probeDueAt || state.probeDueAt > Date.now()) {
		return state.cooldownUntil <= Date.now();
	}

	if (state.probeInFlight) {
		return false;
	}

	if (!state.probe) {
		state.cooldownUntil = 0;
		state.probeDueAt = 0;
		logStateOnce(
			bridgeKey,
			state,
			'recovering',
			'cooldown expired with no canary probe available; allowing one live poll to re-check bridge health.',
		);
		return true;
	}

	state.probeInFlight = true;
	logStateOnce(
		bridgeKey,
		state,
		'recovering',
		`running canary probe with account "${state.probeLabel ?? 'unknown'}".`,
	);

	try {
		await state.probe();
		recordVerifiedRecovery(bridgeKey, state, state.probeNodeName ?? 'unknown', state.probeLabel ?? 'unknown', state.probeMailbox ?? 'unknown');
		state.bridgeFailures = 0;
		state.cooldownUntil = 0;
		state.probeDueAt = 0;
		state.coalescedRequests = 0;
		state.lastError = undefined;
		clearBridgeErrorHistory(state);
		logStateOnce(
			bridgeKey,
			state,
			'recovered',
			`recovered by canary probe${state.probeLabel ? ` using "${state.probeLabel}"` : ''}.`,
		);
		return true;
	} catch (error) {
		state.lastError = error instanceof Error ? error.message : String(error);

		// Avoid turning one flaky account into a single point of failure for the whole bridge.
		// If the current canary account fails but the live request gives us another probe
		// candidate, try that candidate once before keeping the bridge in cooldown.
		if (
			fallbackProbe &&
			fallbackLabel &&
			fallbackLabel !== state.probeLabel
		) {
			logStateOnce(
				bridgeKey,
				state,
				'recovering',
				`primary canary "${state.probeLabel ?? 'unknown'}" failed; trying fallback canary "${fallbackLabel}".`,
			);

			try {
				await fallbackProbe();
				recordVerifiedRecovery(bridgeKey, state, 'unknown', fallbackLabel, 'unknown');
				state.bridgeFailures = 0;
				state.cooldownUntil = 0;
				state.probeDueAt = 0;
				state.coalescedRequests = 0;
				state.lastError = undefined;
				clearBridgeErrorHistory(state);
				state.probe = fallbackProbe;
				state.probeLabel = fallbackLabel;
				logStateOnce(
					bridgeKey,
					state,
					'recovered',
					`recovered by fallback canary probe using "${fallbackLabel}".`,
				);
				return true;
			} catch (fallbackError) {
				const fallbackMessage =
					fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
				state.lastError = `${state.lastError}; fallback ${fallbackLabel}: ${fallbackMessage}`;
			}
		}

		state.bridgeFailures += 1;
		state.cooldownUntil = Date.now() + DEFAULT_BRIDGE_COOLDOWN_MS;
		state.probeDueAt = state.cooldownUntil;
		state.probe = undefined;
		state.probeLabel = undefined;
		logStateOnce(
			bridgeKey,
			state,
			'suspect',
			`canary probe failed${state.probeLabel ? ` for "${state.probeLabel}"` : ''}: ${state.lastError}`,
		);
		return false;
	} finally {
		state.probeInFlight = false;
	}
}

async function pumpBridgeQueue(bridgeKey: string, state: BridgeState, gapMs: number, cooldownMs: number) {
	if (state.running) {
		return;
	}

	state.running = true;

	try {
		while (state.queueOrder.length > 0) {
			const queuedKey = state.queueOrder.shift();
			if (!queuedKey) {
				continue;
			}

			const task = state.queuedByKey.get(queuedKey);
			state.queuedByKey.delete(queuedKey);
			if (!task) {
				continue;
			}

			const startedAt = Date.now();

			try {
				const value = await task.run();
				state.bridgeFailures = 0;
				state.cooldownUntil = 0;
				state.probeDueAt = 0;
				state.lastError = undefined;
				clearBridgeErrorHistory(state);

				if (task.probe) {
					state.probe = task.probe;
					state.probeLabel = task.accountLabel;
					state.probeNodeName = task.nodeName;
					state.probeMailbox = task.mailbox;
				}
				recordVerifiedRecovery(bridgeKey, state, task.nodeName, task.accountLabel, task.mailbox);

				logStateOnce(
					bridgeKey,
					state,
					'healthy',
					`healthy via ${task.nodeName} -> ${task.accountLabel} [${task.mailbox}] (queueDepth=${getQueueDepth(
						state,
					)}, coalescedRequests=${state.coalescedRequests}).`,
				);

				task.resolve({
					kind: 'executed',
					value,
					durationMs: Date.now() - startedAt,
					bridgeFailures: state.bridgeFailures,
					queueDepth: getQueueDepth(state),
					coalescedRequests: state.coalescedRequests,
				});
			} catch (error) {
				if (isBridgeLevelError(error)) {
					state.lastError = error instanceof Error ? error.message : String(error);
					const recentBridgeErrorAccounts = markRecentBridgeError(state, task.accountLabel);

					if (!isGlobalBridgeOutageError(error) && recentBridgeErrorAccounts < 3) {
						recordBridgeTimeoutEvent(bridgeKey, state, task, 'timeout');
						console.warn(
							`Proton Hydroxide bridge "${bridgeKey}" account "${task.accountLabel}" [${task.mailbox}] timed out; continuing with the remaining bridge queue (recentBridgeErrorAccounts=${recentBridgeErrorAccounts}/3, windowMs=${DEFAULT_RECENT_BRIDGE_ERROR_WINDOW_MS}).`,
						);
						task.resolve({
							kind: 'bridge-error',
							durationMs: Date.now() - startedAt,
							bridgeFailures: state.bridgeFailures,
							queueDepth: getQueueDepth(state),
							coalescedRequests: state.coalescedRequests,
							reason: state.lastError,
						});
						continue;
					}

					state.bridgeFailures += 1;
					markBridgeOutage(state);
					state.cooldownUntil = Date.now() + cooldownMs;
					state.probeDueAt = state.cooldownUntil;
					recordBridgeTimeoutEvent(bridgeKey, state, task, 'cooldown');
					logStateOnce(
						bridgeKey,
						state,
						'suspect',
						`marked suspect after ${task.nodeName} -> ${task.accountLabel} [${task.mailbox}] failed with bridge error: ${state.lastError}`,
					);
					task.resolve({
						kind: 'bridge-error',
						durationMs: Date.now() - startedAt,
						bridgeFailures: state.bridgeFailures,
						queueDepth: getQueueDepth(state),
						coalescedRequests: state.coalescedRequests,
						reason: state.lastError,
					});
					drainQueueToCooldown(
						bridgeKey,
						state,
						`bridge cooldown active after ${task.accountLabel} bridge timeout`,
					);
					continue;
				}

				task.reject(error);
			}

			if (state.queueOrder.length > 0) {
				await delay(gapMs);
			}
		}
	} finally {
		state.running = false;
	}
}

export async function scheduleBridgeTask<T>(
	options: ScheduledBridgeTaskOptions<T>,
): Promise<ScheduledBridgeTaskResult<T>> {
	const state = getBridgeState(options.bridgeKey);
	const gapMs = Math.max(0, Number(options.gapMs ?? DEFAULT_BRIDGE_GAP_MS));
	const cooldownMs = Math.max(5_000, Number(options.cooldownMs ?? DEFAULT_BRIDGE_COOLDOWN_MS));

	if (
		!(await maybeProbeBridge(
			options.bridgeKey,
			state,
			options.probe,
			options.accountLabel,
		))
	) {
		return {
			kind: 'cooldown',
			bridgeFailures: state.bridgeFailures,
			queueDepth: getQueueDepth(state),
			coalescedRequests: state.coalescedRequests,
			reason: state.lastError,
		};
	}

	if (state.running || state.queueOrder.length > 0) {
		if (state.queuedByKey.has(options.dedupeKey)) {
			state.coalescedRequests += 1;
			return {
				kind: 'coalesced',
				bridgeFailures: state.bridgeFailures,
				queueDepth: getQueueDepth(state),
				coalescedRequests: state.coalescedRequests,
			};
		}
	}

	return await new Promise<ScheduledBridgeTaskResult<T>>((resolve, reject) => {
		state.queueOrder.push(options.dedupeKey);
		state.queuedByKey.set(options.dedupeKey, {
			dedupeKey: options.dedupeKey,
			nodeName: options.nodeName,
			accountLabel: options.accountLabel,
			mailbox: options.mailbox,
			run: options.run,
			probe: options.probe,
			resolve,
			reject,
		});

		void pumpBridgeQueue(options.bridgeKey, state, gapMs, cooldownMs);
	});
}

export function getBridgeStatusSnapshot(bridgeKey: string): BridgeStatusSnapshot {
	const state = getBridgeState(bridgeKey);
	const now = Date.now();

	let status: BridgeStatusSnapshot['status'] = 'idle';
	if (state.probeInFlight) {
		status = 'recovering';
	} else if (state.cooldownUntil > now) {
		status = 'cooldown';
	} else if (state.bridgeFailures > 0) {
		status = 'suspect';
	} else if (state.running) {
		status = 'busy';
	} else if (state.lastStatus === 'healthy' || state.lastStatus === 'recovered') {
		status = state.lastStatus;
	}

	return {
		bridgeFailures: state.bridgeFailures,
		queueDepth: getQueueDepth(state),
		coalescedRequests: state.coalescedRequests,
		status,
		lastError: state.lastError,
	};
}
