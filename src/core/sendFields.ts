export interface SendField {
    name: string;
    label: string;
    type?: 'text' | 'number' | 'select' | 'datetime-local';
    options?: Array<[value: string, label: string]>;
    hint?: string;
    required?: boolean;
    /** Offers to fill in a random MQ identifier. */
    generate?: boolean;
}

export interface SendForm {
    fields: SendField[];
    /** What this broker calls its custom headers, and where the provider expects them. */
    headers?: { label: string; property: 'headers' | 'applicationProperties' };
}

const contentType: SendField = { name: 'contentType', label: 'Content type', hint: 'Such as application/json' };
const correlationId: SendField = { name: 'correlationId', label: 'Correlation ID' };
const messageId: SendField = { name: 'messageId', label: 'Message ID', hint: 'Leave empty for a new one' };

/** Only what the provider really sends, so no field is silently ignored. */
export function sendForm(providerType: string, target: { topic: boolean; name: string }): SendForm {
    switch (providerType) {
        case 'rabbitmq': return {
            fields: [
                ...(target.topic ? [{ name: 'routingKey', label: 'Routing key', hint: 'Decides which bound queues get the message' }] : []),
                contentType, correlationId, messageId,
                { name: 'replyTo', label: 'Reply to' },
                { name: 'type', label: 'Type' },
                { name: 'priority', label: 'Priority', type: 'number' },
                { name: 'expiration', label: 'Expiration (ms)', type: 'number' },
                { name: 'deliveryMode', label: 'Delivery mode', type: 'select', options: [['', 'Persistent (default)'], ['1', 'Not persistent']] }
            ],
            headers: { label: 'Headers', property: 'headers' }
        };
        case 'azureservicebus': return {
            fields: [
                contentType, { name: 'subject', label: 'Subject' }, correlationId, messageId,
                { name: 'sessionId', label: 'Session ID' }, { name: 'partitionKey', label: 'Partition key' },
                { name: 'to', label: 'To' }, { name: 'replyTo', label: 'Reply to' },
                { name: 'replyToSessionId', label: 'Reply to session ID' },
                { name: 'timeToLive', label: 'Time to live (ms)', type: 'number' },
                { name: 'scheduledEnqueueTime', label: 'Send at', type: 'datetime-local' }
            ],
            headers: { label: 'Application properties', property: 'applicationProperties' }
        };
        case 'awssqs': return {
            fields: [
                ...(target.name.endsWith('.fifo') ? [
                    { name: 'messageGroupId', label: 'Message group ID', required: true },
                    { name: 'messageDeduplicationId', label: 'Deduplication ID', hint: 'Leave empty for a new one. The same ID within 5 minutes is discarded' }
                ] : [{ name: 'delaySeconds', label: 'Delay (seconds)', type: 'number' as const }]),
                { ...contentType, hint: 'Sent as an attribute' }, { ...correlationId, hint: 'Sent as an attribute' }
            ],
            headers: { label: 'Message attributes', property: 'headers' }
        };
        case 'ibmmq': return {
            fields: [
                { name: 'format', label: 'Format', type: 'select', options: [['', 'Default'], ['MQSTR', 'String (MQSTR)'], ['MQFMT_NONE', 'None']] },
                { name: 'persistence', label: 'Persistence', type: 'select', options: [['', 'Default'], ['1', 'Persistent'], ['0', 'Not persistent'], ['2', 'As the queue defines']] },
                { name: 'priority', label: 'Priority', type: 'select', options: [['', 'Default'], ...Array.from({ length: 10 }, (_, i): [string, string] => [String(i), String(i)])] },
                { name: 'correlationId', label: 'Correlation ID (hex)', generate: true },
                { name: 'replyToQueue', label: 'Reply to queue' },
                { name: 'replyToQueueManager', label: 'Reply to queue manager' }
            ]
        };
        case 'kafka': return {
            fields: [{ name: 'key', label: 'Key' }, correlationId], headers: { label: 'Headers', property: 'headers' }
        };
        default: return {
            fields: [
                contentType, correlationId, { name: 'replyTo', label: 'Reply to' }, { name: 'type', label: 'Type' },
                { name: 'priority', label: 'Priority', type: 'number' }, { name: 'expiration', label: 'Expiration (ms since 1970)', type: 'number' }
            ],
            headers: { label: 'Headers', property: 'headers' }
        };
    }
}

const NUMBERS = new Set(['priority', 'persistence', 'deliveryMode', 'delaySeconds']);

/** The filled-in form, as the provider takes it. Throws if something is missing or wrong. */
export function toProperties(form: SendForm, values: Record<string, unknown>, headers: string): Record<string, unknown> {
    const properties: Record<string, unknown> = {};
    for (const field of form.fields) {
        const value = String(values[field.name] ?? '').trim();
        if (!value) {
            if (field.required) {
                throw new Error(`Enter the ${field.label.toLowerCase()}.`);
            }
            continue;
        }
        if (field.type === 'number' && !/^\d+$/.test(value)) {
            throw new Error(`${field.label} must be a whole number.`);
        }
        properties[field.name] = NUMBERS.has(field.name) ? Number(value) : value;
    }
    if (form.headers && headers.trim()) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(headers);
        } catch (error) {
            throw new Error(`${form.headers.label} are not valid JSON: ${(error as Error).message}`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`${form.headers.label} must be a JSON object, such as {"tenant": "eu"}.`);
        }
        if (Object.keys(parsed).length > 0) {
            properties[form.headers.property] = parsed;
        }
    }
    return properties;
}
