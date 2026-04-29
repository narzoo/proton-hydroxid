import type { IExecuteFunctions, INodeExecutionData, INodeType, INodeTypeDescription } from 'n8n-workflow';
import { runProtonHydroxideCredentialTest } from '../shared/credentialTest';
export declare class ProtonHydroxide implements INodeType {
    description: INodeTypeDescription;
    methods: {
        credentialTest: {
            protonHydroxideConnectionTest: typeof runProtonHydroxideCredentialTest;
        };
    };
    execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]>;
}
