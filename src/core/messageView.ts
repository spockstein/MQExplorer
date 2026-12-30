import type { EntityRef, Message, MessageEdits, ProviderCapabilities } from '../providers/IMQProvider';

const PREVIEW_CHARS = 200;
const HEX_BYTES = 65536;
const BINARY_ATTRIBUTE = '[Binary data]';

export interface MessageRow {
    key: string;
    id: string;
    correlationId: string;
    time: string;
    size: number;
    preview: string;
    reason: string;
    deliveries: string;
    source: string;
    resent: boolean;
}

export const keyOf = (message: Message): string => message.key ?? message.id;

function bodyBytes(message: Message): Buffer {
    return Buffer.isBuffer(message.payload) ? message.payload : Buffer.from(message.payload ?? '', 'utf8');
}

/** False if showing the body as text, and sending that text back, would change it. */
export function isText(bytes: Buffer): boolean {
    return bytes.equals(Buffer.from(bytes.toString('utf8'), 'utf8')) && !bytes.includes(0);
}

function isoTime(time: Date | undefined): string {
    return time instanceof Date && !Number.isNaN(time.getTime()) ? time.toISOString() : '';
}

/** What the list shows. The body itself stays in the extension until it is opened. */
export function toRow(message: Message, resent: boolean): MessageRow {
    const bytes = bodyBytes(message);
    // Cut in bytes first, so a large body is not decoded for its first line
    const start = bytes.subarray(0, PREVIEW_CHARS * 4);
    const dead = message.deadLetter;
    return {
        key: keyOf(message),
        id: message.id,
        correlationId: message.correlationId ?? '',
        time: isoTime(message.timestamp),
        size: message.sizeBytes ?? bytes.length,
        preview: start.includes(0) ? '(binary)' : start.toString('utf8').slice(0, PREVIEW_CHARS).replace(/\s+/g, ' '),
        reason: dead?.reason ?? '',
        deliveries: String(dead?.deliveryCount ?? message.properties?.deliveryCount ?? ''),
        source: dead?.source?.name ?? '',
        resent
    };
}

/** Headers, application properties or attributes that can be shown and changed as JSON. */
export function editableHeaders(message: Message): Record<string, string | number | boolean> {
    const all = message.properties?.applicationProperties ?? message.properties?.headers ?? {};
    return Object.fromEntries(Object.entries(all).filter(([name, value]) =>
        ['string', 'number', 'boolean'].includes(typeof value) && value !== BINARY_ATTRIBUTE &&
        !/^x-(first-|last-)?death|^x-delivery-count$|^DeadLetter(Reason|ErrorDescription)$/.test(name)
    )) as Record<string, string | number | boolean>;
}

/** Only what the user changed, so everything else keeps its exact type. */
export function toEdits(message: Message, body: string | undefined, headers: Record<string, unknown> | undefined): MessageEdits {
    const edits: MessageEdits = {};
    if (body !== undefined && body !== bodyBytes(message).toString('utf8')) {
        edits.body = body;
    }
    if (headers) {
        const before = editableHeaders(message);
        const changed: NonNullable<MessageEdits['headers']> = {};
        for (const [name, value] of Object.entries(headers)) {
            if (!['string', 'number', 'boolean'].includes(typeof value)) {
                throw new Error(`Header "${name}" must be text, a number, true or false.`);
            }
            if (before[name] !== value) {
                changed[name] = value as string | number | boolean;
            }
        }
        for (const name of Object.keys(before).filter(n => !(n in headers))) {
            changed[name] = null;
        }
        if (Object.keys(changed).length > 0) {
            edits.headers = changed;
        }
    }
    return edits;
}

/** Values a webview can show. Buffers and dates do not survive the trip as they are. */
function plain(value: unknown): unknown {
    if (value instanceof Date) { return isoTime(value); }
    if (Buffer.isBuffer(value)) { return value.toString('hex'); }
    if (Array.isArray(value)) { return value.map(plain); }
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
    }
    return typeof value === 'bigint' ? value.toString() : value;
}

export function toDetails(message: Message, sizeLimit: number, withBody: boolean): Record<string, unknown> {
    const bytes = bodyBytes(message);
    const omitted = !withBody && bytes.length > sizeLimit;
    const text = !omitted && isText(bytes);
    // Some programs send the zero that ends a string. The rest can be read, but must not be edited
    let end = bytes.length;
    while (!omitted && end > 0 && bytes[end - 1] === 0) { end--; }
    const shown = bytes.subarray(0, end);
    const readable = text || (!omitted && end > 0 && isText(shown));
    return {
        row: toRow(message, false),
        omitted,
        isText: text,
        readable,
        body: omitted ? '' : readable ? shown.toString('utf8') : '',
        hex: omitted ? '' : hexDump(bytes.subarray(0, HEX_BYTES)),
        hexCut: !omitted && bytes.length > HEX_BYTES,
        properties: plain(message.properties ?? {}),
        headers: editableHeaders(message),
        deadLetter: plain(message.deadLetter)
    };
}

export function hexDump(bytes: Buffer): string {
    const lines: string[] = [];
    for (let i = 0; i < bytes.length; i += 16) {
        const part = bytes.subarray(i, i + 16);
        const hex = [...part].map(b => b.toString(16).padStart(2, '0')).join(' ').padEnd(47);
        const ascii = [...part].map(b => b >= 32 && b < 127 ? String.fromCharCode(b) : '.').join('');
        lines.push(`${i.toString(16).padStart(8, '0')}  ${hex}  ${ascii}`);
    }
    return lines.join('\n');
}

/** Tells the user what reading does to the messages, where it is not a plain look. */
export function browseNotice(browse: ProviderCapabilities['browse'] | undefined): string | undefined {
    switch (browse) {
        case 'requeues': return 'RabbitMQ cannot look at messages without taking them. Each one is returned to the queue, marked as redelivered.';
        case 'hides': return 'SQS cannot look at messages without receiving them. They are hidden from consumers for a moment and their receive count goes up by one.';
        default: return undefined;
    }
}

export function sameEntity(a: EntityRef, b: EntityRef): boolean {
    return a.kind === b.kind && a.name === b.name && a.topicName === b.topicName && a.subQueue === b.subQueue;
}
