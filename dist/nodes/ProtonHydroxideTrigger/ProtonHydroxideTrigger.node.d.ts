import type { INodeType, INodeTypeDescription, ITriggerFunctions, ITriggerResponse } from 'n8n-workflow';
import { runProtonHydroxideCredentialTest } from '../shared/credentialTest';
export declare class ProtonHydroxideTrigger implements INodeType {
    description: INodeTypeDescription;
    methods: {
        credentialTest: {
            protonHydroxideConnectionTest: typeof runProtonHydroxideCredentialTest;
        };
    };
    trigger(this: ITriggerFunctions): Promise<ITriggerResponse>;
}
