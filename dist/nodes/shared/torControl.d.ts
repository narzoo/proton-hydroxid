export interface TorControlProbeResult {
    available: boolean;
    authMode: 'password' | 'cookie';
    message: string;
}
export declare function getTorRecoveryDocsUrl(): string;
export declare function probeTorControl(): Promise<TorControlProbeResult>;
export declare function requestTorNewnym(): Promise<void>;
