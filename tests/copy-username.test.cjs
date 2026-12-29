// Run with node --test tests/copy-username.test.cjs. All process events are inert.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const qml = fs.readFileSync(path.join(__dirname, '../GopassDmsLauncher.qml'), 'utf8');
const functions = qml.match(/^    function \w+\([^\n]*\) \{\n[\s\S]*?^    }$/gm).join('\n');
const component = name => qml.match(new RegExp(`^    property Component ${name}: Component \\{[\\s\\S]*?^    }$`, 'm'))[0];
const usernameQml = component('usernameProcessComponent');

function block(source, indent, opening) {
    const lines = source.split('\n');
    const start = lines.findIndex(line => line.startsWith(indent + opening));
    assert.notEqual(start, -1, opening);
    const end = lines.indexOf(indent + '}', start + 1);
    assert.notEqual(end, -1, opening);
    return lines.slice(start + 1, end).join('\n');
}

const pinentryChanged = new Function('root', `with (root) { ${block(qml, '    ', 'on_PinentryDmsAvailableChanged: {')} }`);
const finishUsername = new Function('proc', 'root', 'usernameProcess', 'exitCode', 'exitStatus', 'diagnostic',
    `with (proc) { ${block(usernameQml, '            ', 'function finish(')} }`);
const requestUsernameStop = new Function('usernameProcess',
    `with (usernameProcess) { ${block(usernameQml, '            ', 'function requestUsernameStop(')} }`);
const usernameStopped = new Function('proc', `with (proc) { ${block(usernameQml, '            ', 'onRunningChanged: {')} }`);
const pollUsernameStop = new Function('usernameProcess', 'root', 'watch',
    `with (watch) { ${block(usernameQml, '                ', 'onTriggered: {')} }`);
const submitAddPath = new Function('pathDlg', 'pathField',
    block(component('pathDialogComponent'), '                    ', 'onAccepted: {'));
const usernameExited = new Function('proc', 'exitCode', 'exitStatus', 'usernameStderr',
    `with (proc) { ${usernameQml.match(/onExited: \([^\n]*\) => ([^\n]*)/)[1]} }`);
const legacyExited = Object.fromEntries(['copy', 'loadEdit', 'saveEdit'].map(type => [type,
    new Function('proc', 'root', 'exitCode', `with (proc) { ${block(component(`${type}ProcessComponent`), '            ', 'onExited:')} }`),
]));

const absent = 'key not found in entry';
const empty = 'empty secret. see https://go.gopass.pw/faq#empty-secret';
const neither = 'No username found: neither user nor username is present';
const failure = 'Username copy failed: could not read or decrypt the entry, or copy was cancelled';
const startFailure = 'Username copy failed: could not start gopass';
const busy = 'Another gopass unlock is in progress';
const cancelled = 'Username copy cancelled';
const retry = 'Could not read or decrypt the entry. Enter a passphrase to retry.';
const legacyPhrase = 'fictitious legacy credential';
const usernamePhrase = 'fictitious username credential';
const marker = 'unchanged synthetic clipboard';
const detection = '<PS>{"pinentryDms":{"enabled":true}}<GC>pinentry-program /dummy/bin/pinentry-dms';
const missing = { code: 11, stderr: absent };
const emptyNotice = field => `Username not copied: the ${field} field is empty`;

function signal() {
    const handlers = [];
    const emit = (...args) => handlers.forEach(fn => fn(...args));
    emit.connect = fn => handlers.push(fn);
    return emit;
}

