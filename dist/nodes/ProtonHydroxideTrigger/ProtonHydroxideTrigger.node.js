"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProtonHydroxideTrigger = void 0;
const n8n_workflow_1 = require("n8n-workflow");
const credentialTest_1 = require("../shared/credentialTest");
const formatters_1 = require("../shared/formatters");
const bridgeScheduler_1 = require("../shared/bridgeScheduler");
const accountHealthStore_1 = require("../shared/accountHealthStore");
const protonHydroxideTransport_1 = require("../shared/protonHydroxideTransport");
function formatPollingError(error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
function isAccountAuthIssue(error) {
    const message = formatPollingError(error).toLowerCase();
    return [
        'cannot re-authenticate',
        'invalid refresh token',
        'complete captcha',
        'invalid username or password',
    ].some((needle) => message.includes(needle));
}
function stableHash(value) {
    let hash = 0;
    for (let index = 0; index < value.length; index += 1) {
        hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
    }
    return hash;
}
const properties = [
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
class ProtonHydroxideTrigger {
    description = {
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
    async trigger() {
        const credentials = (await this.getCredentials('protonHydroxideAccounts'));
        const normalized = (0, protonHydroxideTransport_1.normalizeCredentialData)(credentials);
        const accounts = (0, protonHydroxideTransport_1.getConfiguredAccounts)(normalized);
        if (!accounts.length) {
            throw new n8n_workflow_1.NodeOperationError(this.getNode(), 'No Proton accounts were found in the selected credential.');
        }
        const mailbox = (0, protonHydroxideTransport_1.ensureMailboxName)(this.getNodeParameter('mailbox'));
        const postProcessAction = this.getNodeParameter('postProcessAction');
        const flaggedAfterRead = this.getNodeParameter('flaggedAfterRead');
        const downloadAttachments = this.getNodeParameter('downloadAttachments');
        const format = this.getNodeParameter('format');
        const options = this.getNodeParameter('options', {});
        const searchCriteria = (0, protonHydroxideTransport_1.parseCustomEmailRules)(options.customEmailRules);
        const attachmentPrefix = options.attachmentPrefix?.trim() || 'attachment_';
        const pollingIntervalSeconds = Math.max(5, Number(options.pollingIntervalSeconds ?? 60));
        const initialDelayMs = stableHash(`${this.getNode().name}::${mailbox}`) %
            (pollingIntervalSeconds * 1000);
        const bridgeKey = `${normalized.hydroxide.host}:${normalized.hydroxide.port}`;
        const nodeInstanceKey = `${this.getNode().id ?? this.getNode().name}`;
        let isPolling = false;
        let isClosed = false;
        console.info(`Proton Hydroxide Trigger "${this.getNode().name}" started with ${accounts.length} account(s), mailbox "${mailbox}", polling=${pollingIntervalSeconds}s, initialDelay=${initialDelayMs}ms, concurrency=${normalized.hydroxide.concurrencyLimit}, connectTimeout=${normalized.hydroxide.connectionTimeoutMs}ms, authTimeout=${normalized.hydroxide.authTimeoutMs}ms, bridge="${bridgeKey}". Shared bridge scheduler is enabled.`);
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
                (0, accountHealthStore_1.heartbeatAccountHealthMonitor)();
                await (0, protonHydroxideTransport_1.mapWithConcurrency)(accounts, normalized.hydroxide.concurrencyLimit, async (accountContext) => {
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
                    const attemptDecision = (0, accountHealthStore_1.shouldAttemptAccount)(healthIdentity);
                    if (!attemptDecision.allowed) {
                        cycleStats.quarantined += 1;
                        return;
                    }
                    try {
                        const scheduled = await (0, bridgeScheduler_1.scheduleBridgeTask)({
                            bridgeKey,
                            dedupeKey,
                            nodeName: this.getNode().name,
                            accountLabel,
                            mailbox,
                            run: async () => await (0, protonHydroxideTransport_1.withHydroxideConnection)(normalized, { ...accountContext, mailbox }, async (connection) => {
                                if (isClosed) {
                                    return [];
                                }
                                await connection.openBox(mailbox);
                                if (isClosed) {
                                    return [];
                                }
                                const messages = await connection.search(searchCriteria, {
                                    bodies: ['HEADER', 'TEXT', ''],
                                    struct: true,
                                    markSeen: false,
                                });
                                const formattedItems = [];
                                for (const message of messages) {
                                    if (isClosed) {
                                        return [];
                                    }
                                    const item = await (0, formatters_1.formatMailMessage)(this, format, message, { ...accountContext, mailbox }, downloadAttachments, attachmentPrefix);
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
                            }),
                            probe: async () => await (0, protonHydroxideTransport_1.testHydroxideAccountConnection)(normalized, {
                                ...accountContext,
                                mailbox,
                            }),
                        });
                        if (scheduled.kind === 'executed') {
                            cycleStats.executed += 1;
                            (0, accountHealthStore_1.recordAccountSuccess)(healthIdentity);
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
                    }
                    catch (error) {
                        if (isAccountAuthIssue(error)) {
                            cycleStats.authIssues += 1;
                            const health = (0, accountHealthStore_1.recordAccountAuthFailure)(healthIdentity, error);
                            console.warn(`Proton Hydroxide Trigger "${this.getNode().name}" account auth issue for "${accountLabel}" mailbox "${mailbox}" (failures=${health.consecutiveFailures}/5, status=${health.status}${health.nextRetryAt ? `, nextRetryAt=${health.nextRetryAt}` : ''}): ${formatPollingError(error)}`);
                            return;
                        }
                        console.warn(`Proton Hydroxide Trigger "${this.getNode().name}" account "${accountLabel}" mailbox "${mailbox}" polling skipped: ${formatPollingError(error)}`);
                        return;
                    }
                });
                const bridgeStatus = (0, bridgeScheduler_1.getBridgeStatusSnapshot)(bridgeKey);
                if (cycleStats.items > 0 ||
                    cycleStats.coalesced > 0 ||
                    cycleStats.cooldown > 0 ||
                    cycleStats.bridgeErrors > 0 ||
                    cycleStats.authIssues > 0 ||
                    cycleStats.quarantined > 0) {
                    console.info(`Proton Hydroxide Trigger "${this.getNode().name}" cycle summary [items=${cycleStats.items}, executed=${cycleStats.executed}, coalesced=${cycleStats.coalesced}, cooldown=${cycleStats.cooldown}, bridgeErrors=${cycleStats.bridgeErrors}, authIssues=${cycleStats.authIssues}, quarantined=${cycleStats.quarantined}, bridgeStatus=${bridgeStatus.status}, bridgeFailures=${bridgeStatus.bridgeFailures}/1, queueDepth=${bridgeStatus.queueDepth}, coalescedRequests=${bridgeStatus.coalescedRequests}]`);
                }
            }
            catch (error) {
                // Polling errors are usually transient Hydroxide/IMAP timeouts. Emitting a trigger error
                // makes n8n reactivate the whole workflow and can leave duplicate trigger instances.
                console.warn(`Proton Hydroxide Trigger "${this.getNode().name}" polling cycle skipped: ${formatPollingError(error)}`);
            }
            finally {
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
exports.ProtonHydroxideTrigger = ProtonHydroxideTrigger;
//# sourceMappingURL=ProtonHydroxideTrigger.node.js.map