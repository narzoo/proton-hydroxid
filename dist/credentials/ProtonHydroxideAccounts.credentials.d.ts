import type { ICredentialType, INodeProperties } from 'n8n-workflow';
export declare class ProtonHydroxideAccounts implements ICredentialType {
    name: string;
    displayName: string;
    documentationUrl: string;
    supportedNodes: string[];
    icon: "fa:atom";
    properties: INodeProperties[];
}
