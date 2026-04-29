"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.formatMailMessage = formatMailMessage;
const imap_1 = require("@n8n/imap");
const mailparser_1 = require("mailparser");
function addressValues(addressObject) {
    if (!addressObject) {
        return [];
    }
    if (Array.isArray(addressObject)) {
        return addressObject;
    }
    return addressObject.value ?? [];
}
function getRawMessage(message) {
    const rawPart = message.parts.find((part) => part.which === '');
    if (rawPart && typeof rawPart.body === 'string') {
        return rawPart.body;
    }
    const textPart = message.parts.find((part) => part.which?.toUpperCase() === 'TEXT');
    if (textPart && typeof textPart.body === 'string') {
        return textPart.body;
    }
    return '';
}
function getHeaderPart(message) {
    const headerPart = message.parts.find((part) => `${part.which ?? ''}`.startsWith('HEADER'));
    if (headerPart && typeof headerPart.body === 'object' && headerPart.body) {
        return headerPart.body;
    }
    return undefined;
}
function getCommonMetadata(context, message) {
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
async function addAttachments(triggerContext, item, parsedAttachments, attachmentPrefix) {
    if (!parsedAttachments.length) {
        return;
    }
    item.binary ??= {};
    for (const [index, attachment] of parsedAttachments.entries()) {
        if (!attachment.content) {
            continue;
        }
        const key = `${attachmentPrefix}${index}`;
        item.binary[key] = await triggerContext.helpers.prepareBinaryData(attachment.content, attachment.filename ?? `${key}.bin`, attachment.contentType);
    }
}
async function formatMailMessage(triggerContext, format, message, context, downloadAttachments, attachmentPrefix) {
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
    const parsed = await (0, mailparser_1.simpleParser)(rawMessage);
    if (format === 'resolved') {
        const item = {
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
    const item = {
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
            hasAttachments: (0, imap_1.getParts)(message.attributes.struct ?? []).some((part) => part.disposition?.type?.toUpperCase() === 'ATTACHMENT'),
        },
    };
    if (downloadAttachments) {
        await addAttachments(triggerContext, item, parsed.attachments, attachmentPrefix);
    }
    return item;
}
//# sourceMappingURL=formatters.js.map