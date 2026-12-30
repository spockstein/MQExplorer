// The page of the message browser. Message content is only ever set as text, never as HTML.
(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    const send = (type, data) => vscode.postMessage({ type, ...data });

    /** Creates an element. Children are nodes or text. */
    function el(tag, props, ...children) {
        const node = document.createElement(tag);
        for (const [name, value] of Object.entries(props || {})) {
            if (name.startsWith('on')) {
                node.addEventListener(name.slice(2), value);
            } else if (name in node && typeof value !== 'string') {
                node[name] = value;
            } else if (value !== undefined) {
                node.setAttribute(name, value);
            }
        }
        node.append(...children.filter(child => child !== undefined && child !== null));
        return node;
    }
    const button = (text, onclick, props) => el('button', { type: 'button', onclick, ...props }, text);
    const fill = (node, ...children) => node.replaceChildren(...children.filter(child => child !== undefined && child !== null));
    const size = bytes => bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
    const time = iso => iso ? new Date(iso).toLocaleString() : '';

    let state;
    let rows = [];
    let page = { page: 0, hasNext: false, warnings: [] };
    let details;
    let tab;
    let busy = false;
    let loading = true;
    let editing = false;
    const selected = new Set();

    const header = el('header');
    const notices = el('div');
    const toolbar = el('div', { class: 'bar', role: 'toolbar', 'aria-label': 'Message actions' });
    const filter = el('input', { type: 'text', id: 'filter', placeholder: 'Filter loaded messages', 'aria-label': 'Filter loaded messages', oninput: drawList });
    const filterInfo = el('span', { class: 'muted', 'aria-live': 'polite' });
    const popup = el('section', { hidden: true, class: 'panel', tabindex: '-1' });
    const report = el('section', { hidden: true, class: 'panel', tabindex: '-1', 'aria-live': 'polite' });
    const list = el('table', { id: 'list' });
    const status = el('p', { class: 'muted', role: 'status' });
    const detail = el('section', { hidden: true, class: 'panel', 'aria-label': 'Selected message' });
    app.append(header, notices, toolbar, el('div', { class: 'bar' }, filter, filterInfo), popup, report, el('div', { class: 'scroll' }, list), status, detail);

    const visible = () => {
        const text = filter.value.trim().toLowerCase();
        return !text ? rows : rows.filter(row =>
            [row.id, row.correlationId, row.reason, row.source, row.preview].some(value => value.toLowerCase().includes(text)));
    };

    function drawHeader() {
        fill(header,
            el('h1', {}, state.title),
            el('div', { class: 'muted' },
                state.environment
                    ? el('span', { class: `badge ${state.environment}` }, `[${state.environment.toUpperCase()}] `) : '[NO ENV] ',
                state.profile,
                state.count === undefined ? ' · count not available' : ` · ${state.count} messages`,
                state.locked ? ' · read-only' : ''));

        const texts = [state.notice, ...page.warnings].filter(Boolean);
        fill(notices, ...texts.map(text => el('p', { class: 'note' }, text)), state.rules && state.rules.length ? drawRules() : undefined);
    }

    function drawRules() {
        return el('details', {}, el('summary', {}, `Subscription filter rules (${state.rules.length})`),
            el('table', {},
                el('thead', {}, el('tr', {}, ...['Rule', 'Type', 'Filter', 'Action'].map(t => el('th', { scope: 'col' }, t)))),
                el('tbody', {}, ...state.rules.map(rule => el('tr', {},
                    ...[rule.name, rule.filterType, rule.filter || '(matches all)', rule.action || '(none)'].map(t => el('td', {}, t)))))));
    }

    /** A disabled button keeps a reason, for the mouse and for screen readers. */
    function action(text, onclick, enabled, props) {
        const reason = state.blocked || (busy ? 'Another action is running' : undefined);
        const label = reason ? `${text}: ${reason}` : undefined;
        return button(text, onclick, { disabled: !!reason || !enabled, title: reason, 'aria-label': label, ...props });
    }

    function drawToolbar() {
        const { show } = state;
        const count = selected.size;
        const n = count ? ` (${count})` : '';
        fill(toolbar,
            button(state.readLabel, () => send('refresh'), { disabled: loading || busy }),
            button('Previous Page', () => send('previous'), { disabled: loading || page.page === 0 }),
            el('span', {}, `Page ${page.page + 1}`),
            button('Next Page', () => send('next'), { disabled: loading || !page.hasNext }),
            show.resend ? action(`Resend Selected${n}`, () => send('previewResend', { keys: [...selected] }), count > 0, { class: 'primary' }) : undefined,
            show.resend ? action('Resend All', () => send('previewResend', { all: true }), rows.length > 0) : undefined,
            show.redrive ? action('Redrive All', () => send('redrive'), rows.length > 0) : undefined,
            show.delete ? action(`Delete Selected${n}`, () => send('delete', { keys: [...selected] }), count > 0) : undefined,
            state.locked ? button('Unlock for Changes', () => send('unlock')) : undefined);
    }

    function drawList() {
        const shown = visible();
        const dead = state && state.deadLetters;
        filterInfo.textContent = filter.value.trim()
            ? `${shown.length} of the ${rows.length} loaded messages match. Other pages are not searched.` : '';
        const all = el('input', {
            type: 'checkbox', 'aria-label': 'Select all shown messages',
            checked: shown.length > 0 && shown.every(row => selected.has(row.key)),
            onchange: event => {
                shown.forEach(row => event.target.checked ? selected.add(row.key) : selected.delete(row.key));
                drawList();
                drawToolbar();
            }
        });
        const columns = ['Message ID', 'Time', 'Size', ...(dead ? ['Reason', 'Deliveries', 'From'] : ['Correlation ID']), 'Body'];
        fill(list,
            el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, all), ...columns.map(name => el('th', { scope: 'col' }, name)))),
            el('tbody', {}, ...shown.map(row => {
                const open = () => { editing = false; send('open', { key: row.key }); };
                const box = el('input', {
                    type: 'checkbox', checked: selected.has(row.key), 'aria-label': `Select message ${row.id}`,
                    onclick: event => event.stopPropagation(),
                    onchange: event => {
                        if (event.target.checked) { selected.add(row.key); } else { selected.delete(row.key); }
                        all.checked = shown.every(r => selected.has(r.key));
                        drawToolbar();
                    }
                });
                const cells = [
                    row.resent ? `${row.id} (resent)` : row.id, time(row.time), size(row.size),
                    ...(dead ? [row.reason, row.deliveries, row.source] : [row.correlationId])
                ];
                return el('tr', {
                    tabindex: '0', 'aria-selected': String(!!details && details.row.key === row.key), 'data-key': row.key,
                    onclick: open,
                    onkeydown: event => {
                        if (event.target !== event.currentTarget) { return; }
                        if (event.key === 'Enter') { open(); }
                        if (event.key === ' ') { event.preventDefault(); box.click(); }
                        const next = event.key === 'ArrowDown' ? 'nextElementSibling' : event.key === 'ArrowUp' ? 'previousElementSibling' : '';
                        if (next && event.currentTarget[next]) { event.preventDefault(); event.currentTarget[next].focus(); }
                    }
                }, el('td', {}, box), ...cells.map(text => el('td', { title: text }, text)), el('td', { class: 'body' }, row.preview));
            })));
    }

    // Above this size the body is laid out but not coloured, to keep the page quick
    const COLOR_LIMIT = 200000;
    const XML_TOKEN = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<\?[\s\S]*?(?:\?>|$)|<(?:[^<>"']|"[^"<]*"|'[^'<]*')*>|[^<]+|</g;
    const JSON_TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

    /** A list of [text, colour] parts, or undefined if the body is not JSON. */
    function jsonParts(text) {
        let shown;
        try { shown = JSON.stringify(JSON.parse(text.replace(/^\uFEFF/, '')), null, 2); } catch { return undefined; }
        if (shown.length > COLOR_LIMIT) { return [[shown]]; }
        const parts = [];
        let at = 0;
        for (const match of shown.matchAll(JSON_TOKEN)) {
            const token = match[1] || match[0];
            parts.push([shown.slice(at, match.index)], [token, match[2] ? 'name' : match[1] ? 'string' : 'number']);
            at = match.index + token.length;
        }
        parts.push([shown.slice(at)]);
        return parts;
    }

    /** The same for XML. It only has to look like XML: a cut or slightly wrong document is still worth reading. */
    function xmlParts(text) {
        const source = text.replace(/^[\s\uFEFF]+/, '');
        if (!/^<[\w!?:]/.test(source) || !/<\/|\/>/.test(source)) { return undefined; }
        const parts = [];
        let depth = 0;
        let last = '';
        for (const [token] of source.matchAll(XML_TOKEN)) {
            const kind = /^<[!?]/.test(token) ? 'comment' : /^<\/.*>$/s.test(token) ? 'close' : /^<.*\/>$/s.test(token) ? 'single' : /^<.*>$/s.test(token) ? 'open' : 'text';
            // Space between tags is replaced by the layout
            if (kind === 'text' && !token.trim() && last !== 'text') { continue; }
            if (kind === 'close') { depth = Math.max(0, depth - 1); }
            if (last && kind !== 'text' && last !== 'text' && !(kind === 'close' && last === 'open')) {
                parts.push(['\n' + '  '.repeat(Math.min(depth, 100))]);
            }
            if (kind === 'open') { depth++; }
            last = kind;
            if (kind === 'text' || kind === 'comment' || source.length > COLOR_LIMIT) {
                parts.push([token, kind === 'comment' ? 'comment' : undefined]);
                continue;
            }
            const [name] = /^<\/?[^\s>/]*/.exec(token);
            parts.push([name, 'name']);
            for (const piece of token.slice(name.length).match(/"[^"]*"|'[^']*'|[^\s"'=<>/]+|[\s=<>/"']/g) || []) {
                parts.push([piece, /^["'].+/s.test(piece) ? 'string' : /^[\s=]$/.test(piece) ? undefined : /^[/>]$/.test(piece) ? 'name' : 'number']);
            }
        }
        return source.length > COLOR_LIMIT ? [[parts.map(([part]) => part).join('')]] : parts;
    }

    function colored(parts) {
        const node = el('pre', { tabindex: '0' });
        for (const [text, color] of parts) {
            node.append(color ? el('span', { class: `code-${color}` }, text) : text);
        }
        return node;
    }

    function drawDetails() {
        detail.hidden = !details;
        if (!details) { return; }
        const { row } = details;
        const json = details.readable ? jsonParts(details.body) : undefined;
        const xml = details.readable && json === undefined ? xmlParts(details.body) : undefined;
        const omitted = el('div', { class: 'note' },
            `This body is ${size(row.size)}, over the "mqexplorer.messageSizeLimit" setting. `,
            button('Load Body', () => send('open', { key: row.key, withBody: true })));
        const body = text => details.omitted ? omitted : el('pre', { tabindex: '0' }, text);
        const table = entries => el('table', {}, el('tbody', {}, ...entries.map(([name, value]) => el('tr', {},
            el('th', { scope: 'row' }, name), el('td', {}, typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value))))));
        const dead = details.deadLetter;

        const tabs = {
            text: ['Text', () => body(details.readable || details.omitted ? details.body : 'This body is not text. See the Hex tab.')],
            json: json !== undefined && ['JSON', () => colored(json)],
            xml: xml !== undefined && ['XML', () => colored(xml)],
            hex: ['Hex', () => el('div', {}, body(details.hex), details.hexCut ? el('p', { class: 'muted' }, 'Only the first 64 KB are shown.') : undefined)],
            properties: ['Properties', () => table(Object.entries(details.properties).filter(([, value]) => value !== undefined && value !== null && value !== ''))],
            history: dead && ['Dead-letter history', () => el('div', {},
                table([['Reason', dead.reason], ['Description', dead.description], ['Deliveries', dead.deliveryCount],
                    ['Dead-lettered at', time(dead.deadLetteredAt)], ['Came from', dead.source && dead.source.name]].filter(([, value]) => value)),
                dead.history && dead.history.length ? el('table', {},
                    el('thead', {}, el('tr', {}, ...['Queue', 'Reason', 'Times', 'Last time'].map(t => el('th', { scope: 'col' }, t)))),
                    el('tbody', {}, ...dead.history.map(h => el('tr', {}, ...[h.queue, h.reason, String(h.count), time(h.time)].map(t => el('td', {}, t)))))) : undefined)]
        };
        const names = Object.keys(tabs).filter(name => tabs[name]);
        if (!tab || !names.includes(tab)) {
            tab = names.includes(state.format) ? state.format : json !== undefined ? 'json' : xml !== undefined ? 'xml' : details.readable || details.omitted ? 'text' : 'hex';
        }
        const choose = name => { tab = name; drawDetails(); document.getElementById(`tab-${name}`).focus(); };
        fill(detail,
            el('h2', {}, `Message ${row.id}`),
            el('div', { class: 'bar' },
                button('Copy ID', () => send('copy', { text: row.id })),
                row.correlationId ? button('Copy Correlation ID', () => send('copy', { text: row.correlationId })) : undefined,
                button('Save Body', () => send('save', { key: row.key })),
                button('Save Full Message', () => send('save', { key: row.key, full: true })),
                state.show.resend ? action('Edit and Resend', () => { editing = true; drawDetails(); }, !details.omitted) : undefined,
                state.show.delete ? action('Delete Message', () => send('delete', { keys: [row.key] }), true) : undefined),
            editing ? drawEditor() : undefined,
            el('div', { class: 'tabs', role: 'tablist' }, ...names.map(name => button(tabs[name][0], () => choose(name), {
                role: 'tab', id: `tab-${name}`, 'aria-selected': String(name === tab), 'aria-controls': 'tab-content', tabIndex: name === tab ? 0 : -1,
                onkeydown: event => {
                    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                    if (step) { choose(names[(names.indexOf(name) + step + names.length) % names.length]); }
                }
            }))),
            el('div', { id: 'tab-content', role: 'tabpanel', 'aria-labelledby': `tab-${tab}` }, tabs[tab][1]()));
    }

    function drawEditor() {
        const { row } = details;
        const body = details.isText ? el('textarea', { id: 'edit-body', spellcheck: false }) : undefined;
        const headers = el('textarea', { id: 'edit-headers', spellcheck: false });
        if (body) { body.value = details.body; }
        headers.value = JSON.stringify(details.headers, null, 2);
        return el('div', {},
            body ? el('label', { for: 'edit-body' }, 'Body') : el('p', { class: 'note' }, 'This body is not text, so it cannot be edited. It is sent as it is.'),
            body,
            el('label', { for: 'edit-headers' }, 'Headers, as JSON'), headers,
            el('p', { class: 'muted' }, 'Headers that are not text, numbers, true or false are not listed. They are kept.'),
            el('div', { class: 'bar' },
                button('Preview Resend', () => send('previewResend', {
                    keys: [row.key], edit: { body: body && body.value, headers: headers.value }
                }), { class: 'primary' }),
                button('Cancel Edit', () => { editing = false; drawDetails(); })));
    }

    function drawPreview(preview) {
        const note = el('input', { type: 'text', id: 'note', maxlength: '500' });
        const close = () => { popup.hidden = true; };
        const where = preview.targets.map(target => preview.all ? target.name : `${target.name} (${target.count})`);
        fill(popup,
            el('h2', {}, `Resend ${preview.total} message${preview.total === 1 ? '' : 's'}?`),
            el('ul', {},
                el('li', {}, `To: ${where.join(', ') || 'unknown'}`,
                    preview.sampled ? ` (from the ${preview.sampled} loaded messages; others go to their own source)` : ''),
                el('li', {}, 'Connection: ', preview.profile, preview.environment
                    ? el('span', { class: `badge ${preview.environment}` }, ` [${preview.environment.toUpperCase()}]`) : ''),
                el('li', {}, preview.removeOriginal
                    ? 'Each original is removed after its copy is confirmed.'
                    : 'The originals stay in the dead letters. Change this with "mqexplorer.deadLetters.removeOriginalAfterResend".'),
                preview.edited.length ? el('li', {}, `Changed by you: ${preview.edited.join(', ')}`) : undefined),
            ...preview.warnings.map(text => el('p', { class: 'note' }, text)),
            el('label', { for: 'note' }, 'Note for the audit log (optional)'), note,
            el('div', { class: 'bar' },
                button('Resend', () => {
                    close();
                    editing = false;
                    send('resend', { all: preview.all, total: preview.total, keys: preview.keys, note: note.value });
                }, { class: 'primary' }),
                button('Cancel', close)));
        popup.hidden = false;
        popup.focus();
    }

    function drawReport(message) {
        const result = message.report;
        const part = (title, items) => items.length ? el('details', { open: items.length <= 20 },
            el('summary', {}, `${title} (${items.length})`),
            el('ul', {}, ...items.slice(0, 200).map(item => el('li', {}, `${item.id || '(not read)'}: ${item.reason}`)),
                items.length > 200 ? el('li', {}, `and ${items.length - 200} more. Copy as JSON to see all.`) : undefined)) : undefined;
        fill(report,
            el('h2', {}, message.summary),
            result.connectionLost ? el('p', { class: 'note error' }, 'The connection was lost. Messages that were not finished are listed below.') : undefined,
            result.cancelled ? el('p', { class: 'note' }, 'Cancelled. Nothing was lost.') : undefined,
            part('Failed. The originals are kept', result.failed),
            part('Sent, but the original is still there', result.notRemoved),
            part('Skipped', result.skipped),
            el('div', { class: 'bar' }, button('Copy as JSON', () => send('copyReport')), button('Close', () => { report.hidden = true; })));
        report.hidden = false;
        report.focus();
    }

    const handlers = {
        state(message) { state = message; drawHeader(); drawToolbar(); drawDetails(); },
        loading() { loading = true; status.textContent = 'Loading messages...'; if (state) { drawToolbar(); } },
        busy(message) { busy = message.busy; if (state) { drawToolbar(); drawDetails(); } },
        page(message) {
            loading = false;
            page = message;
            rows = message.rows;
            const keys = new Set(rows.map(row => row.key));
            [...selected].filter(key => !keys.has(key)).forEach(key => selected.delete(key));
            if (details && !keys.has(details.row.key)) { details = undefined; editing = false; }
            status.textContent = rows.length ? '' : 'No messages.';
            drawHeader();
            drawToolbar();
            drawList();
            drawDetails();
        },
        error(message) {
            loading = false;
            status.textContent = '';
            fill(notices, el('p', { class: 'note error', role: 'alert' }, message.message));
            drawToolbar();
        },
        details(message) {
            tab = details && details.row.key === message.row.key ? tab : undefined;
            details = message;
            drawList();
            drawDetails();
            detail.scrollIntoView({ block: 'nearest' });
            const current = [...list.querySelectorAll('tbody tr')].find(tr => tr.dataset.key === message.row.key);
            if (current) { current.focus(); }
        },
        preview: drawPreview,
        report: drawReport
    };
    window.addEventListener('message', event => handlers[event.data.type] && handlers[event.data.type](event.data));
    send('ready');
}());
