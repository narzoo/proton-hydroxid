import type {
	INodeProperties,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	ITriggerFunctions,
	ITriggerResponse,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { runProtonHydroxideCredentialTest } from '../shared/credentialTest';
import { formatMailMessage, type ProtonHydroxideTriggerFormat } from '../shared/formatters';
import {
	ensureMailboxName,
	getConfiguredAccounts,
	mapWithConcurrency,
	normalizeCredentialData,
	parseCustomEmailRules,
	withHydroxideConnection,
} from '../shared/protonHydroxideTransport';
import {
	getTorRecoveryDocsUrl,
	probeTorControl,
	requestTorNewnym,
	type TorControlProbeResult,
} from '../shared/torControl';
import type { ProtonHydroxideCredentialData } from '../shared/types';

function formatPollingError(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

interface ProtonPollingState {
	consecutiveFailures: number;
	lastRecoveryAt: number;
}

const DEFAULT_RECOVERY_FAILURE_THRESHOLD = 3;
const DEFAULT_RECOVERY_COOLDOWN_MS = 10 * 60_000;
let lastGlobalRecoveryAt = 0;

function isTransientPollingError(error: unknown): boolean {
	const message = formatPollingError(error).toLowerCase();
	return [
		'timeout',
		'connection closed unexpectedly',
		'socket closed',
		'econnreset',
		'etimedout',
		'ehostunreach',
		'enetunreach',
	].some((needle) => message.includes(needle));
}

function stableHash(value: string): number {
	let hash = 0;
	for (let index = 0; index < value.length; index += 1) {
		hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
	}
	return hash;
}

const properties: INodeProperties[] = [
	{
		displayName: 'Mailbox Name',
		name: 'mailbox',
		type: 'string',
		default: 'INBOX',
		description: 'Mailbox to check for every account in this credential',
	},
	{
		displayName: 'Action',
		name: 'postProcessAction',
		type: 'options',
		options: [
			{
				name: 'Nothing',
				value: 'nothing',
			},
			{
				name: 'Mark as Read',
				value: 'read',
			},
		],
		default: 'nothing',
		description: 'Optional action to apply after the message has been fetched',
	},
	{
		displayName: 'Flagged after read',
		name: 'flaggedAfterRead',
		type: 'boolean',
		default: true,
		description: 'Set \\Flagged after the message has been fetched successfully',
	},
	{
		displayName: 'Download Attachments',
		name: 'downloadAttachments',
		type: 'boolean',
		default: false,
		description: 'Store attachments as binary data',
	},
	{
		displayName: 'Format',
		name: 'format',
		type: 'options',
		options: [
			{
				name: 'Raw',
				value: 'raw',
				description: 'Return the raw email in base64 in the raw field',
			},
			{
				name: 'Resolved',
				value: 'resolved',
				description: 'Return the fully parsed email and binary attachments',
			},
			{
				name: 'Simple',
				value: 'simple',
				description: 'Return a lighter email shape compatible with downstream processing',
			},
		],
		default: 'resolved',
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		default: {},
		options: [
			{
				displayName: 'Custom Email Rules',
				name: 'customEmailRules',
				type: 'string',
				typeOptions: {
					rows: 2,
				},
				default: '["UNSEEN","UNFLAGGED"]',
				description: 'JSON array with IMAP search rules',
			},
			{
				displayName: 'Polling Interval (Seconds)',
				name: 'pollingIntervalSeconds',
				type: 'number',
				typeOptions: {
					minValue: 5,
				},
				default: 60,
				description: 'How often to poll Hydroxide for new Proton mail',
			},
			{
				displayName: 'Attachment Prefix',
				name: 'attachmentPrefix',
				type: 'string',
				default: 'attachment_',
				description: 'Prefix for binary attachment keys',
			},
		],
	},
];

export class ProtonHydroxideTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Proton Hydroxide Trigger',
		name: 'protonHydroxideTrigger',
		icon: 'fa:envelope-open-text',
		group: ['trigger'],
		version: 1,
		description: 'Read Proton emails from Hydroxide and emit them as trigger items',
		defaults: {
			name: 'Proton Hydroxide Trigger',
			color: '#6d28d9',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'protonHydroxideAccounts',
				required: true,
				testedBy: 'protonHydroxideConnectionTest',
			},
		],
		properties,
	};

	methods = {
		credentialTest: {
			protonHydroxideConnectionTest: runProtonHydroxideCredentialTest,
		},
	};

	async trigger(this: ITriggerFunctions): Promise<ITriggerResponse> {
		const credentials = (await this.getCredentials(
			'protonHydroxideAccounts',
		)) as unknown as ProtonHydroxideCredentialData;

		const normalized = normalizeCredentialData(credentials);
		const accounts = getConfiguredAccounts(normalized);

		if (!accounts.length) {
			throw new NodeOperationError(
				this.getNode(),
				'No Proton accounts were found in the selected credential.',
			);
		}

		const mailbox = ensureMailboxName(this.getNodeParameter('mailbox') as string);
		const postProcessAction = this.getNodeParameter('postProcessAction') as 'nothing' | 'read';
		const flaggedAfterRead = this.getNodeParameter('flaggedAfterRead') as boolean;
		const downloadAttachments = this.getNodeParameter('downloadAttachments') as boolean;
		const format = this.getNodeParameter('format') as ProtonHydroxideTriggerFormat;
		const options = this.getNodeParameter('options', {}) as {
			customEmailRules?: string;
			pollingIntervalSeconds?: number;
			attachmentPrefix?: string;
		};
		const searchCriteria = parseCustomEmailRules(options.customEmailRules);
		const attachmentPrefix = options.attachmentPrefix?.trim() || 'attachment_';
		const pollingIntervalSeconds = Math.max(5, Number(options.pollingIntervalSeconds ?? 60));
		const initialDelayMs = stableHash(`${this.getNode().name}::${mailbox}`) %
			(pollingIntervalSeconds * 1000);
		const failureThreshold = Math.max(
			1,
			Number(
				process.env.PROTON_TOR_RECOVERY_FAILURE_THRESHOLD ??
					process.env.MAILO_TOR_RECOVERY_FAILURE_THRESHOLD ??
					DEFAULT_RECOVERY_FAILURE_THRESHOLD,
			),
		);
		const recoveryCooldownMs = Math.max(
			60_000,
			Number(
				process.env.PROTON_TOR_RECOVERY_COOLDOWN_MS ??
					process.env.MAILO_TOR_RECOVERY_COOLDOWN_MS ??
					DEFAULT_RECOVERY_COOLDOWN_MS,
			),
		);
		let torControlProbe: TorControlProbeResult = await probeTorControl();

		let isPolling = false;
		let isClosed = false;
		const pollingStates = new Map<string, ProtonPollingState>();

		console.info(
			`Proton Hydroxide Trigger "${this.getNode().name}" started in ${
				torControlProbe.available ? 'full' : 'limited'
			} recovery mode with ${accounts.length} account(s), mailbox "${mailbox}", polling=${pollingIntervalSeconds}s, initialDelay=${initialDelayMs}ms, concurrency=${normalized.hydroxide.concurrencyLimit}, connectTimeout=${normalized.hydroxide.connectionTimeoutMs}ms, authTimeout=${normalized.hydroxide.authTimeoutMs}ms. ${
				torControlProbe.available
					? torControlProbe.message
					: `${torControlProbe.message} Full Tor recovery disabled. See ${getTorRecoveryDocsUrl()}`
			}`,
		);

		const executePollCycle = async () => {
			if (isClosed || isPolling) {
				return;
			}

			isPolling = true;

			try {
				const resultGroups = await mapWithConcurrency(
					accounts,
					normalized.hydroxide.concurrencyLimit,
					async (accountContext): Promise<INodeExecutionData[]> => {
						if (isClosed) {
							return [];
						}

						const stateKey = `${accountContext.accountKey}::${mailbox.toUpperCase()}`;
						const state = pollingStates.get(stateKey) ?? {
							consecutiveFailures: 0,
							lastRecoveryAt: 0,
						};
						pollingStates.set(stateKey, state);
						const accountLabel = accountContext.account.label || accountContext.account.username;

						try {
							const items = await withHydroxideConnection(
								normalized,
								{ ...accountContext, mailbox },
								async (connection) => {
									if (isClosed) {
										return [];
									}

									await connection.openBox(mailbox);

									if (isClosed) {
										return [];
									}

									const messages = await connection.search(searchCriteria as never, {
										bodies: ['HEADER', 'TEXT', ''],
										struct: true,
										markSeen: false,
									} as never);

									const formattedItems: INodeExecutionData[] = [];
									for (const message of messages) {
										if (isClosed) {
											return [];
										}

										const item = await formatMailMessage(
											this,
											format,
											message,
											{ ...accountContext, mailbox },
											downloadAttachments,
											attachmentPrefix,
										);

										formattedItems.push(item);

										if (typeof message.attributes.uid === 'number') {
											if (postProcessAction === 'read') {
												await connection.addFlags([message.attributes.uid], '\\Seen');
											}

											if (flaggedAfterRead) {
												await connection.addFlags([message.attributes.uid], '\\Flagged');
											}
										}
									}

									return formattedItems;
								},
							);

							state.consecutiveFailures = 0;
							return items;
						} catch (error) {
							if (isTransientPollingError(error)) {
								state.consecutiveFailures += 1;
							} else {
								state.consecutiveFailures = 0;
							}

							const now = Date.now();
							const cooldownExpired =
								now - Math.max(state.lastRecoveryAt, lastGlobalRecoveryAt) >=
								recoveryCooldownMs;
							if (
								torControlProbe.available &&
								state.consecutiveFailures >= failureThreshold &&
								cooldownExpired
							) {
								try {
									await requestTorNewnym();
									state.lastRecoveryAt = now;
									lastGlobalRecoveryAt = now;
									console.warn(
										`Proton Hydroxide Trigger "${this.getNode().name}" requested Tor NEWNYM after ${state.consecutiveFailures} consecutive failure(s) for account "${accountLabel}" mailbox "${mailbox}".`,
									);
								} catch (recoveryError) {
									torControlProbe = {
										available: false,
										authMode: torControlProbe.authMode,
										message:
											recoveryError instanceof Error
												? recoveryError.message
												: String(recoveryError),
									};
									console.warn(
										`Proton Hydroxide Trigger "${this.getNode().name}" failed to request Tor NEWNYM: ${torControlProbe.message}. Falling back to limited recovery mode. See ${getTorRecoveryDocsUrl()}`,
									);
								}
							}

							console.warn(
								`Proton Hydroxide Trigger "${this.getNode().name}" account "${accountLabel}" mailbox "${mailbox}" polling skipped [mode=${
									torControlProbe.available ? 'full' : 'limited'
								}, failures=${state.consecutiveFailures}/${failureThreshold}, concurrency=${normalized.hydroxide.concurrencyLimit}, connectTimeout=${normalized.hydroxide.connectionTimeoutMs}ms]: ${formatPollingError(error)}`,
							);
							return [];
						}
					},
				);

				const flatItems = resultGroups.flat();
				if (!isClosed && flatItems.length) {
					this.emit([flatItems]);
				}
			} catch (error) {
				// Polling errors are usually transient Hydroxide/IMAP timeouts. Emitting a trigger error
				// makes n8n reactivate the whole workflow and can leave duplicate trigger instances.
				console.warn(
					`Proton Hydroxide Trigger "${this.getNode().name}" polling cycle skipped: ${formatPollingError(error)}`,
				);
			} finally {
				isPolling = false;
			}
		};

		const intervalHandle = setInterval(() => {
			void executePollCycle();
		}, pollingIntervalSeconds * 1000);

		const startupHandle = setTimeout(() => {
			void executePollCycle();
		}, initialDelayMs);

		return {
			closeFunction: async () => {
				isClosed = true;
				clearTimeout(startupHandle);
				clearInterval(intervalHandle);
			},
			manualTriggerFunction: async () => {
				await executePollCycle();
			},
		};
	}
}
