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
import { getBridgeStatusSnapshot, scheduleBridgeTask } from '../shared/bridgeScheduler';
import {
	heartbeatAccountHealthMonitor,
	recordAccountAuthFailure,
	recordAccountSuccess,
	shouldAttemptAccount,
} from '../shared/accountHealthStore';
import {
	ensureMailboxName,
	getConfiguredAccounts,
	mapWithConcurrency,
	normalizeCredentialData,
	parseCustomEmailRules,
	testHydroxideAccountConnection,
	withHydroxideConnection,
} from '../shared/protonHydroxideTransport';
import type { ProtonHydroxideCredentialData } from '../shared/types';

function formatPollingError(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function isAccountAuthIssue(error: unknown): boolean {
	const message = formatPollingError(error).toLowerCase();
	return [
		'cannot re-authenticate',
		'invalid refresh token',
		'complete captcha',
		'invalid username or password',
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
		const bridgeKey = `${normalized.hydroxide.host}:${normalized.hydroxide.port}`;
		const nodeInstanceKey = `${this.getNode().id ?? this.getNode().name}`;

		let isPolling = false;
		let isClosed = false;

		console.info(
			`Proton Hydroxide Trigger "${this.getNode().name}" started with ${accounts.length} account(s), mailbox "${mailbox}", polling=${pollingIntervalSeconds}s, initialDelay=${initialDelayMs}ms, concurrency=${normalized.hydroxide.concurrencyLimit}, connectTimeout=${normalized.hydroxide.connectionTimeoutMs}ms, authTimeout=${normalized.hydroxide.authTimeoutMs}ms, bridge="${bridgeKey}". Shared bridge scheduler is enabled.`,
		);

		const executePollCycle = async () => {
			if (isClosed || isPolling) {
				return;
			}

			isPolling = true;

			try {
				const cycleStats = {
					executed: 0,
					items: 0,
					coalesced: 0,
					cooldown: 0,
					bridgeErrors: 0,
					authIssues: 0,
					quarantined: 0,
				};
				heartbeatAccountHealthMonitor();
				await mapWithConcurrency(
					accounts,
					normalized.hydroxide.concurrencyLimit,
					async (accountContext): Promise<void> => {
						if (isClosed) {
							return;
						}

						const accountLabel = accountContext.account.label || accountContext.account.username;
						const dedupeKey = `${nodeInstanceKey}::${accountContext.accountKey}::${mailbox.toUpperCase()}`;
						const healthIdentity = {
							bridgeKey,
							account: accountContext.account.username,
							label: accountLabel,
							password: accountContext.account.password,
						};
						const attemptDecision = shouldAttemptAccount(healthIdentity);

						if (!attemptDecision.allowed) {
							cycleStats.quarantined += 1;
							return;
						}

						try {
							const scheduled = await scheduleBridgeTask({
								bridgeKey,
								dedupeKey,
								nodeName: this.getNode().name,
								accountLabel,
								mailbox,
								run: async () =>
									await withHydroxideConnection(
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
									),
								probe: async () =>
									await testHydroxideAccountConnection(normalized, {
										...accountContext,
										mailbox,
									}),
							});

							if (scheduled.kind === 'executed') {
								cycleStats.executed += 1;
								recordAccountSuccess(healthIdentity);
								if (!isClosed && scheduled.value.length) {
									cycleStats.items += scheduled.value.length;
									this.emit([scheduled.value]);
								}
								return;
							}

							if (scheduled.kind === 'coalesced') {
								cycleStats.coalesced += 1;
								return;
							}

							if (scheduled.kind === 'bridge-error') {
								cycleStats.bridgeErrors += 1;
								return;
							}

							cycleStats.cooldown += 1;
							return;
						} catch (error) {
							if (isAccountAuthIssue(error)) {
								cycleStats.authIssues += 1;
								const health = recordAccountAuthFailure(healthIdentity, error);
								console.warn(
									`Proton Hydroxide Trigger "${this.getNode().name}" account auth issue for "${accountLabel}" mailbox "${mailbox}" (failures=${health.consecutiveFailures}/5, status=${health.status}${health.nextRetryAt ? `, nextRetryAt=${health.nextRetryAt}` : ''}): ${formatPollingError(error)}`,
								);
								return;
							}

							console.warn(
								`Proton Hydroxide Trigger "${this.getNode().name}" account "${accountLabel}" mailbox "${mailbox}" polling skipped: ${formatPollingError(error)}`,
							);
							return;
						}
					},
				);

				const bridgeStatus = getBridgeStatusSnapshot(bridgeKey);
				if (
					cycleStats.items > 0 ||
					cycleStats.coalesced > 0 ||
					cycleStats.cooldown > 0 ||
					cycleStats.bridgeErrors > 0 ||
					cycleStats.authIssues > 0 ||
					cycleStats.quarantined > 0
				) {
					console.info(
						`Proton Hydroxide Trigger "${this.getNode().name}" cycle summary [items=${cycleStats.items}, executed=${cycleStats.executed}, coalesced=${cycleStats.coalesced}, cooldown=${cycleStats.cooldown}, bridgeErrors=${cycleStats.bridgeErrors}, authIssues=${cycleStats.authIssues}, quarantined=${cycleStats.quarantined}, bridgeStatus=${bridgeStatus.status}, bridgeFailures=${bridgeStatus.bridgeFailures}/1, queueDepth=${bridgeStatus.queueDepth}, coalescedRequests=${bridgeStatus.coalescedRequests}]`,
					);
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
