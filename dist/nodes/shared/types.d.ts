export interface ProtonHydroxideAccountConfig {
    label: string;
    username: string;
    password: string;
    notes?: string;
}
export interface ProtonHydroxideCredentialData {
    hydroxideHost: string;
    hydroxidePort: number;
    connectionTimeoutMs?: number;
    authTimeoutMs?: number;
    socketTimeoutMs?: number;
    concurrencyLimit?: number;
    accounts?: {
        account?: Array<{
            label?: string;
            username?: string;
            password?: string;
            notes?: string;
        }>;
    };
}
export interface HydroxideConnectionConfig {
    host: string;
    port: number;
    connectionTimeoutMs: number;
    authTimeoutMs: number;
    socketTimeoutMs: number;
    concurrencyLimit: number;
}
export interface NormalizedProtonHydroxideCredential {
    hydroxide: HydroxideConnectionConfig;
    accounts: ProtonHydroxideAccountConfig[];
}
export interface ProtonHydroxideConnectionContext {
    account: ProtonHydroxideAccountConfig;
    accountIndex: number;
    accountKey: string;
    mailbox: string;
}
