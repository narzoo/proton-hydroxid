import type { Message } from '@n8n/imap';
import type { INodeExecutionData, ITriggerFunctions } from 'n8n-workflow';
import type { ProtonHydroxideConnectionContext } from './types';
export type ProtonHydroxideTriggerFormat = 'raw' | 'resolved' | 'simple';
export declare function formatMailMessage(triggerContext: ITriggerFunctions, format: ProtonHydroxideTriggerFormat, message: Message, context: ProtonHydroxideConnectionContext, downloadAttachments: boolean, attachmentPrefix: string): Promise<INodeExecutionData>;