function harness(pinentry = false) {
    const started = [];
    const notices = [];
    let clipboard = marker;
    function dialog() {
        return {
            visible: false, saving: false, visibleChanged: signal(), submitted: signal(), cancelled: signal(), saved: signal(),
            show() { this.visible = true; this.saving = false; this.visibleChanged(); },
            hide() { this.visible = false; this.visibleChanged(); },
            destroy() { this.destroyed = true; },
            setError(message) { this.errorText = message; },
        };
    }
    function process(type) {
        return { createObject(owner, props) {
            let running = false;
            const proc = {
                ...props, type, resultHandled: false, destroyed: 0, exited: signal(), runningChanged: signal(),
                signalsSent: [], processId: undefined, cancelledChildPid: undefined,
                stopWatch: {
                    running: false, polls: 0,
                    start() { this.running = true; },
                    stop() { this.running = false; },
                },
                signal(number) { this.signalsSent.push(number); },
                requestUsernameStop() { requestUsernameStop(this); },
                pollStop() { if (this.stopWatch.running) pollUsernameStop(this, root, this.stopWatch); },
                // QML clones JS objects used as initial properties. If a Process
                // receives a request property, it is not the authoritative object.
                ...(props.request ? { request: { ...props.request } } : {}),
                get running() { return running; },
                set running(value) {
                    if (!value) {
                        this.stopRequested = true;
                        return; // Real termination may arrive later than a stop request.
                    }
                    running = true;
                    if (type !== 'username') {
                        this.environment = root._pinentryDmsAvailable ? {} : { GOPASS_AGE_PASSWORD: root._passphrase };
                        if (type === 'loadEdit') this.command = [root.gopassBinary, 'show', '-f', this.secretPath];
                    }
                    started.push(this);
                    this.runningChanged();
                },
                finish(code, status, diagnostic) { finishUsername(this, root, this, code, status, diagnostic); },
                destroy() { this.destroyed++; },
                respond({ code = 0, status = 0, stderr = '', value, startFailed = false } = {}) {
                    if (value !== undefined) clipboard = value;
                    running = false;
                    this.stderrText = stderr;
                    this.lines = ['fictitious content'];
                    if (!startFailed) {
                        if (type === 'username') usernameExited(this, code, status, { text: stderr });
                        else legacyExited[type](this, root, code);
                        this.exited(code, status);
                    }
                    if (type === 'username') usernameStopped(this);
                    this.runningChanged();
                },
                stopWithoutSignal() { running = false; },
            };
            return proc;
        } };
    }
    const root = vm.createContext({
        _usernamePassphrase: '', _passphrase: '', _usernameRequest: null, _stoppingUsernameProcess: null,
        _legacyUnlocks: 0, _passphraseDialog: null, _viewDialog: null, _editDialog: null, _pathDialog: null,
        _pendingSecret: '', _pendingKind: '', _pendingField: '', _isNewSecret: false, gopassBinary: 'inert-gopass',
        ToastService: { showInfo(message) { notices.push(message); } },
        passphraseDialogComponent: { createObject: dialog }, viewDialogComponent: { createObject: dialog },
        editDialogComponent: { createObject: dialog }, pathDialogComponent: { createObject: dialog },
        usernameProcessComponent: process('username'), copyProcessComponent: process('copy'),
        loadEditProcessComponent: process('loadEdit'), saveEditProcessComponent: process('saveEdit'),
    });
    root.root = root;
    vm.runInContext(functions, root);
    root.refreshSecrets = () => {};
    Object.defineProperty(root, '_pinentryDmsAvailable', {
        get: () => pinentry,
        set(value) { if (pinentry !== value) { pinentry = value; pinentryChanged(root); } },
    });
    return {
        root, started, notices,
        get clipboard() { return clipboard; },
        get last() { return started.at(-1); },
        get prompt() { return root._usernameRequest?.prompt; },
        get fields() { return started.filter(p => p.type === 'username').map(p => p.command.at(-1)); },
        select(label = 'Copy username', secret = '-synthetic/entry') {
            root.getContextMenuActions({ action: `copy:${secret}` }).find(item => item.text === label).action();
        },
    };
}

// Model the reviewed native AKV delimiter, not a second production parser.
function reply(body, field, prefix, warning = '') {
    const line = body.split('\n').slice(1).find(line => line.startsWith(`${field}: `));
    if (!line) return { code: 11, stderr: `\r\n${prefix}${absent}\r\n` };
    const value = line.slice(field.length + 2);
    return value !== '' ? { value } : { code: 11, stderr: `${warning}${prefix}${empty}` };
}

test('username consumes native stderr only; launcher Enter keeps its password command', () => {
    assert.doesNotMatch(usernameQml, /\bstdout\s*:/);
    const h = harness(true);
    h.root.executeItem({ action: 'copy:synthetic/entry' });
    assert.deepEqual(Array.from(h.last.command), ['inert-gopass', 'show', '-c', 'synthetic/entry']);
});

