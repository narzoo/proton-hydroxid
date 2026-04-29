import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { runProtonHydroxideCredentialTest } from '../shared/credentialTest';
import {
	ensureMailboxName,
	getAccountByKey,
	getConfiguredAccounts,
	normalizeCredentialData,
	withHydroxideConnection,
} from '../shared/protonHydroxideTransport';
import type { ProtonHydroxideCredentialData } from '../shared/types';

const properties: INodeProperties[] = [
	{
		displayName: 'Resource',
		name: 'resource',
		type: 'options',
		options: [
			{
				name: 'Email',
				value: 'email',
			},
		],
		default: 'email',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		options: [
			{
				name: 'Set Flags',
				value: 'setFlags',
			},
		],
		default: 'setFlags',
	},
	{
		displayName: 'Account Source',
		name: 'accountSource',
		type: 'options',
		options: [
			{
				name: 'From Item Metadata',
				value: 'item',
			},
			{
				name: 'Manual Label',
				value: 'manual',
			},
		],
		default: 'item',
		description: 'How to choose which Proton account should be used for this operation',
	},
	{
		displayName: 'Account Label',
		name: 'manualAccountLabel',
		type: 'string',
		default: '',
		required: true,
		displayOptions: {
			show: {
				accountSource: ['manual'],
			},
		},
	},
	{
		displayName: 'Mailbox',
		name: 'mailbox',
		type: 'string',
		default: '={{$json.protonHydroxide?.mailbox || $json.mailbox || "INBOX"}}',
	},
	{
		displayName: 'Email UID',
		name: 'emailUid',
		type: 'string',
		default: '={{$json.attributes?.uid || $json.uid}}',
		required: true,
	},
	{
		displayName: 'Flagged',
		name: 'flagged',
		type: 'boolean',
		default: true,
		description: 'If enabled, adds \\Flagged. If disabled, removes it.',
	},
];

export class ProtonHydroxide implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Proton Hydroxide',
		name: 'protonHydroxide',
		icon: 'fa:flag',
		group: ['output'],
		version: 1,
		description: 'IMAP actions through the same Hydroxide transport',
		defaults: {
			name: 'Proton Hydroxide',
			color: '#7c3aed',
		},
		inputs: [NodeConnectionTypes.Main],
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

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const credentials = (await this.getCredentials(
			'protonHydroxideAccounts',
		)) as unknown as ProtonHydroxideCredentialData;
		const normalized = normalizeCredentialData(credentials);
		const configuredAccounts = getConfiguredAccounts(normalized);

		if (!configuredAccounts.length) {
			throw new NodeOperationError(
				this.getNode(),
				'No Proton accounts were found in the selected credential.',
			);
		}

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			const accountSource = this.getNodeParameter('accountSource', itemIndex) as 'item' | 'manual';
			const mailbox = ensureMailboxName(this.getNodeParameter('mailbox', itemIndex) as string);
			const uidValue = this.getNodeParameter('emailUid', itemIndex) as string;
			const uid = Number(uidValue);
			const shouldFlag = this.getNodeParameter('flagged', itemIndex) as boolean;

			if (!Number.isInteger(uid) || uid <= 0) {
				throw new NodeOperationError(this.getNode(), `Invalid email UID on item ${itemIndex}.`);
			}

			let accountContext;
			if (accountSource === 'manual') {
				const manualLabel = `${this.getNodeParameter('manualAccountLabel', itemIndex)}`
					.trim()
					.toLowerCase();
				accountContext = configuredAccounts.find(
					(account) => account.account.label.trim().toLowerCase() === manualLabel,
				);
			} else {
				const itemJson = items[itemIndex].json as Record<string, unknown>;
				const accountKey =
					(itemJson.protonHydroxide as Record<string, unknown> | undefined)?.accountKey ??
					(itemJson.accountKey as string | undefined);

				if (typeof accountKey === 'string') {
					accountContext = getAccountByKey(normalized, accountKey);
				}
			}

			if (!accountContext) {
				throw new NodeOperationError(
					this.getNode(),
					`Could not determine the Proton account for item ${itemIndex}.`,
				);
			}

			await withHydroxideConnection(normalized, { ...accountContext, mailbox }, async (connection) => {
				await connection.openBox(mailbox);

				if (shouldFlag) {
					await connection.addFlags([uid], '\\Flagged');
					return;
				}

				const rawConnection = connection as unknown as {
					imap?: {
						delFlags: (
							uid: number[],
							flags: string | string[],
							cb: (error?: Error) => void,
						) => void;
					};
				};

				if (!rawConnection.imap?.delFlags) {
					throw new NodeOperationError(
						this.getNode(),
						'The current IMAP connection does not support removing flags.',
					);
				}

				const imapConnection = rawConnection.imap;
				await new Promise<void>((resolve, reject) => {
					imapConnection.delFlags([uid], '\\Flagged', (error?: Error) =>
						error ? reject(error) : resolve(),
					);
				});
			});

			items[itemIndex].json.protonHydroxideFlagResult = {
				accountLabel: accountContext.account.label,
				accountEmail: accountContext.account.username,
				mailbox,
				uid,
				flagged: shouldFlag,
			};
		}

		return [items];
	}
}
