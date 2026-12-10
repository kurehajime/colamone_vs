const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync('public/rtc.js', 'utf8');
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; };
const event = () => ({ handlers: [], add(fn) { this.handlers.push(fn); }, fire(value) { this.handlers.forEach(fn => fn(value)); } });
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(options = {}) {
    const ui = new Map(), sessions = [], calls = [];
    function $(key) {
        if (typeof key === 'function') { key(); return; }
        if (!ui.has(key)) ui.set(key, { value: '', classes: new Set(), text(v) { if (v === undefined) return this.value; this.value = v; return this; }, val(v) { if (v === undefined) return this.value; this.value = v; return this; }, addClass(v) { this.classes.add(v); return this; }, removeClass(v) { this.classes.delete(v); return this; } });
        return ui.get(key);
    }
    const sdk = {
        SkyWayContext: { async Create() {
            const s = { onData: event() }; sessions.push(s);
            s.context = { dispose() { calls.push('context'); if (options.contextThrows) throw Error('dispose failed'); } };
            return s.context;
        } },
        SkyWayRoom: { async FindOrCreate(context, config) {
            assert.equal(config.name, 'colamone-vs-room');
            const s = sessions.find(s => s.context === context);
            s.member = { id: `local-${sessions.length}`, async publish() {}, async leave() { calls.push('leave'); if (options.leaveFails) throw Error('leave failed'); }, async subscribe() { if (options.subscribeGate) await options.subscribeGate.promise; return { stream: { onData: s.onData } }; } };
            s.room = { publications: [], onStreamPublished: event(), onMemberLeft: event(), onClosed: event(), async join() { if (options.joinGate) await options.joinGate.promise; return s.member; }, async dispose() { calls.push('room'); if (options.roomFails) throw Error('room dispose failed'); }, close() { assert.fail('must not close shared room'); } };
            return s.room;
        } },
        SkyWayStreamFactory: { async createDataStream() { return { write() {} }; } },
    };
    const context = vm.createContext({ $, window: { SkyWayRoomSDK: sdk }, console: { log() {} }, fetch: async () => ({ ok: true, json: async () => ({ token: 'test' }) }), setInterval: () => 1, clearInterval() {}, setTimeout, shuffleBoard() {}, get_lang: () => 'en', turn_player: null, thinking: true, hover_piece: 12 });
    vm.runInContext(source, context);
    return { run: code => vm.runInContext(code, context), sessions, calls, ui };
}
for (const options of [{}, { leaveFails: true }, { roomFails: true }, { contextThrows: true }]) {
    test(`disconnect resets immediately and releases in order ${JSON.stringify(options)}`, async () => {
        const h = setup(options); await h.run('init_peer()');
        h.run('status = STATUS_PLAYING; connect_pid = "opponent"; disconnect()');
        assert.equal(h.run('status'), 'STATUS_NONE');
        assert.equal(h.run('peer.disconnected && !room && !localMember && !skywayContext && !localDataStream && !activeSession'), true);
        assert.equal(h.run('thinking'), false);
        assert.equal(h.run('hover_piece'), null);
        assert.equal(h.ui.get('#status').value, 'disconnect');
        assert.equal(h.ui.get('#initpeer').classes.has('btnactive'), false);
        await tick(); assert.deepEqual(h.calls, ['leave', 'room', 'context']);
        h.run('disconnect()'); await tick(); assert.equal(h.calls.length, 3);
        await h.run('init_peer()'); assert.equal(h.run('peer.disconnected'), false);
        h.sessions[0].room.onClosed.fire();
        h.sessions[0].room.onMemberLeft.fire({ member: { id: 'opponent' } });
        assert.equal(h.run('peer.disconnected'), false);
    });
}
test('only the actual opponent leaving ends the game and allows reconnect', async () => {
    const h = setup(); await h.run('init_peer()');
    h.run('status = STATUS_PLAYING; connect_pid = "opponent"');
    h.sessions[0].room.onMemberLeft.fire({ member: { id: 'spectator' } });
    assert.equal(h.run('status'), 'STATUS_PLAYING');
    h.sessions[0].room.onMemberLeft.fire({ member: { id: 'opponent' } });
    assert.equal(h.run('status'), 'STATUS_NONE');
    assert.match(h.ui.get('#logmessage').value, /opponent left/);
    await h.run('init_peer()'); assert.equal(h.run('status'), 'STATUS_OFFER');
});
test('disconnect during join cannot overwrite a new connection', async () => {
    const joinGate = deferred(), h = setup({ joinGate });
    const old = h.run('init_peer()'); await tick();
    h.run('disconnect()');
    const current = h.run('init_peer()'); await tick();
    joinGate.resolve(); await Promise.all([old, current]); await tick();
    assert.equal(h.run('peer.id'), 'local-2');
    assert.equal(h.run('status'), 'STATUS_OFFER');
    assert.deepEqual(h.calls, ['leave', 'room', 'context']);
});
test('late data and subscriptions from the previous session are ignored', async () => {
    const subscribeGate = deferred(), h = setup({ subscribeGate });
    await h.run('init_peer()'); const old = h.sessions[0];
    old.room.onStreamPublished.fire({ publication: { id: 'p', publisher: { id: 'opponent' }, contentType: 'data' } });
    h.run('disconnect()'); await h.run('init_peer()');
    subscribeGate.resolve(); await tick(); assert.equal(old.onData.handlers.length, 0);
    old.room.onStreamPublished.fire({ publication: { id: 'p2', publisher: { id: 'opponent' }, contentType: 'data' } });
    assert.equal(old.onData.handlers.length, 0);
    const now = h.sessions[1];
    now.room.onStreamPublished.fire({ publication: { id: 'p3', publisher: { id: 'opponent' }, contentType: 'data' } });
    await tick(); assert.equal(now.onData.handlers.length, 1);
    h.run('disconnect()'); await h.run('init_peer()');
    now.onData.fire({ message: 'COLAMONE_OFFER', pid: 'old-opponent' });
    assert.equal(h.run('status'), 'STATUS_OFFER');
});
test('duplicate Connect clicks do not create multiple sessions', async () => {
    const joinGate = deferred(), h = setup({ joinGate });
    const pending = h.run('init_peer()'); await tick(); await h.run('init_peer()');
    assert.equal(h.sessions.length, 1); joinGate.resolve(); await pending;
});
for (const exit of ['rejection', 'timeout', 'candidate departure']) {
    test(`${exit} resumes matching on the same connection despite former candidate departure`, async () => {
        const h = setup(); await h.run('init_peer()');
        const session = h.run('activeSession');
        const timer = h.run('ObjOfferInterval');
        h.run('recv({ message: COLAMONE_OFFER, pid: "candidate", map: {} }, "candidate")');
        assert.equal(h.run('status'), 'STATUS_RETURN');
        assert.equal(h.run('connect_pid'), 'candidate');
        if (exit === 'rejection') {
            h.run('recv({ message: COLAMONE_NO, pid: "candidate" }, "candidate")');
        } else if (exit === 'timeout') {
            h.run('for (let i = 0; i <= inc_timeout_MAX; i++) offerloop()');
        } else {
            session.room.onMemberLeft.fire({ member: { id: 'unrelated' } });
            assert.equal(h.run('status'), 'STATUS_RETURN');
            assert.equal(h.run('connect_pid'), 'candidate');
            session.room.onMemberLeft.fire({ member: { id: 'candidate' } });
        }
        assert.equal(h.run('status'), 'STATUS_OFFER');
        assert.equal(h.run('connect_pid'), '');
        session.room.onMemberLeft.fire({ member: { id: 'candidate' } });
        assert.equal(h.run('status'), 'STATUS_OFFER');
        assert.equal(h.run('activeSession'), session);
        assert.equal(h.run('ObjOfferInterval'), timer);
        assert.equal(h.run('!peer.disconnected && localMember === activeSession.member'), true);
        assert.equal(h.ui.get('#initpeer').classes.has('btnactive'), true);
        assert.deepEqual(h.calls, []);
        assert.doesNotMatch(h.ui.get('#logmessage').value, /opponent left|Disconnected/);
        h.run('inc_offer = 4; offerloop()');
        assert.equal(h.ui.get('#status').value, 'sending...');
        h.run('recv({ message: COLAMONE_OFFER, pid: "next-candidate", map: {} }, "next-candidate")');
        assert.equal(h.run('status'), 'STATUS_RETURN');
        assert.equal(h.run('connect_pid'), 'next-candidate');
    });
}
test('stale candidate ID alone cannot end an offering connection', async () => {
    const h = setup(); await h.run('init_peer()');
    h.run('connect_pid = "former-candidate"');
    h.sessions[0].room.onMemberLeft.fire({ member: { id: 'former-candidate' } });
    assert.equal(h.run('status'), 'STATUS_OFFER');
    assert.equal(h.run('peer.disconnected'), false);
    assert.deepEqual(h.calls, []);
});