for (const pinentry of [false, true]) {
    for (const prefix of ['', 'Error: ']) {
        for (const [body, fields, value, notice] of [
            ['user: preferred', ['user'], 'preferred'],
            ['username: fallback', ['user', 'username'], 'fallback'],
            ['username: fallback\nuser: preferred', ['user'], 'preferred'],
            ['User: wrong\nuser-id: wrong\nmyuser: wrong', ['user', 'username'], marker, neither],
            ['user: \nusername: fallback', ['user'], marker, emptyNotice('user')],
            ['user:\nusername: fallback', ['user', 'username'], 'fallback'],
            ['username: ', ['user', 'username'], marker, emptyNotice('username')],
        ]) {
            test(`${pinentry ? 'pinentry' : 'built-in'}, ${prefix || 'unprefixed'}: ${JSON.stringify(body)}`, () => {
                const h = harness(pinentry);
                h.select();
                if (!pinentry) h.prompt.submitted(usernamePhrase);
                h.root.gopassBinary = 'different-binary';
                const warning = prefix ? '⚠ show.safecontent=true. Use -f to display password, if any\n\n'
                    : '⚠ show.safecontent=true. Use -u to display password, if any\n';
                for (const field of fields) {
                    const proc = h.last;
                    assert.deepEqual(Array.from(proc.command), ['inert-gopass', 'show', '-c', '--', '-synthetic/entry', field]);
                    assert.equal(proc.environment.GOPASS_AGE_PASSWORD, pinentry ? undefined : usernamePhrase);
                    assert.equal(proc.environment.NO_COLOR, 'true');
                    assert.equal(proc.environment.GOPASS_NO_NOTIFY, 'true');
                    proc.respond(reply(`fictitious first line\n${body}`, field, prefix, warning));
                    assert.equal(proc.destroyed, 1);
                }
                assert.deepEqual(h.fields, fields);
                assert.equal(h.clipboard, value);
                assert.deepEqual(h.notices, notice ? [notice] : []);
                assert.equal(h.root._usernameRequest, null);
                assert.equal(h.root._usernamePassphrase, !pinentry && (notice || fields.length === 2) ? usernamePhrase : '');
                assert.equal(h.root._passphrase, '');
            });
        }
    }
    for (const [name, result, afterMissing, notice = failure] of [
        ['read failure with lookalike', { code: 11, stderr: `fictitious partial plaintext\n${absent}` }],
        ['unexpected whitespace', { code: 11, stderr: `${absent} ` }],
        ['wrong exit code', { code: 10, stderr: absent }],
        ['crash', { ...missing, status: 1 }],
        ['native cancellation', { code: 11, stderr: 'pinentry cancelled' }],
        ['first failed start', { startFailed: true }, false, startFailure],
        ['fallback read error', { code: 11, stderr: 'failed to retrieve entry' }, true],
        ['fallback crash with exit zero', { status: 1 }, true],
        ['fallback failed start', { startFailed: true }, true, startFailure],
        ['zero with clipboard warning', { stderr: 'No clipboard available' }, true, 'Username copy could not be confirmed'],
    ]) {
        test(`${pinentry ? 'pinentry' : 'built-in'}: ${name} cannot promote, report absence or start another child`, () => {
            const h = harness(pinentry);
            h.select();
            if (!pinentry) h.prompt.submitted(usernamePhrase);
            if (afterMissing) h.last.respond(missing);
            h.last.respond(result);
            assert.deepEqual(h.fields, afterMissing ? ['user', 'username'] : ['user']);
            assert.equal(h.clipboard, marker);
            assert.deepEqual(h.notices, [notice]);
            assert.equal(h.root._usernamePassphrase, '');
            assert.equal(h.root._usernameRequest, null);
        });
    }
}

for (const phase of ['waiting', 'user', 'username']) {
    test(`late pinentry detection while ${phase} drops the candidate and stale prompt`, () => {
        const h = harness();
        h.root._passphrase = legacyPhrase;
        h.select();
        const prompt = h.prompt;
        if (phase !== 'waiting') prompt.submitted(usernamePhrase);
        if (phase === 'username') h.last.respond(missing);
        h.root._finishDetection(detection);
        if (phase !== 'username') h.last.respond(missing);
        const fallback = h.last;
        if (phase !== 'username') assert.equal(fallback.environment.GOPASS_AGE_PASSWORD, undefined);
        prompt.submitted(usernamePhrase); // no duplicate launch
        if (!prompt.visible) prompt.cancelled(); // no stale cancellation of native fallback
        assert.equal(h.root._usernameRequest.process, fallback);
        fallback.respond({});
        assert.equal(h.root._usernamePassphrase, '');
        assert.equal(h.root._passphrase, legacyPhrase);
        assert.deepEqual(h.fields, ['user', 'username']);
    });
}

