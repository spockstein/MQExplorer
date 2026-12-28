/** The header IBM MQ puts in front of a message on a transmission queue. */
export interface TransmissionHeader {
    targetQueue: string;
    targetQueueManager: string;
    /** The descriptor the message had when the application sent it. */
    original: {
        format: string;
        persistence: number;
        priority: number;
        messageId: string;
        correlationId: string;
        replyToQueue: string;
        replyToQueueManager: string;
        userId: string;
        putDate: string;
        putTime: string;
        codedCharSetId: number;
    };
    body: Buffer;
}

const DESCRIPTOR = 104;
const HEADER_LENGTH = 428;

/** Returns undefined if the data does not start with a header this can read. */
export function parseTransmissionHeader(data: Buffer): TransmissionHeader | undefined {
    if (data.length < HEADER_LENGTH || data.toString('ascii', 0, 4) !== 'XQH ' ||
        data.toString('ascii', DESCRIPTOR, DESCRIPTOR + 4) !== 'MD  ') {
        return undefined;
    }
    // The version is 1, which shows the byte order
    const big = data.readInt32BE(4) === 1;
    const int = (at: number) => big ? data.readInt32BE(at) : data.readInt32LE(at);
    const text = (at: number, length: number) => data.toString('utf8', at, at + length).replace(/[\0 ]+$/, '');
    const hex = (at: number) => data.toString('hex', at, at + 24).toUpperCase();

    // Grouped and segmented messages carry a second, optional header
    let bodyStart = HEADER_LENGTH;
    let format = text(DESCRIPTOR + 32, 8);
    let codedCharSetId = int(DESCRIPTOR + 28);
    if (data.length >= HEADER_LENGTH + 72 && data.toString('ascii', HEADER_LENGTH, HEADER_LENGTH + 4) === 'MDE ') {
        format = text(HEADER_LENGTH + 20, 8);
        codedCharSetId = int(HEADER_LENGTH + 16);
        bodyStart += 72;
    }

    return {
        targetQueue: text(8, 48),
        targetQueueManager: text(56, 48),
        original: {
            format,
            codedCharSetId,
            priority: int(DESCRIPTOR + 40),
            persistence: int(DESCRIPTOR + 44),
            messageId: hex(DESCRIPTOR + 48),
            correlationId: hex(DESCRIPTOR + 72),
            replyToQueue: text(DESCRIPTOR + 100, 48),
            replyToQueueManager: text(DESCRIPTOR + 148, 48),
            userId: text(DESCRIPTOR + 196, 12),
            putDate: text(DESCRIPTOR + 304, 8),
            putTime: text(DESCRIPTOR + 312, 8)
        },
        body: data.subarray(bodyStart)
    };
}

const CODE_PAGES: Record<number, string> = {
    1208: 'utf-8', 819: 'latin1', 367: 'latin1', 1252: 'windows-1252', 437: 'latin1', 850: 'latin1',
    1200: 'utf-16le', 1202: 'utf-16le', 1201: 'utf-16be', 13488: 'utf-16be', 932: 'shift_jis', 943: 'shift_jis'
};

/** Decodes text in its code page. Anything that cannot be decoded is shown as hex. */
export function decodeMqText(body: Buffer, codedCharSetId: number): string {
    // 437 and 850 match Latin-1 only for plain ASCII
    const ascii = body.every(byte => byte < 0x80);
    const encoding = codedCharSetId <= 0 ? 'utf-8' : CODE_PAGES[codedCharSetId];
    if (encoding && (ascii || (codedCharSetId !== 437 && codedCharSetId !== 850))) {
        try {
            return new TextDecoder(encoding, { fatal: true }).decode(body);
        } catch {
            // Not valid in that code page
        }
    }
    return body.toString('hex').replace(/(..)(?=.)/g, '$1 ');
}
