"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProtonHydroxide = void 0;
const n8n_workflow_1 = require("n8n-workflow");
const credentialTest_1 = require("../shared/credentialTest");
const protonHydroxideTransport_1 = require("../shared/protonHydroxideTransport");
const properties = [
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
class ProtonHydroxide {
    description = {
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
        inputs: [n8n_workflow_1.NodeConnectionTypes.Main],
        outputs: [n8n_workflow_1.NodeConnectionTypes.Main],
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
            protonHydroxideConnectionTest: credentialTest_1.runProtonHydroxideCredentialTest,
        },
    };
    async execute() {
        const items = this.getInputData();
        const credentials = (await this.getCredentials('protonHydroxideAccounts'));
        const normalized = (0, protonHydroxideTransport_1.normalizeCredentialData)(credentials);
        const configuredAccounts = (0, protonHydroxideTransport_1.getConfiguredAccounts)(normalized);
        if (!configuredAccounts.length) {
            throw new n8n_workflow_1.NodeOperationError(this.getNode(), 'No Proton accounts were found in the selected credential.');
        }
        for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
            const accountSource = this.getNodeParameter('accountSource', itemIndex);
            const mailbox = (0, protonHydroxideTransport_1.ensureMailboxName)(this.getNodeParameter('mailbox', itemIndex));
            const uidValue = this.getNodeParameter('emailUid', itemIndex);
            const uid = Number(uidValue);
            const shouldFlag = this.getNodeParameter('flagged', itemIndex);
            if (!Number.isInteger(uid) || uid <= 0) {
                throw new n8n_workflow_1.NodeOperationError(this.getNode(), `Invalid email UID on item ${itemIndex}.`);
            }
            let accountContext;
            if (accountSource === 'manual') {
                const manualLabel = `${this.getNodeParameter('manualAccountLabel', itemIndex)}`
                    .trim()
                    .toLowerCase();
                accountContext = configuredAccounts.find((account) => account.account.label.trim().toLowerCase() === manualLabel);
            }
            else {
                const itemJson = items[itemIndex].json;
                const accountKey = itemJson.protonHydroxide?.accountKey ??
                    itemJson.accountKey;
                if (typeof accountKey === 'string') {
                    accountContext = (0, protonHydroxideTransport_1.getAccountByKey)(normalized, accountKey);
                }
            }
            if (!accountContext) {
                throw new n8n_workflow_1.NodeOperationError(this.getNode(), `Could not determine the Proton account for item ${itemIndex}.`);
            }
            await (0, protonHydroxideTransport_1.withHydroxideConnection)(normalized, { ...accountContext, mailbox }, async (connection) => {
                await connection.openBox(mailbox);
                if (shouldFlag) {
                    await connection.addFlags([uid], '\\Flagged');
                    return;
                }
                const rawConnection = connection;
                if (!rawConnection.imap?.delFlags) {
                    throw new n8n_workflow_1.NodeOperationError(this.getNode(), 'The current IMAP connection does not support removing flags.');
                }
                const imapConnection = rawConnection.imap;
                await new Promise((resolve, reject) => {
                    imapConnection.delFlags([uid], '\\Flagged', (error) => error ? reject(error) : resolve());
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
exports.ProtonHydroxide = ProtonHydroxide;
//# sourceMappingURL=ProtonHydroxide.node.js.map