test('pinentry purges the isolated cache and retires a waiting manual retry without launching', () => {
    const h = harness();
    h.select('Copy password');
    h.root._passphraseDialog.submitted(legacyPhrase);
    h.last.respond({});
    h.select('Copy TOTP');
    assert.equal(h.last.environment.GOPASS_AGE_PASSWORD, legacyPhrase);
    h.last.respond({});
    h.select();
    assert.equal(h.prompt.visible, true); // no borrowed legacy candidate
    h.prompt.submitted(usernamePhrase);
    h.last.respond(missing);
    h.last.respond({});
    assert.equal(h.root._usernamePassphrase, usernamePhrase);
    h.select();
    assert.equal(h.last.environment.GOPASS_AGE_PASSWORD, usernamePhrase);
    h.last.respond({ code: 11, stderr: 'ambiguous error' });
    const stale = h.prompt;
    const request = h.root._usernameRequest;
    const launches = h.started.length;
    assert.equal(h.root._usernamePassphrase, usernamePhrase);
    h.root._finishDetection(detection);
    assert.equal(h.root._usernamePassphrase, '');
    assert.equal(h.root._passphrase, legacyPhrase);
    assert.equal(h.root._usernameRequest, null);
    assert.equal(request.candidate, '');
    assert.equal(stale.visible, false);
    assert.equal(stale.destroyed, true);
    stale.submitted(usernamePhrase);
    stale.cancelled();
    assert.equal(h.started.length, launches);

    h.select();
    const next = h.last;
    stale.submitted(usernamePhrase);
    stale.cancelled();
    assert.equal(h.started.length, launches + 1);
    assert.equal(h.root._usernameRequest.process, next);
    assert.equal(next.command.at(-1), 'user');
    assert.equal(next.environment.GOPASS_AGE_PASSWORD, undefined);
    next.respond({});
});

test('cached read failure offers only a manual retry, with fresh lookup proof required for replacement', () => {
    const h = harness();
    const fresh = 'fictitious replacement credential';
    const readError = { code: 11, stderr: 'fictitious private read detail' };
    h.root._passphrase = legacyPhrase;
    h.select();
    h.prompt.submitted(usernamePhrase);
    h.last.respond({ code: 11, stderr: empty });
    assert.equal(h.root._usernamePassphrase, usernamePhrase);

    function openRetry() {
        h.select();
        assert.equal(h.last.environment.GOPASS_AGE_PASSWORD, usernamePhrase);
        h.last.respond(missing); // Establish proof only for the old attempt.
        const launches = h.started.length;
        h.last.respond(readError);
        assert.equal(h.started.length, launches); // No automatic read or fallback.
        assert.equal(h.prompt.errorText, retry);
        assert.equal(h.root._usernamePassphrase, usernamePhrase);
        h.prompt.submitted(fresh);
        assert.equal(h.last.command.at(-1), 'user');
        assert.equal(h.last.environment.GOPASS_AGE_PASSWORD, fresh);
    }

    openRetry();
    h.last.respond({}); // Quiet first-choice success cannot inherit earlier proof.
    assert.equal(h.root._usernamePassphrase, usernamePhrase);
    openRetry();
    h.prompt.cancelled();
    h.last.respond({ code: 11, stderr: empty }); // Late proof cannot promote a cancelled input.
    assert.equal(h.root._usernamePassphrase, usernamePhrase);
    openRetry();
    h.last.respond(readError);
    assert.equal(h.root._usernamePassphrase, usernamePhrase);
    assert.equal(h.root._usernameRequest, null); // No repeated prompt after fresh input fails.
    openRetry();
    h.last.respond({ code: 11, stderr: empty });
    assert.equal(h.root._usernamePassphrase, fresh);
    assert.equal(h.root._passphrase, legacyPhrase);
    assert.ok(h.notices.every(message => !message.includes(readError.stderr)));
});

