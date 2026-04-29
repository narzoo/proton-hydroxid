import { getParts } from '@n8n/imap';
import type { Message } from '@n8n/imap';
import type { INodeExecutionData, ITriggerFunctions } from 'n8n-workflow';
import { simpleParser } from 'mailparser';

import type { ProtonHydroxideConnectionContext } from './types';

export type ProtonHydroxideTriggerFormat = 'raw' | 'resolved' | 'simple';

function addressValues(
	addressObject:
		| Awaited<ReturnType<typeof simpleParser>>['from']
		| Awaited<ReturnType<typeof simpleParser>>['to']
		| Awaited<ReturnType<typeof simpleParser>>['cc'],
) {
	if (!addressObject) {
		return [];
	}

	if (Array.isArray(addressObject)) {
		return addressObject;
	}

	return addressObject.value ?? [];
}

function getRawMessage(message: Message): string {
	const rawPart = message.parts.find((part) => (part as { which?: string }).which === '');
	if (rawPart && typeof rawPart.body === 'string') {
		return rawPart.body;
	}

	const textPart = message.parts.find(
		(part) => (part as { which?: string }).which?.toUpperCase() === 'TEXT',
	);
	if (textPart && typeof textPart.body === 'string') {
		return textPart.body;
	}

	return '';
}

function getHeaderPart(message: Message): Record<string, unknown> | undefined {
	const headerPart = message.parts.find((part) =>
		`${(part as { which?: string }).which ?? ''}`.startsWith('HEADER'),
	);
	if (headerPart && typeof headerPart.body === 'object' && headerPart.body) {
		return headerPart.body as Record<string, unknown>;
	}

	return undefined;
}

function getCommonMetadata(context: ProtonHydroxideConnectionContext, message: Message) {
	return {
		uid: message.attributes.uid,
		attributes: {
			...message.attributes,
			uid: message.attributes.uid,
		},
		mailbox: context.mailbox,
		accountLabel: context.account.label,
		accountEmail: context.account.username,
		protonHydroxide: {
			accountKey: context.accountKey,
			accountIndex: context.accountIndex,
			accountLabel: context.account.label,
			accountEmail: context.account.username,
			mailbox: context.mailbox,
		},
	};
}

async function addAttachments(
	triggerContext: ITriggerFunctions,
	item: INodeExecutionData,
	parsedAttachments: Awaited<ReturnType<typeof simpleParser>>['attachments'],
	attachmentPrefix: string,
) {
	if (!parsedAttachments.length) {
		return;
	}

	item.binary ??= {};

	for (const [index, attachment] of parsedAttachments.entries()) {
		if (!attachment.content) {
			continue;
		}

		const key = `${attachmentPrefix}${index}`;
		item.binary[key] = await triggerContext.helpers.prepareBinaryData(
			attachment.content,
			attachment.filename ?? `${key}.bin`,
			attachment.contentType,
		);
	}
}

export async function formatMailMessage(
	triggerContext: ITriggerFunctions,
	format: ProtonHydroxideTriggerFormat,
	message: Message,
	context: ProtonHydroxideConnectionContext,
	downloadAttachments: boolean,
	attachmentPrefix: string,
): Promise<INodeExecutionData> {
	const common = getCommonMetadata(context, message);
	const rawMessage = getRawMessage(message);

	if (format === 'raw') {
		return {
			json: {
				...common,
				raw: Buffer.from(rawMessage, 'utf8').toString('base64'),
			},
		};
	}

	const parsed = await simpleParser(rawMessage);

	if (format === 'resolved') {
		const item: INodeExecutionData = {
			json: {
				...common,
				...parsed,
			},
		};

		if (downloadAttachments) {
			await addAttachments(triggerContext, item, parsed.attachments, attachmentPrefix);
		}

		return item;
	}

	const headers = getHeaderPart(message);
	const item: INodeExecutionData = {
		json: {
			...common,
			from: addressValues(parsed.from),
			to: addressValues(parsed.to),
			cc: addressValues(parsed.cc),
			subject: parsed.subject ?? '',
			date: parsed.date?.toISOString() ?? undefined,
			textPlain: parsed.text ?? '',
			textHtml: parsed.html ? `${parsed.html}` : '',
			metadata: headers ?? {},
			hasAttachments: getParts(message.attributes.struct ?? []).some(
				(part) => part.disposition?.type?.toUpperCase() === 'ATTACHMENT',
			),
		},
	};

	if (downloadAttachments) {
		await addAttachments(triggerContext, item, parsed.attachments, attachmentPrefix);
	}

	return item;
}
