/**
 * IBM MQ's Programmable Command Format, the binary format of admin commands and
 * their replies. Numbers are IBM's constants; the ibmmq library may be missing.
 */
export const PCF = {
    CMD_INQUIRE_Q: 13,
    CMD_INQUIRE_Q_NAMES: 18,
    CA_Q_NAME: 2016,
    CA_Q_DESC: 2013,
    CA_BASE_Q_NAME: 2002,
    CA_REMOTE_Q_NAME: 2018,
    CA_REMOTE_Q_MGR_NAME: 2017,
    CA_XMIT_Q_NAME: 2024,
    CACF_Q_NAMES: 3011,
    IA_Q_TYPE: 20,
    IA_USAGE: 12,
    IA_CURRENT_Q_DEPTH: 3,
    IA_MAX_Q_DEPTH: 15,
    IA_DEF_PERSISTENCE: 5,
    IA_DEF_PRIORITY: 6,
    IACF_Q_ATTRS: 1002,
    IACF_ALL: 1009,
    QT_LOCAL: 1,
    QT_MODEL: 2,
    QT_ALIAS: 3,
    QT_REMOTE: 6,
    QT_CLUSTER: 7,
    QT_ALL: 1001,
    US_TRANSMISSION: 1
} as const;

const HEADER_LENGTH = 36;
const TYPE = { COMMAND: 1, INTEGER: 3, STRING: 4, INTEGER_LIST: 5, STRING_LIST: 6 };

export type PcfValue = number | string | number[] | string[];

export interface PcfMessage {
    command: number;
    /** True on the last reply to a command. */
    last: boolean;
    compCode: number;
    reason: number;
    values: Map<number, PcfValue>;
}

function int32s(...values: number[]): Buffer {
    const buffer = Buffer.alloc(values.length * 4);
    values.forEach((value, i) => buffer.writeInt32BE(value, i * 4));
    return buffer;
}

/** A command that asks about queues by name, where * matches anything. Integers are big-endian. */
export function buildQueueInquiry(command: number, name: string): Buffer {
    const text = Buffer.from(name, 'ascii');
    const padded = Buffer.alloc(Math.ceil(text.length / 4) * 4);
    text.copy(padded);

    const parameters = [
        Buffer.concat([int32s(TYPE.STRING, 20 + padded.length, PCF.CA_Q_NAME, 0, text.length), padded]),
        int32s(TYPE.INTEGER, 16, PCF.IA_Q_TYPE, PCF.QT_ALL)
    ];
    if (command === PCF.CMD_INQUIRE_Q) {
        parameters.push(int32s(TYPE.INTEGER_LIST, 20, PCF.IACF_Q_ATTRS, 1, PCF.IACF_ALL));
    }
    return Buffer.concat([int32s(TYPE.COMMAND, HEADER_LENGTH, 3, command, 1, 1, 0, 0, parameters.length), ...parameters]);
}

/** Reads one reply. Parameters of a kind not needed here are skipped. */
export function parsePcf(data: Buffer): PcfMessage {
    if (data.length < HEADER_LENGTH) {
        throw new Error('The queue manager sent a reply that is too short');
    }
    // The header length is always 36, which shows the byte order
    const big = data.readInt32BE(4) === HEADER_LENGTH;
    if (!big && data.readInt32LE(4) !== HEADER_LENGTH) {
        throw new Error('The queue manager sent a reply in an unknown format');
    }
    const int = (at: number) => big ? data.readInt32BE(at) : data.readInt32LE(at);
    const text = (at: number, length: number) =>
        data.toString('utf8', at, at + length).replace(/[\0 ]+$/, '');

    const values = new Map<number, PcfValue>();
    let offset = HEADER_LENGTH;
    for (let i = 0; i < int(32); i++) {
        const length = offset + 12 <= data.length ? int(offset + 4) : 0;
        if (length < 12 || offset + length > data.length) {
            throw new Error('The queue manager sent a reply that is cut short');
        }
        const parameter = int(offset + 8);
        switch (int(offset)) {
            case TYPE.INTEGER:
                values.set(parameter, int(offset + 12));
                break;
            case TYPE.STRING:
                values.set(parameter, text(offset + 20, int(offset + 16)));
                break;
            case TYPE.INTEGER_LIST:
                values.set(parameter, Array.from({ length: int(offset + 12) }, (_, n) => int(offset + 16 + n * 4)));
                break;
            case TYPE.STRING_LIST: {
                const size = int(offset + 20);
                values.set(parameter, Array.from({ length: int(offset + 16) }, (_, n) => text(offset + 24 + n * size, size)));
                break;
            }
        }
        offset += length;
    }

    return { command: int(12), last: int(20) === 1, compCode: int(24), reason: int(28), values };
}