for (const startFailed of [false, true]) {
    test(`a legacy ${startFailed ? 'failed start' : 'cancelled submission'} cannot supply username credentials`, () => {
        const h = harness();
        h.select('Copy password');
        const dialog = h.root._passphraseDialog;
        dialog.submitted(legacyPhrase);
        dialog.cancelled();
        dialog.hide();
        h.last.respond({ startFailed, code: 10 });
        assert.equal(h.root._passphrase, legacyPhrase); // Preserve historical policy only in its own domain.
        h.select();
        assert.equal(h.prompt.visible, true);
        h.prompt.submitted(usernamePhrase);
        assert.equal(h.last.environment.GOPASS_AGE_PASSWORD, usernamePhrase);
    });
}

test('pinentry processes refuse incompatible overlap without opening a plugin prompt', () => {
    const h = harness(true);
    h.select('View secret');
    const view = h.last;
    h.select();
    assert.deepEqual(h.notices, [busy]);
    assert.equal(h.last, view);
    view.respond({ startFailed: true });
    h.select();
    const username = h.last;
    h.select('Copy username', 'different/path');
    h.select('Copy password');
    assert.equal(h.last, username);
    assert.deepEqual(h.notices, [busy, busy, busy]);
    assert.equal(h.root._passphraseDialog, null);
    assert.equal(h.prompt, null);
    username.respond({ status: 1 });
    h.select('Copy password');
    assert.notEqual(h.last, username);
});

test('legacy prompt and multiple actual processes refuse username, but not legacy actions', () => {
    const h = harness();
    h.select('Copy password');
    h.select();
    assert.deepEqual(h.notices, [busy]);
    h.root._passphraseDialog.submitted(legacyPhrase);
    const password = h.last;
    h.select('Copy TOTP');
    const totp = h.last;
    assert.notEqual(totp, password);
    password.respond({});
    h.select();
    assert.equal(h.notices.at(-1), busy);
    totp.respond({ startFailed: true });
    h.select(); // Only stale _pendingKind and the hidden shared prompt remain.
    assert.equal(h.prompt.visible, true);
    assert.equal(h.root._passphrase, legacyPhrase);
    assert.deepEqual(h.fields, []);
});

test('username refuses conflicting launches, not idle dialogs or legacy work after cancellation', () => {
    const h = harness();
    h.select('Add new secret');
    h.select(); // An idle path picker is not a legacy unlock.
    h.root._pathDialog.submitted('synthetic/new');
    assert.equal(h.notices.at(-1), busy);
    assert.equal(h.root._pendingKind, '');
    for (const action of ['Copy password', 'Copy TOTP', 'Edit secret', 'View secret']) h.select(action);
    assert.equal(h.notices.length, 5);
    assert.ok(h.notices.every(message => message === busy));
    const prompt = h.prompt;
    prompt.submitted(usernamePhrase);
    const stopped = h.last;
    // FloatingWindow.closed hides the prompt; no distinct legacy signal needed.
    prompt.hide();
    assert.equal(stopped.stopRequested, true);
    assert.equal(h.notices.at(-1), cancelled);
    h.select();
    h.select('Copy password');
    assert.equal(h.notices.at(-1), busy);
    assert.equal(h.started.length, 1);
    stopped.respond(missing);
    assert.equal(stopped.destroyed, 1);
    assert.deepEqual(h.fields, ['user']);
    h.select('Copy password');
    assert.equal(h.root._passphraseDialog.visible, true);
    assert.equal(h.root._passphrase, ''); // no transfer from username
});

test('already-stopped username child does not leave a lock or affect a new same-path action', () => {
    const h = harness();
    h.select();
    const stale = h.prompt;
    stale.submitted(usernamePhrase);
    const old = h.last;
    old.stopWithoutSignal();
    stale.cancelled();
    h.select();
    h.prompt.submitted(usernamePhrase);
    const live = h.last;
    old.respond(missing);
    stale.cancelled();
    assert.equal(h.root._usernameRequest.process, live);
    assert.equal(old.destroyed, 1);
    live.respond({ value: 'synthetic user' });
    assert.equal(h.root._usernamePassphrase, ''); // lookups with quiet zero alone cannot promote
    h.select();
    assert.equal(h.prompt.visible, true);
});

