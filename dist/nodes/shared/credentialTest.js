"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.runProtonHydroxideCredentialTest = runProtonHydroxideCredentialTest;
const protonHydroxideTransport_1 = require("./protonHydroxideTransport");
async function runProtonHydroxideCredentialTest(credential) {
    try {
        const normalized = (0, protonHydroxideTransport_1.normalizeCredentialData)((credential.data ?? {}));
        const accounts = (0, protonHydroxideTransport_1.getConfiguredAccounts)(normalized);
        if (!accounts.length) {
            return {
                status: 'Error',
                message: 'Add at least one Proton account to this credential.',
            };
        }
        for (const account of accounts) {
            try {
                await (0, protonHydroxideTransport_1.testHydroxideAccountConnection)(normalized, account);
            }
            catch (error) {
                return {
                    status: 'Error',
                    message: `Account ${account.account.username} failed: ${error instanceof Error ? error.message : 'Unknown connection error'}`,
                };
            }
        }
        return {
            status: 'OK',
            message: `Connection to Hydroxide IMAP succeeded for ${accounts.length} account(s).`,
        };
    }
    catch (error) {
        return {
            status: 'Error',
            message: error instanceof Error
                ? error.message
                : 'Unknown Proton Hydroxide connection error',
        };
    }
}
//# sourceMappingURL=credentialTest.js.map