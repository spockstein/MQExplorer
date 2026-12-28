export const TEMPLATE_SCHEMA = 'mqexplorer-template-v1';

/** What the send form is filled with. */
export interface MessageDraft {
    name?: string;
    body: string;
    /** Named fields of the form, such as contentType or routingKey. */
    fields: Record<string, string>;
    /** Everything else: headers, application properties or attributes. */
    headers: Record<string, unknown>;
    warnings: string[];
}

const SECRET_NAME = /pass(word|wd|phrase|code)|secret|api[-_]?key|access[-_]?key|private[-_]?key|credential|^token$|(access|auth|bearer|refresh)[-_]?token/i;
const SECRET_VALUE = [
    /\b(AKIA|ASIA)[0-9A-Z]{16}\b/,
    /SharedAccessKey=/i,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i
];

/** Where something that looks like a secret was found, never the value. */
export function findSecrets(value: unknown, path = ''): string[] {
    if (typeof value === 'string') {
        return SECRET_VALUE.some(pattern => pattern.test(value)) ? [path || 'the body'] : [];
    }
    if (!value || typeof value !== 'object') {
        return [];
    }
    return Object.entries(value).flatMap(([name, child]) => {
        const at = path ? `${path}.${name}` : name;
        return SECRET_NAME.test(name) && (typeof child === 'string' || typeof child === 'number') && String(child) !== ''
            ? [at] : findSecrets(child, at);
    });
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Reads a template. A file without our $schema is the message itself.
 * @param fieldNames Fields the send form has for this broker; other properties become headers
 * @param readBodyFile Must refuse a file outside the workspace
 */
export async function parseTemplate(
    text: string, providerType: string, fieldNames: ReadonlySet<string>, readBodyFile: (path: string) => Promise<string>
): Promise<MessageDraft> {
    let json: unknown;
    try {
        json = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
        // Only a broken template is an error. Any other text is a body
        if (text.includes(TEMPLATE_SCHEMA)) {
            throw new Error(`The template is not valid JSON: ${(error as Error).message}`);
        }
        return { body: text, fields: {}, headers: {}, warnings: secretWarning(findSecrets(text)) };
    }
    if (!isObject(json) || json.$schema !== TEMPLATE_SCHEMA) {
        return { body: text, fields: {}, headers: {}, warnings: secretWarning(findSecrets(json)) };
    }

    const { name, body, bodyFile, contentType, properties, [providerType]: own } = json;
    if (body !== undefined && bodyFile !== undefined) {
        throw new Error('A template can have "body" or "bodyFile", not both.');
    }
    if (bodyFile !== undefined && typeof bodyFile !== 'string') {
        throw new Error('"bodyFile" must be a path inside the workspace.');
    }
    for (const [key, value] of Object.entries({ properties, [providerType]: own })) {
        if (value !== undefined && !isObject(value)) {
            throw new Error(`"${key}" must be a JSON object.`);
        }
    }

    const fields: Record<string, string> = {};
    const headers: Record<string, unknown> = {};
    const put = (key: string, value: unknown) => {
        if (fieldNames.has(key)) {
            fields[key] = String(value);
        } else {
            headers[key] = value;
        }
    };
    if (contentType !== undefined) {
        put('contentType', contentType);
    }
    Object.entries({ ...(properties as object), ...(own as object) }).forEach(([key, value]) => put(key, value));

    const fileBody = bodyFile === undefined ? undefined : await readBodyFile(bodyFile);
    return {
        name: typeof name === 'string' ? name : undefined,
        body: fileBody ?? (typeof body === 'string' ? body : body === undefined ? '' : JSON.stringify(body, null, 2)),
        fields,
        headers,
        warnings: secretWarning([...findSecrets(json), ...(fileBody ? findSecrets(fileBody) : [])])
    };
}

function secretWarning(places: string[]): string[] {
    return places.length === 0 ? [] :
        [`This looks like it holds a secret, in: ${[...new Set(places)].join(', ')}. Templates are plain files, so do not commit one with a real secret.`];
}