for (const viaWatch of [false, true]) {
    test(`a child stopping silently after cancel is reaped ${viaWatch ? 'by the watch' : 'on the next action'}`, () => {
        const h = harness();
        h.select();
        h.prompt.submitted(usernamePhrase);
        const old = h.last;
        h.prompt.cancelled();
        assert.equal(old.stopRequested, true);
        assert.equal(old.environment.GOPASS_AGE_PASSWORD, undefined);
        old.stopWithoutSignal();
        if (viaWatch) {
            old.pollStop();
            assert.equal(old.destroyed, 1);
        }
        h.select();
        h.prompt.submitted(usernamePhrase);
        const active = h.last;
        old.respond(missing);
        assert.equal(old.destroyed, 1);
        assert.equal(old.stopWatch.running, false);
        assert.equal(h.root._usernameRequest.process, active);
        assert.deepEqual(h.notices, [cancelled]);
    });
}

for (const [label, before, after, options = {}] of [
    ['owned stable child', 4321, 4321, { expected: [9] }],
    ['no signal API', 4321, 4321, { noSignal: true }],
    ['stale timer without ownership', 4321, 4321, { detached: true }],
    ['unavailable PID', undefined, undefined],
    ['PID acquired after cancellation', undefined, 4321],
    ['changed PID', 4321, 4322],
    ['zero PID', 0, 0],
    ['init PID', 1, 1],
    ['negative PID', -4321, -4321],
    ['fractional PID', 4321.5, 4321.5],
    ['string PID', '4321', '4321'],
    ['NaN PID', NaN, NaN],
    ['out-of-range PID', 0x80000000, 0x80000000],
]) {
    test(`${label}: only a valid owned child can be escalated; a live writer stays busy`, () => {
        const h = harness();
        h.select();
        h.prompt.submitted(usernamePhrase);
        const old = h.last;
        old.processId = before;
        if (options.noSignal) delete old.signal;
        h.prompt.cancelled();
        old.processId = after;
        if (options.detached) h.root._stoppingUsernameProcess = null;
        for (let i = 0; i < 9; i++) old.pollStop();
        assert.deepEqual(old.signalsSent, []);
        for (let i = 0; i < 11; i++) old.pollStop();
        assert.deepEqual(old.signalsSent, options.expected || []);
        if (options.detached) h.root._stoppingUsernameProcess = old;
        h.select('Copy password');
        assert.equal(h.notices.at(-1), busy);
        assert.equal(h.root._passphraseDialog, null);
        old.stopWithoutSignal();
        old.pollStop();
        assert.equal(old.stopWatch.running, false);
        assert.equal(h.root._stoppingUsernameProcess, null);
        h.select('Copy password');
        assert.equal(h.root._passphraseDialog.visible, true);
    });
}

test('Add path text is retained on busy refusal and cleared only after acceptance', () => {
    const h = harness();
    h.select('Add new secret');
    const dialog = h.root._pathDialog;
    const field = { text: '  synthetic/new  ', clear() { this.text = ''; } };
    h.select();
    submitAddPath(dialog, field);
    assert.equal(dialog.visible, true);
    assert.equal(field.text, '  synthetic/new  ');
    assert.deepEqual(h.notices, [busy]);
    h.prompt.cancelled();
    submitAddPath(dialog, field);
    assert.equal(h.root._pendingSecret, 'synthetic/new');
    assert.equal(h.root._passphraseDialog.visible, true);
    assert.equal(dialog.visible, false);
    assert.equal(field.text, '');
});

test('an idle cached Add editor may open; an actual save excludes username in both directions', () => {
    const h = harness();
    h.root._passphrase = legacyPhrase;
    h.select();
    h.select('Add new secret');
    h.root._pathDialog.submitted('synthetic/new');
    const editor = h.root._editDialog;
    assert.equal(editor.visible, true);
    editor.saved('fictional content');
    assert.equal(editor.saving, false);
    assert.deepEqual(h.notices, [busy]);
    h.prompt.cancelled();
    editor.saved('fictional content');
    assert.equal(h.last.type, 'saveEdit');
    assert.equal(h.last.environment.GOPASS_AGE_PASSWORD, legacyPhrase);
    h.select();
    assert.equal(h.notices.at(-1), busy);
    h.last.respond({ startFailed: true });
    h.select();
    assert.equal(h.prompt.visible, true); // baseline editor state does not act as a lock
});
