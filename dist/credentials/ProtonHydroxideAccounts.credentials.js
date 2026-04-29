"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProtonHydroxideAccounts = void 0;
const accountFields = [
    {
        displayName: 'Label',
        name: 'label',
        type: 'string',
        default: '',
        required: true,
        description: 'Internal name for the Proton account',
    },
    {
        displayName: 'Username / Login',
        name: 'username',
        type: 'string',
        default: '',
        required: true,
        description: 'The Proton Bridge login used by Hydroxide',
    },
    {
        displayName: 'Bridge Password',
        name: 'password',
        type: 'string',
        typeOptions: {
            password: true,
        },
        default: '',
        required: true,
    },
    {
        displayName: 'Notes',
        name: 'notes',
        type: 'string',
        typeOptions: {
            rows: 3,
        },
        default: '',
        description: 'Internal notes for this account',
    },
];
class ProtonHydroxideAccounts {
    name = 'protonHydroxideAccounts';
    displayName = 'Proton Hydroxide Accounts';
    documentationUrl = 'https://github.com/narzoo/proton-hydroxid';
    supportedNodes = [
        'n8n-nodes-proton-hydroxide.protonHydroxideTrigger',
        'n8n-nodes-proton-hydroxide.protonHydroxide',
    ];
    icon = 'fa:atom';
    properties = [
        {
            displayName: 'Hydroxide Host',
            name: 'hydroxideHost',
            type: 'string',
            default: 'n8n-hydroxide',
            required: true,
        },
        {
            displayName: 'Hydroxide Port',
            name: 'hydroxidePort',
            type: 'number',
            default: 1143,
            typeOptions: {
                minValue: 1,
            },
            required: true,
        },
        {
            displayName: 'Connection Timeout (ms)',
            name: 'connectionTimeoutMs',
            type: 'number',
            default: 20000,
            typeOptions: {
                minValue: 1000,
            },
        },
        {
            displayName: 'Auth Timeout (ms)',
            name: 'authTimeoutMs',
            type: 'number',
            default: 20000,
            typeOptions: {
                minValue: 1000,
            },
        },
        {
            displayName: 'Socket Timeout (ms)',
            name: 'socketTimeoutMs',
            type: 'number',
            default: 30000,
            typeOptions: {
                minValue: 1000,
            },
        },
        {
            displayName: 'Concurrency Limit',
            name: 'concurrencyLimit',
            type: 'number',
            default: 3,
            typeOptions: {
                minValue: 1,
            },
            description: 'How many Proton accounts may be checked in parallel during one polling cycle',
        },
        {
            displayName: 'Accounts',
            name: 'accounts',
            type: 'fixedCollection',
            default: {},
            typeOptions: {
                multipleValues: true,
                multipleValueButtonText: 'Add account',
            },
            options: [
                {
                    name: 'account',
                    displayName: 'Account',
                    values: accountFields,
                },
            ],
        },
    ];
}
exports.ProtonHydroxideAccounts = ProtonHydroxideAccounts;
//# sourceMappingURL=ProtonHydroxideAccounts.credentials.js.map