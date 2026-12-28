// The page for sending a message. Everything from outside is set as text or as a field value.
(function () {
    const vscode = acquireVsCodeApi();
    const { title, form, profile, environment, draft } = window.initialData;
    const app = document.getElementById('app');

    function el(tag, props, ...children) {
        const node = document.createElement(tag);
        for (const [name, value] of Object.entries(props || {})) {
            if (name.startsWith('on')) { node.addEventListener(name.slice(2), value); } else if (value !== undefined) { node.setAttribute(name, value); }
        }
        node.append(...children.filter(child => child !== undefined));
        return node;
    }

    const body = el('textarea', { id: 'body', spellcheck: 'false' });
    const headers = form.headers ? el('textarea', { id: 'headers', spellcheck: 'false', placeholder: '{"tenant": "eu"}' }) : undefined;
    const status = el('p', { role: 'status', class: 'muted' });
    const sendButton = el('button', { type: 'submit', class: 'primary' }, 'Send');

    const inputs = {};
    const fields = form.fields.map(field => {
        const id = `field-${field.name}`;
        const input = field.type === 'select'
            ? el('select', { id }, ...field.options.map(([value, label]) => el('option', { value }, label)))
            : el('input', { id, type: field.type || 'text', min: field.type === 'number' ? '0' : undefined, required: field.required ? '' : undefined });
        inputs[field.name] = input;
        if (field.hint) { input.setAttribute('aria-describedby', `${id}-hint`); }
        return el('div', {},
            el('label', { for: id }, field.required ? `${field.label} (required)` : field.label), input,
            field.hint ? el('span', { class: 'muted', id: `${id}-hint` }, field.hint) : undefined,
            field.generate ? el('button', {
                type: 'button',
                onclick: () => {
                    input.value = [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
                }
            }, 'Generate') : undefined);
    });

    app.append(
        el('h1', {}, title),
        el('div', { class: 'muted' },
            environment ? el('span', { class: `badge ${environment}` }, `[${environment.toUpperCase()}] `) : '[NO ENV] ', profile || ''),
        ...((draft && draft.warnings) || []).map(text => el('p', { class: 'note' }, text)),
        el('form', {
            onsubmit: event => {
                event.preventDefault();
                sendButton.disabled = true;
                status.textContent = 'Sending...';
                vscode.postMessage({
                    type: 'send', body: body.value, headers: headers ? headers.value : '',
                    fields: Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.value]))
                });
            }
        },
        el('label', { for: 'body' }, 'Body'), body,
        el('div', { class: 'bar' }, el('button', { type: 'button', onclick: () => vscode.postMessage({ type: 'loadBody' }) }, 'Load Body From File')),
        el('div', { class: 'field-row' }, ...fields),
        headers ? el('label', { for: 'headers' }, `${form.headers.label}, as JSON`) : undefined, headers,
        el('div', { class: 'bar' }, sendButton, el('button', { type: 'button', onclick: () => vscode.postMessage({ type: 'cancel' }) }, 'Close')),
        status));

    if (draft) {
        body.value = draft.body;
        for (const [name, value] of Object.entries(draft.fields)) {
            if (inputs[name]) { inputs[name].value = value; }
        }
        if (headers && Object.keys(draft.headers).length) { headers.value = JSON.stringify(draft.headers, null, 2); }
    }

    window.addEventListener('message', ({ data }) => {
        if (data.type === 'body') {
            body.value = data.body;
            return;
        }
        sendButton.disabled = false;
        status.textContent = data.type === 'sent' ? `Sent at ${new Date().toLocaleTimeString()}` : 'Not sent.';
    });
    body.focus();
}());
