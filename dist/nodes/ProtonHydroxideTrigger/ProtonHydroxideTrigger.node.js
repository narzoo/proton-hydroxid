"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProtonHydroxideTrigger = void 0;
const n8n_workflow_1 = require("n8n-workflow");
const credentialTest_1 = require("../shared/credentialTest");
const formatters_1 = require("../shared/formatters");
const protonHydroxideTransport_1 = require("../shared/protonHydroxideTransport");
const torControl_1 = require("../shared/torControl");
function formatPollingError(error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
const DEFAULT_RECOVERY_FAILURE_THRESHOLD = 3;
const DEFAULT_RECOVERY_COOLDOWN_MS = 10 * 60_000;
let lastGlobalRecoveryAt = 0;
function isTransientPollingError(error) {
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
        const failureThreshold = Math.max(1, Number(process.env.PROTON_TOR_RECOVERY_FAILURE_THRESHOLD ??
            process.env.MAILO_TOR_RECOVERY_FAILURE_THRESHOLD ??
            DEFAULT_RECOVERY_FAILURE_THRESHOLD));
        const recoveryCooldownMs = Math.max(60_000, Number(process.env.PROTON_TOR_RECOVERY_COOLDOWN_MS ??
            process.env.MAILO_TOR_RECOVERY_COOLDOWN_MS ??
            DEFAULT_RECOVERY_COOLDOWN_MS));
        let torControlProbe = await (0, torControl_1.probeTorControl)();
        let isPolling = false;
        let isClosed = false;
        const pollingStates = new Map();
        console.info(`Proton Hydroxide Trigger "${this.getNode().name}" started in ${torControlProbe.available ? 'full' : 'limited'} recovery mode with ${accounts.length} account(s), mailbox "${mailbox}", polling=${pollingIntervalSeconds}s, initialDelay=${initialDelayMs}ms, concurrency=${normalized.hydroxide.concurrencyLimit}, connectTimeout=${normalized.hydroxide.connectionTimeoutMs}ms, authTimeout=${normalized.hydroxide.authTimeoutMs}ms. ${torControlProbe.available
            ? torControlProbe.message
            : `${torControlProbe.message} Full Tor recovery disabled. See ${(0, torControl_1.getTorRecoveryDocsUrl)()}`}`);
        const executePollCycle = async () => {
            if (isClosed || isPolling) {
                return;
            }
            isPolling = true;
            try {
                const resultGroups = await (0, protonHydroxideTransport_1.mapWithConcurrency)(accounts, normalized.hydroxide.concurrencyLimit, async (accountContext) => {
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
                        const items = await (0, protonHydroxideTransport_1.withHydroxideConnection)(normalized, { ...accountContext, mailbox }, async (connection) => {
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
                        });
                        state.consecutiveFailures = 0;
                        return items;
                    }
                    catch (error) {
                        if (isTransientPollingError(error)) {
                            state.consecutiveFailures += 1;
                        }
                        else {
                            state.consecutiveFailures = 0;
                        }
                        const now = Date.now();
                        const cooldownExpired = now - Math.max(state.lastRecoveryAt, lastGlobalRecoveryAt) >=
                            recoveryCooldownMs;
                        if (torControlProbe.available &&
                            state.consecutiveFailures >= failureThreshold &&
                            cooldownExpired) {
                            try {
                                await (0, torControl_1.requestTorNewnym)();
                                state.lastRecoveryAt = now;
                                lastGlobalRecoveryAt = now;
                                console.warn(`Proton Hydroxide Trigger "${this.getNode().name}" requested Tor NEWNYM after ${state.consecutiveFailures} consecutive failure(s) for account "${accountLabel}" mailbox "${mailbox}".`);
                            }
                            catch (recoveryError) {
                                torControlProbe = {
                                    available: false,
                                    authMode: torControlProbe.authMode,
                                    message: recoveryError instanceof Error
                                        ? recoveryError.message
                                        : String(recoveryError),
                                };
                                console.warn(`Proton Hydroxide Trigger "${this.getNode().name}" failed to request Tor NEWNYM: ${torControlProbe.message}. Falling back to limited recovery mode. See ${(0, torControl_1.getTorRecoveryDocsUrl)()}`);
                            }
                        }
                        console.warn(`Proton Hydroxide Trigger "${this.getNode().name}" account "${accountLabel}" mailbox "${mailbox}" polling skipped [mode=${torControlProbe.available ? 'full' : 'limited'}, failures=${state.consecutiveFailures}/${failureThreshold}, concurrency=${normalized.hydroxide.concurrencyLimit}, connectTimeout=${normalized.hydroxide.connectionTimeoutMs}ms]: ${formatPollingError(error)}`);
                        return [];
                    }
                });
                const flatItems = resultGroups.flat();
                if (!isClosed && flatItems.length) {
                    this.emit([flatItems]);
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