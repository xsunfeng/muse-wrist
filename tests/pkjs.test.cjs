const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const shimPath = process.env.MUSE_XHR_SHIM;
if (!shimPath) throw new Error('Set MUSE_XHR_SHIM to the official XmlHttpRequestJs.kt; see README.md.');
const shim = fs.readFileSync(shimPath, 'utf8').split('"""')[1].replaceAll("${'$'}", '$');
const source = fs.readFileSync(path.join(__dirname, '../src/pkjs/index.js'), 'utf8');
const origin = JSON.parse(/^var RELAY_ORIGIN = (.*);$/m.exec(source)[1]);
const configKey = 'muse-wrist-relay';
const key = 'a'.repeat(64);
const portTokenDefault = 'ibp_fixture';
const settings = { origin, key, portToken: portTokenDefault };
const auth = { Authorization: 'Bearer ' + portTokenDefault, 'X-Muse-Wrist-Key': key };
const state = (extra = {}) => ({ ticket: 'test-epoch.100', stage: 'pending', accepted: false, result: null, ...extra });
const queued = (extra = {}) => state({ accepted: true, ...extra });
const answer = { status: 200, answer: 'fixture reply' };

function fixture({ failMethod, portToken = portTokenDefault, storage, startTime = 0 } = {}) {
  storage ||= new Map([[configKey, JSON.stringify({ ...settings, portToken })]]);
  const requests = [], messages = [], aborted = [], timers = new Map();
  const listeners = {};
  let nextId = 0, nextTimer = 0, now = startTime;
  const ctx = vm.createContext({
    Date: { now: () => now },
    setTimeout(fn, ms) { timers.set(++nextTimer, { fn, at: now + ms }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    Pebble: {
      addEventListener(name, cb) { listeners[name] = cb; },
      sendAppMessage(data, ack, nack) { messages.push({ data: { ...data }, ack, nack }); }
    },
    // Fake native bridge: the official JS shim has no access to a network API.
    _XMLHTTPRequestManager: {
      getXHRInstanceID() { return ++nextId; },
      open(id, method, url, async) { requests[id - 1] = { method, url, async, headers: {}, sends: [] }; },
      setRequestHeader(id, name, value) { requests[id - 1].headers[name] = value; },
      send(id, _, data) {
        const req = requests[id - 1];
        req.sends.push(data);
        if (req.method === failMethod) throw Error('synthetic native bridge error');
      },
      abort(id) {
        aborted.push(id);
        xhr(id)._dispatchEvent('abort', { type: 'abort' });
      }
    }
  });
  vm.runInContext(shim + '\n' + source, ctx);
  const xhr = id => ctx.XMLHttpRequest._instances.get(id);
  return {
    aborted, requests, messages, timers, xhr, storage,
    saved: () => JSON.parse(storage.get(configKey) || '{}'),
    save(overrides) {
      let answer;
      listeners.configmessage({ data: { type: 'save', ...overrides }, respond: val => { answer = val; } });
      assert.equal(answer.saved, true);
    },
    statuses: () => messages.map(m => m.data.Status),
    posts: () => requests.filter(r => r.method === 'POST'),
    ask: (Turn = 1, Question = 'fixture question') => listeners.appmessage({ payload: { Turn, Question } }),
    warm: (Warmup = 1) => listeners.appmessage({ payload: { Warmup } }),
    check: (Turn = 1) => listeners.appmessage({ payload: { Turn, Check: 1 } }),
    message: payload => listeners.appmessage({ payload }),
    tick(ms) {
      const target = now + ms;
      while (true) {
        const entry = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!entry || entry[1].at > target) break;
        const [id, task] = entry;
        now = task.at;
        timers.delete(id);
        task.fn();
      }
      now = target;
    },
    event(id, type) { xhr(id)._dispatchEvent(type, { type }); },
    load(id, status, body) {
      const req = xhr(id);
      req._onResponseComplete({ 'cache-control': 'no-store' }, status, '', typeof body === 'string' ? body : JSON.stringify(body));
      req.readyState = 4;
      req._dispatchEvent('load', { type: 'load' });
      req._dispatchEvent('loadend', { type: 'loadend' });
    }
  };
}

function checkGet(req, url = req.url, headers = auth) {
  assert.ok(req.url.startsWith(origin));
  assert.match(req.url.slice(origin.length), /^\/turn\/[0-9a-f]{32}$/);
  assert.deepEqual(req, { method: 'GET', url, async: true, headers, sends: [null] });
  return url;
}
function checkPost(req, url, ticket = state().ticket, headers = auth) {
  assert.deepEqual(req, { method: 'POST', url, async: true,
    headers: { 'Content-Type': 'application/json', ...headers },
    sends: [JSON.stringify({ ticket, question: 'fixture question' })] });
}

test('phone source parses', () => { new vm.Script(source); });

test('preflight precedes POST; polls serially with fixed ID and increasing stages', () => {
  const f = fixture();
  f.ask();
  const url = checkGet(f.requests[0]);
  f.tick(1000);
  assert.equal(f.requests.length, 1);
  f.load(1, 200, state());
  checkPost(f.requests[1], url);
  f.load(2, 202, { accepted: true });
  f.tick(999);
  assert.equal(f.requests.length, 2);
  f.tick(1);
  f.tick(1100);
  assert.equal(f.requests.length, 3);
  for (const [i, stage] of ['pending', 'delivered', 'delivered', 'pending', 'replying', 'delivered'].entries()) {
    checkGet(f.requests[i + 2], url);
    f.load(i + 3, 200, queued({ stage, ticket: `test-epoch.${101 + i}` }));
    f.tick(1000);
  }
  assert.deepEqual(f.statuses(), [1, 5, 6]);
  f.load(f.requests.length, 200, queued({ result: answer }));
  assert.deepEqual(f.messages.at(-1).data, { Turn: 1, Status: 2, Answer: 'fixture reply' });
  assert.equal(f.posts().length, 1);
  assert.equal(f.timers.size, 0);
});

test('bounded preflight retries transport once on the same ID; late GET cannot POST', () => {
  const f = fixture();
  f.ask();
  const url = checkGet(f.requests[0]);
  const late = f.xhr(1);
  f.tick(11999);
  assert.deepEqual(f.aborted, []);
  f.tick(1);
  assert.deepEqual(f.aborted, [1]);
  f.tick(999);
  assert.equal(f.requests.length, 1);
  f.tick(1);
  checkGet(f.requests[1], url);
  late.status = 200;
  late.responseText = JSON.stringify(state());
  late.onload(); late.onerror();
  assert.equal(f.posts().length, 0);
  f.event(2, 'error');
  assert.deepEqual(f.statuses(), [1, 4, 3]);
  assert.equal(f.timers.size, 0);
  const g = fixture();
  g.ask(); g.event(1, 'timeout'); g.tick(1000); g.load(2, 200, state());
  checkPost(g.requests[2], checkGet(g.requests[0]));
});

test('404/405 preflight fails safely; old relay receives no question', () => {
  for (const code of [404, 405]) {
    const f = fixture({ portToken: '' });
    f.ask();
    checkGet(f.requests[0], undefined, { Authorization: 'Bearer ' + key });
    f.load(1, code, {});
    assert.match(f.messages.at(-1).data.Answer, /^Restart relay to enable safe retry/);
    assert.equal(f.requests.length, 1);
    assert.equal(f.timers.size, 0);
  }
});

test('ambiguous POST gets one exact retry after a read; never a third POST', () => {
  for (const failure of [502, 503, 504, 'error', 'timeout', 'deadline', 'throw']) {
    const f = fixture({ failMethod: failure === 'throw' ? 'POST' : undefined });
    f.ask(); f.load(1, 200, state());
    const url = checkGet(f.requests[0]);
    const late = f.xhr(2);
    if (typeof failure === 'number') f.load(2, failure, {});
    else if (failure === 'deadline') f.tick(5000);
    else if (failure !== 'throw') f.event(2, failure);
    f.tick(999);
    assert.equal(f.requests.length, 2);
    f.tick(1);
    checkGet(f.requests[2], url);
    f.load(3, 200, state({ ticket: 'test-epoch.109' }));
    checkPost(f.requests[3], url);
    assert.deepEqual(f.requests[3], f.requests[1]);
    late.status = 401; late.onload(); late.onerror();
    if (failure !== 'throw') f.load(4, 503, {});
    f.tick(1000);
    checkGet(f.requests[4], url);
    f.load(5, 200, state());
    f.tick(1000);
    f.load(6, 200, queued({ result: answer }));
    assert.equal(f.posts().length, 2);
    assert.deepEqual(f.statuses(), [1, 4, 2]);
    assert.equal(f.timers.size, 0);
  }
});

test('lost POST acknowledgement reconciles accepted true instead of re-POSTing', () => {
  const f = fixture();
  f.ask(); f.load(1, 200, state()); f.event(2, 'error');
  f.tick(1000); f.event(3, 'error');
  f.tick(1000); f.load(4, 200, queued({ stage: 'delivered' }));
  f.tick(1000); f.load(5, 200, queued({ result: answer }));
  assert.equal(f.posts().length, 1);
  assert.deepEqual(f.statuses(), [1, 4, 5, 2]);
  assert.equal(f.timers.size, 0);
});

test('preflight accepted true needs no POST, even if later state regresses', () => {
  const f = fixture();
  f.ask(); f.load(1, 200, queued({ stage: 'replying' }));
  f.tick(1000); f.load(2, 200, state());
  f.tick(1000); f.load(3, 200, queued({ result: answer }));
  assert.deepEqual(f.statuses(), [1, 6, 2]);
  assert.equal(f.posts().length, 0);
});

test('new epoch is terminal both before a retry and during polling', () => {
  for (const failure of [false, true]) {
    const f = fixture();
    f.ask(); f.load(1, 200, state());
    if (failure) f.event(2, 'error');
    else f.load(2, 202, { accepted: true });
    f.tick(1000); f.load(3, 200, state({ ticket: 'other-epoch.109', result: answer }));
    assert.match(f.messages.at(-1).data.Answer, /^Relay restarted/);
    f.tick(88000);
    assert.equal(f.requests.length, 3);
    assert.equal(f.posts().length, 1);
    assert.equal(f.timers.size, 0);
  }
});

test('explicit not_sent suppresses all recovery and removes the candidate', () => {
  for (const location of ['post', 'get', 'result']) {
    const f = fixture();
    f.ask(); f.load(1, 200, state());
    if (location === 'post') f.load(2, 503, { error: 'not_sent' });
    else {
      f.load(2, 202, { accepted: true }); f.tick(1000);
      if (location === 'get') f.load(3, 503, { error: 'not_sent' });
      else f.load(3, 200, queued({ result: { status: 503, error: 'not_sent' } }));
    }
    const n = f.requests.length;
    assert.match(f.messages.at(-1).data.Answer, /^Not sent/);
    assert.ok(!f.statuses().includes(8));
    assert.equal(f.saved().replyTurns, undefined);
    f.tick(90000);
    assert.equal(f.requests.length, n);
    assert.equal(f.posts().length, 1);
    assert.equal(f.timers.size, 0);
  }
});

test('30s checking is once, polling recovers, and only a final NACK resends AppMessage', () => {
  const f = fixture();
  f.ask(); f.messages[0].nack();
  f.load(1, 200, state()); f.load(2, 202, { accepted: true });
  f.tick(29999);
  assert.equal(f.statuses().includes(7), false);
  f.tick(1);
  assert.deepEqual(f.statuses(), [1, 4, 7]);
  f.messages.at(-1).nack();
  f.tick(10000);
  const last = f.requests.length;
  f.load(last, 200, queued({ result: answer }));
  const final = f.messages.at(-1);
  final.nack(); final.nack(); f.messages.at(-1).nack();
  assert.deepEqual(f.statuses(), [1, 4, 7, 2, 2]);
  assert.deepEqual(f.messages.at(-1).data, final.data);
  assert.equal(f.posts().length, 1);
  assert.equal(f.timers.size, 0);
});

test('88s uncertain-delivery watchdog switches to immediate read-only recovery', () => {
  const f = fixture();
  f.ask(); f.load(1, 200, state()); f.load(2, 202, { accepted: true });
  const url = f.requests[0].url;
  f.tick(87999);
  const n = f.requests.length;
  const stale = f.xhr(n);
  f.tick(1);
  assert.deepEqual(f.messages.at(-1).data, { Turn: 1, Status: 8 });
  assert.equal(f.aborted.at(-1), n);
  checkGet(f.requests[n], url);
  stale.status = 200;
  stale.responseText = JSON.stringify(queued({ result: answer }));
  stale.onload(); stale.onerror();
  assert.equal(f.statuses().includes(2), false);
  f.load(n + 1, 200, queued({ result: answer }));
  assert.equal(f.statuses().filter(s => s === 2).length, 1);
  assert.equal(f.posts().length, 1);
  assert.equal(f.timers.size, 0);
});

test('malformed preflight and definitive HTTP failures cannot trigger a POST replay', () => {
  for (const [code, body, text] of [[401, {}, /Relay key rejected/], [429, {}, /still processing/], [200, 'bogus', /No question was sent/]]) {
    const f = fixture();
    f.ask(); f.load(1, code, body); f.tick(88000);
    assert.match(f.messages.at(-1).data.Answer, text);
    assert.equal(f.posts().length, 0);
  }
  const f = fixture();
  f.ask(); f.load(1, 200, state()); f.load(2, 409, {}); f.tick(88000);
  assert.equal(f.posts().length, 1);
  assert.deepEqual(f.statuses(), [1, 3]);
});

function startPost(f, turn = 1, question) {
  f.ask(turn, question);
  const n = f.requests.length;
  const url = checkGet(f.requests[n - 1]);
  f.load(n, 200, state());
  assert.equal(f.requests[n].method, 'POST');
  assert.equal(f.requests[n].url, url);
  return url;
}

function cached(url, watchTurn = 1, started = 0) {
  return { id: url.slice(-32), epoch: 'test-epoch', watchTurn, started };
}

const noReply = { status: 504, error: 'no_reply' };

test('busy watch rebind aborts in-flight POST; no retry or new draft POST; result uses current Turn', () => {
  const f = fixture();
  const url = startPost(f);
  const xhr = f.xhr(2);
  f.ask(9, 'do not send the new draft');
  assert.deepEqual(f.aborted, [2]);
  assert.deepEqual(f.messages.at(-1).data, { Turn: 9, Status: 8 });
  checkGet(f.requests[2], url);
  assert.equal(f.saved().replyTurns[0].id, url.slice(-32));
  xhr.status = 202; xhr.responseText = '{"accepted":true}'; xhr.onload(); xhr.onerror();
  f.load(3, 200, state({ result: answer })); // Unaccepted success is not a reply.
  f.tick(1999);
  assert.equal(f.requests.length, 3);
  f.ask(9, 'duplicate UI observation');
  assert.equal(f.statuses().filter(s => s === 8).length, 1);
  f.tick(1);
  checkGet(f.requests[3], url);
  f.load(4, 200, queued({ result: answer }));
  assert.deepEqual(f.messages.at(-1).data, { Turn: 9, Status: 2, Answer: answer.answer });
  f.messages.at(-1).ack();
  assert.equal(f.saved().replyTurns, undefined);
  assert.equal(f.posts().length, 1);
  assert.equal(f.timers.size, 0);
});

test('pending GET is detached and never POSTs after a new watch Turn during preflight', () => {
  const f = fixture();
  f.ask(); const xhr = f.xhr(1);
  f.ask(2, 'suppressed draft');
  assert.deepEqual(f.aborted, [1]);
  assert.match(f.messages.at(-1).data.Answer, /previous question was not sent/);
  assert.equal(f.messages.at(-1).data.Turn, 2);
  xhr.status = 200; xhr.responseText = JSON.stringify(state()); xhr.onload();
  assert.equal(f.posts().length, 0);
  assert.equal(f.saved().replyTurns, undefined);
  assert.equal(f.timers.size, 0);
});

test('terminal 504 immediately starts same-ID recovery; repeated 504 can become a real reply', () => {
  const f = fixture();
  const url = startPost(f);
  f.load(2, 202, { accepted: true });
  f.tick(1000);
  f.load(3, 200, queued({ result: noReply }));
  assert.deepEqual(f.messages.at(-1).data, { Turn: 1, Status: 8 });
  checkGet(f.requests[3], url);
  f.load(4, 200, queued({ result: noReply }));
  f.tick(2000);
  checkGet(f.requests[4], url);
  f.load(5, 200, queued({ result: answer }));
  assert.deepEqual(f.messages.at(-1).data, { Turn: 1, Status: 2, Answer: answer.answer });
  assert.equal(f.posts().length, 1);
  assert.equal(f.timers.size, 0);
});

test('serial recovery has a hard 10s deadline despite rebinds and stuck transports', () => {
  const f = fixture();
  const url = startPost(f);
  f.load(2, 202, { accepted: true });
  f.tick(1000);
  f.ask(2);
  assert.deepEqual(f.aborted, [3]);
  checkGet(f.requests[3], url);
  f.tick(4000);
  assert.equal(f.requests.length, 4); // No overlapping GET on the two cadence ticks.
  f.tick(2000);
  assert.deepEqual(f.aborted, [3, 4]);
  checkGet(f.requests[4], url);
  f.load(5, 200, queued({ result: noReply }));
  f.tick(2000);
  assert.equal(f.messages.at(-1).data.Status, 8);
  f.ask(3);
  assert.deepEqual(f.messages.at(-1).data, { Turn: 3, Status: 8 });
  f.tick(1999);
  assert.deepEqual(f.statuses().filter(s => s === 8), [8, 8]);
  const n = f.requests.length;
  const late = f.xhr(n);
  f.tick(1);
  assert.equal(f.aborted.at(-1), n);
  assert.equal(f.requests.length, n);
  assert.equal(f.messages.at(-1).data.Turn, 3);
  assert.match(f.messages.at(-1).data.Answer, /Muse may still be processing/);
  assert.equal(f.timers.size, 0);
  assert.equal(f.posts().length, 1);
  assert.equal(f.saved().replyTurns[0].id, url.slice(-32));
  late.status = 200; late.responseText = JSON.stringify(queued({ result: answer })); late.onload();
  assert.equal(f.statuses().includes(2), false);
  f.ask(4);
  assert.notEqual(checkGet(f.requests[n]), url);
});

test('429 after PKJS relaunch recovers previous possibly sent ID, not rejected draft ID', () => {
  for (const accepted of [false, true]) {
    const f = fixture();
    const old = startPost(f);
    if (accepted) f.load(2, 202, { accepted: true });
    assert.deepEqual(f.saved(), { ...settings, replyTurns: [cached(old)] });
    const g = fixture({ storage: f.storage });
    const rejected = startPost(g, 4, 'separate draft');
    assert.notEqual(old, rejected);
    g.load(2, 429, {});
    assert.deepEqual(g.messages.at(-1).data, { Turn: 4, Status: 8 });
    checkGet(g.requests[2], old);
    assert.deepEqual(g.saved().replyTurns, [cached(old)]);
    g.load(3, 200, queued({ result: answer }));
    assert.deepEqual(g.messages.at(-1).data, { Turn: 4, Status: 2, Answer: answer.answer });
    assert.equal(g.posts().length, 1); // Only the normal submission rejected with 429, no replay.
    assert.equal(g.timers.size, 0);
  }
});

test('delivered/ACKed previous reply is not revived by later busy, including after an AppMessage retry', () => {
  for (const retry of [false, true]) {
    const f = fixture();
    startPost(f);
    f.load(2, 202, { accepted: true }); f.tick(1000); f.load(3, 200, queued({ result: answer }));
    if (retry) f.messages.at(-1).nack();
    f.messages.at(-1).ack();
    assert.equal(f.saved().replyTurns, undefined);
    const g = fixture({ storage: f.storage });
    startPost(g, 2); g.load(2, 429, {});
    assert.deepEqual(g.statuses(), [1, 3]);
    assert.match(g.messages.at(-1).data.Answer, /still processing/);
    assert.equal(g.requests.length, 2);
    assert.equal(g.saved().replyTurns, undefined);
  }
});

test('late watch ACK suppresses an in-progress busy recovery for that exact reply', () => {
  const f = fixture();
  const original = startPost(f);
  f.load(2, 202, { accepted: true }); f.tick(1000); f.load(3, 200, queued({ result: answer }));
  const final = f.messages.at(-1);
  startPost(f, 2); f.load(5, 429, {});
  checkGet(f.requests[5], original);
  const stale = f.xhr(6);
  final.ack();
  assert.equal(f.aborted.at(-1), 6);
  assert.match(f.messages.at(-1).data.Answer, /already arrived/);
  stale.status = 200; stale.responseText = JSON.stringify(queued({ result: answer })); stale.onload();
  assert.deepEqual(f.statuses(), [1, 2, 1, 8, 3]);
  assert.equal(f.timers.size, 0);
});

test('a normal preflight HTTP 429 can recover exact prior ID with zero POSTs in this process', () => {
  const f = fixture(); const old = startPost(f);
  const g = fixture({ storage: f.storage });
  g.ask(19); g.load(1, 429, {});
  checkGet(g.requests[1], old);
  g.load(2, 200, queued({ result: answer }));
  assert.deepEqual(g.messages.at(-1).data, { Turn: 19, Status: 2, Answer: answer.answer });
  assert.equal(g.posts().length, 0);
});

test('403/409/401 definitive POST rejections do not persist their own IDs', () => {
  for (const status of [401, 403, 409]) {
    const f = fixture(); const old = startPost(f);
    const g = fixture({ storage: f.storage });
    startPost(g, 2); g.load(2, status, {});
    assert.deepEqual(g.saved().replyTurns, [cached(old)]);
    assert.equal(g.requests.length, 2);
    assert.equal(g.timers.size, 0);
  }
});

test('changed/cleared settings never offer previous IDs under a different origin or keys', () => {
  for (const field of ['key', 'portToken', 'clear']) {
    const f = fixture(); const old = startPost(f);
    if (field === 'clear') f.storage.delete(configKey);
    else {
      f.save({}); // A no-op save does not discard an unresolved turn.
      assert.equal(f.saved().replyTurns[0].id, old.slice(-32));
      f.save({ [field]: field === 'key' ? 'b'.repeat(64) : 'ibp_changed' });
    }
    assert.equal(f.saved().replyTurns, undefined);
    const g = fixture({ storage: f.storage });
    g.ask(2);
    if (field === 'clear') assert.equal(g.requests.length, 0);
    else {
      g.load(1, 200, state());
      g.load(2, 429, {});
      assert.notEqual(g.requests[1].url, old);
      assert.deepEqual(g.requests[1].headers, { ...auth, 'Content-Type': 'application/json',
        ...(field === 'key' ? { 'X-Muse-Wrist-Key': 'b'.repeat(64) } : { Authorization: 'Bearer ibp_changed' }) });
      assert.equal(g.requests.length, 2);
      assert.deepEqual(g.statuses(), [1, 3]);
    }
    f.load(2, 202, { accepted: true });
    assert.match(f.messages.at(-1).data.Answer, /settings changed/);
    assert.equal(f.saved().replyTurns, undefined);
  }
});

test('recovery stops on expired exact IDs, epoch mismatch, or explicit not_sent without stale success', () => {
  for (const [status, body, copy] of [[410, {}, /no longer available/],
    [200, queued({ ticket: 'new-epoch.1', result: answer }), /no longer available/],
    [200, queued({ result: { status: 503, error: 'not_sent' } }), /Not sent/]]) {
    const f = fixture(); const old = startPost(f);
    f.ask(2); checkGet(f.requests[2], old); f.load(3, status, body);
    assert.match(f.messages.at(-1).data.Answer, copy);
    assert.equal(f.saved().replyTurns, undefined);
    assert.equal(f.timers.size, 0);
    assert.equal(f.posts().length, 1);
  }
});

test('only numeric Warmup=1 without send data is accepted; missing setup stays silent', () => {
  const f = fixture();
  for (const value of ['1', true, 0, 2, null]) f.warm(value);
  for (const payload of [undefined, { Warmup: 1, Turn: 1 }, { Warmup: 1, Question: 'unconfirmed' }]) f.message(payload);
  assert.equal(f.requests.length, 0);
  const g = fixture({ storage: new Map() });
  g.warm();
  assert.equal(g.requests.length, 0);
  assert.equal(g.messages.length, 0);
});

test('cancel/no Send: only one authenticated, bodyless fresh-ID GET; no status, storage or keepalive', () => {
  const f = fixture();
  const unmodified = f.storage.get(configKey);
  f.warm(); f.warm();
  const url = checkGet(f.requests[0]);
  f.tick(9000);
  assert.equal(f.requests.length, 1);
  f.load(1, 200, state()); f.warm();
  f.tick(180000);
  assert.equal(f.requests.length, 1);
  assert.equal(f.messages.length, 0);
  assert.equal(f.timers.size, 0);
  assert.equal(f.storage.get(configKey), unmodified);
  f.warm();
  assert.notEqual(checkGet(f.requests[1]), url);
  assert.equal(f.posts().length, 0);
});

test('cold wake overlap: Send shares the in-flight GET and posts only the confirmed question', () => {
  const f = fixture();
  f.warm(); f.tick(3000); f.ask(7);
  const url = checkGet(f.requests[0]);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.statuses(), [1]);
  assert.equal(f.saved().replyTurns, undefined);
  f.tick(6500); f.warm();
  assert.equal(f.requests.length, 1);
  f.load(1, 200, state());
  checkPost(f.requests[1], url);
  f.load(2, 202, { accepted: true }); f.tick(1000);
  checkGet(f.requests[2], url);
  f.load(3, 200, queued({ result: answer }));
  assert.deepEqual(f.messages.at(-1).data, { Turn: 7, Status: 2, Answer: answer.answer });
  f.messages.at(-1).ack();
  assert.equal(f.saved().replyTurns, undefined);
  f.warm();
  assert.notEqual(checkGet(f.requests[3]), url);
});

test('fast warmup is consumed once; no-op settings save retains it', () => {
  const f = fixture();
  f.warm(); const url = checkGet(f.requests[0]); f.load(1, 200, state());
  f.tick(1000); f.save({}); f.ask();
  checkPost(f.requests[1], url);
  f.load(2, 202, { accepted: true }); f.tick(1000);
  f.load(3, 200, queued({ result: answer }));
  f.ask(2);
  assert.notEqual(checkGet(f.requests[3]), url);
});

test('warmup beyond the 30s bound is ignored and Send gets a fresh preflight ID', () => {
  const f = fixture();
  f.warm(); const url = checkGet(f.requests[0]); f.load(1, 200, state());
  f.tick(30000); f.ask();
  const fresh = checkGet(f.requests[1]);
  assert.notEqual(fresh, url);
  f.load(2, 200, state());
  checkPost(f.requests[2], fresh);
});

test('warmup errors before Send are silent and preserve the original retry budget', () => {
  for (const failure of ['error', 'timeout', 'abort', 'deadline', 401, 429, 502, 503, 504]) {
    const f = fixture(); f.warm(); const url = checkGet(f.requests[0]);
    if (failure === 'deadline') f.tick(12000);
    else if (typeof failure === 'number') f.load(1, failure, {});
    else f.event(1, failure);
    f.tick(60000);
    assert.equal(f.requests.length, 1);
    assert.equal(f.messages.length, 0);
    assert.equal(f.timers.size, 0);
    f.ask(); const fresh = checkGet(f.requests[1]); assert.notEqual(fresh, url);
    f.load(2, 503, {}); f.tick(1000);
    checkGet(f.requests[2], fresh);
    f.load(3, 200, state()); checkPost(f.requests[3], fresh);
    assert.deepEqual(f.statuses(), [1, 4]);
  }
  const g = fixture({ failMethod: 'GET' });
  g.warm(); g.tick(180000);
  assert.equal(g.requests.length, 1);
  assert.equal(g.messages.length, 0);
  assert.equal(g.timers.size, 0);
});

test('bad warmup response during Send falls back to fresh ID and normal validation', () => {
  for (const body of ['bogus', {}, state({ ticket: 'bogus' }), state({ accepted: 0 }), queued(),
    state({ stage: 'delivered' }), state({ result: answer }), state({ error: 'not_sent' })]) {
    const f = fixture(); f.warm(); const url = checkGet(f.requests[0]); f.ask();
    f.load(1, 200, body);
    const fresh = checkGet(f.requests[1]); assert.notEqual(fresh, url);
    assert.deepEqual(f.statuses(), [1]);
    assert.equal(f.saved().replyTurns, undefined);
    f.load(2, 200, state()); checkPost(f.requests[2], fresh);
  }
});

test('overlapping warmup that hangs aborts once; late warmup reply cannot POST', () => {
  const f = fixture(); f.warm(); const old = f.xhr(1); f.tick(4000); f.ask();
  f.tick(7999);
  assert.equal(f.requests.length, 1);
  f.tick(1);
  assert.deepEqual(f.aborted, [1]);
  const fresh = checkGet(f.requests[1]); assert.notEqual(fresh, f.requests[0].url);
  old.status = 200; old.responseText = JSON.stringify(state()); old.onload(); old.onerror();
  assert.equal(f.posts().length, 0);
  f.load(2, 200, state()); checkPost(f.requests[2], fresh);
});

test('settings changes invalidate idle and adopted warmups even if settings are restored', () => {
  for (const completed of [false, true]) {
    const f = fixture(); f.warm(); const url = checkGet(f.requests[0]); const old = f.xhr(1);
    if (completed) f.load(1, 200, state());
    f.save({ portToken: 'ibp_changed' });
    assert.deepEqual(f.aborted, completed ? [] : [1]);
    f.save({ portToken: portTokenDefault });
    f.ask(); const fresh = checkGet(f.requests[1]); assert.notEqual(fresh, url);
    old.status = 200; old.responseText = JSON.stringify(state()); old.onload();
    assert.equal(f.posts().length, 0);
    f.load(2, 200, state()); checkPost(f.requests[2], fresh);
  }
  const g = fixture(); g.warm(); const old = g.xhr(1); g.ask();
  g.save({ portToken: 'ibp_changed' }); g.save({ portToken: portTokenDefault });
  old.status = 200; old.responseText = JSON.stringify(state()); old.onload();
  assert.deepEqual(g.aborted, [1]);
  assert.deepEqual(g.statuses(), [1, 3]);
  assert.match(g.messages.at(-1).data.Answer, /settings changed/);
  assert.equal(g.posts().length, 0);
});

test('Warmup does not disturb pending/recovery; rebind while adopted aborts the GET', () => {
  const f = fixture(); f.warm(); const old = f.xhr(1); f.ask(); f.warm(); f.ask(2);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.aborted, [1]);
  old.status = 200; old.responseText = JSON.stringify(state()); old.onload();
  assert.equal(f.posts().length, 0);
  assert.equal(f.messages.at(-1).data.Turn, 2);
  assert.match(f.messages.at(-1).data.Answer, /previous question was not sent/);
  assert.equal(f.timers.size, 0);

  const g = fixture(); g.warm(); g.load(1, 200, state()); g.ask();
  g.load(2, 202, { accepted: true }); g.warm(); g.ask(2); g.warm();
  const url = checkGet(g.requests[0]); checkPost(g.requests[1], url); checkGet(g.requests[2], url);
  assert.equal(g.requests.length, 3);
  assert.deepEqual(g.statuses(), [1, 8]);
  g.tick(10000);
  assert.equal(g.posts().length, 1);
  assert.match(g.messages.at(-1).data.Answer, /Muse may still be processing/);
  assert.equal(g.timers.size, 0);
});

test('adopted preflight retains exact-ID replay; a relay restart before POST fails closed', () => {
  const f = fixture(); f.warm(); f.load(1, 200, state()); f.ask();
  const url = checkGet(f.requests[0]); checkPost(f.requests[1], url);
  f.event(2, 'error'); f.tick(1000); checkGet(f.requests[2], url);
  f.load(3, 200, state({ ticket: 'test-epoch.101' }));
  assert.deepEqual(f.requests[3], f.requests[1]);
  f.load(4, 202, { accepted: true }); f.tick(1000); f.load(5, 200, queued({ result: answer }));
  assert.deepEqual(f.statuses(), [1, 4, 2]);
  const g = fixture(); g.warm(); g.load(1, 200, state()); g.ask();
  g.load(2, 409, { error: 'ticket_conflict' }); g.tick(88000);
  assert.deepEqual(g.statuses(), [1, 3]);
  assert.equal(g.requests.length, 2);
  assert.equal(g.saved().replyTurns, undefined);
});

test('only standalone numeric checks qualify; no early read, rebind or replay during submission', () => {
  const f = fixture();
  for (const payload of [{ Check: 1 }, { Turn: '1', Check: 1 }, { Turn: NaN, Check: 1 },
    { Turn: 1.5, Check: 1 }, { Turn: 1, Check: '1' }, { Turn: 1, Check: true },
    { Turn: 1, Check: 1, Question: 'not a send' }, { Turn: 1, Check: 1, Question: '' },
    { Turn: 1, Check: 1, Warmup: 1 }, { Turn: 1, Check: 0, Question: 'also not a send' }]) f.message(payload);
  f.check();
  assert.equal(f.requests.length, 0);
  f.ask(); f.check();
  assert.equal(f.requests.length, 1);
  const url = checkGet(f.requests[0]);
  f.load(1, 200, state()); f.check();
  assert.equal(f.requests.length, 2);
  f.event(2, 'error'); f.check();
  assert.equal(f.requests.length, 2); // A scheduled retry-check could replay a POST.
  f.tick(1000); checkGet(f.requests[2], url);
  f.load(3, 200, queued({ result: answer }));
  assert.deepEqual(f.statuses(), [1, 4, 2]);
  assert.equal(f.posts().length, 1);
  assert.deepEqual(f.aborted, []);
});

test('active check pulls forward only the same scheduled poll; in-flight GET and watchdog stay intact', () => {
  const f = fixture(); const url = startPost(f, 71);
  f.load(2, 202, { accepted: true }); f.tick(1000);
  f.load(3, 200, queued({ stage: 'delivered' }));
  const oldTimer = [...f.timers.values()].find(t => t.at === 2000).fn;
  f.check(72);
  assert.equal(f.requests.length, 3);
  f.check(71); f.check(71);
  checkGet(f.requests[3], url);
  oldTimer(); f.tick(1000);
  assert.equal(f.requests.length, 4);
  assert.deepEqual(f.statuses(), [1, 5]);
  assert.deepEqual(f.aborted, []);
  f.load(4, 200, queued({ stage: 'replying' }));
  f.check(71); checkGet(f.requests[4], url);
  f.tick(85999);
  assert.equal(f.statuses().includes(8), false);
  f.tick(1);
  assert.deepEqual(f.messages.at(-1).data, { Turn: 71, Status: 8 });
  checkGet(f.requests.at(-1), url);
  f.load(f.requests.length, 200, queued({ result: answer }));
  assert.deepEqual(f.messages.at(-1).data, { Turn: 71, Status: 2, Answer: answer.answer });
  assert.equal(f.posts().length, 1);
  assert.equal(f.timers.size, 0);
});

test('busy response to a nudged live GET never redirects to a cached predecessor', () => {
  const f = fixture(); const url = startPost(f, 17);
  f.load(2, 202, { accepted: true }); f.tick(1000);
  f.load(3, 200, queued({ stage: 'replying' }));
  const old = { ...cached(url, 16), id: 'b'.repeat(32) };
  f.storage.set(configKey, JSON.stringify({ ...settings, replyTurns: [cached(url, 17), old] }));
  f.check(17); checkGet(f.requests[3], url);
  f.load(4, 429, {});
  assert.deepEqual(f.saved().replyTurns, [cached(url, 17), old]);
  assert.equal(f.requests.length, 4);
  f.tick(1000); checkGet(f.requests[4], url);
  f.load(5, 200, queued({ result: answer }));
  assert.deepEqual(f.statuses(), [1, 6, 2]);
  assert.equal(f.posts().length, 1);
});

test('fresh runtime retrieves only the original accepted or possibly-sent relay turn', () => {
  for (const accepted of [false, true]) {
    const f = fixture({ startTime: 1000 });
    const url = startPost(f, 7123, 'content must not enter app settings');
    if (accepted) f.load(2, 202, { accepted: true });
    const target = cached(url, 7123, 1000);
    assert.deepEqual(f.saved(), { ...settings, replyTurns: [target] });
    const g = fixture({ storage: f.storage, startTime: 21000 });
    g.save({}); g.check(7122);
    assert.equal(g.requests.length, 0);
    g.check(7123); g.check(7123);
    checkGet(g.requests[0], url);
    assert.equal(g.requests.length, 1);
    assert.deepEqual(g.statuses(), []);
    assert.deepEqual(g.saved().replyTurns, [{ ...target, watchChecked: true }]);
    g.load(1, 200, queued({ stage: 'replying', result: answer }));
    assert.deepEqual(g.messages.at(-1).data, { Turn: 7123, Status: 2, Answer: answer.answer });
    g.check(7123);
    assert.equal(g.requests.length, 1);
    g.messages.at(-1).ack();
    assert.equal(g.saved().replyTurns, undefined);
    assert.equal(g.posts().length, 0);
    assert.equal(g.timers.size, 0);
  }
});

test('cold timeout is bounded, consumes only the matched slot, and survives duplicate checks after restart', () => {
  const f = fixture(); const original = startPost(f, 41);
  const g = fixture({ storage: f.storage, startTime: 1000 });
  const newer = startPost(g, 42);
  const h = fixture({ storage: g.storage, startTime: 20000 });
  h.check(41); checkGet(h.requests[0], original);
  const inactive = h.xhr(1);
  h.tick(5000); h.check(41);
  assert.deepEqual(h.aborted, [1]);
  assert.equal(h.requests.length, 1);
  h.tick(1000); checkGet(h.requests[1], original);
  inactive.status = 200; inactive.responseText = JSON.stringify(queued({ result: answer })); inactive.onload();
  h.tick(3999); h.check(41);
  assert.deepEqual(h.statuses(), []);
  h.tick(1);
  assert.deepEqual(h.aborted, [1, 2]);
  assert.deepEqual(h.statuses(), [3]);
  assert.match(h.messages.at(-1).data.Answer, /Muse may still be processing/);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.saved().replyTurns, [cached(newer, 42, 1000), { ...cached(original, 41), watchChecked: true }]);
  const i = fixture({ storage: h.storage, startTime: 45000 });
  i.check(41);
  assert.equal(i.requests.length, 0);
  assert.equal(h.posts().length, 0);
});

test('cold checks cannot use stale, future, legacy, ambiguous or changed-settings bindings', () => {
  const original = cached(origin + '/turn/' + 'a'.repeat(32), 58, 1000);
  for (const [entries, startTime] of [
    [[original], 99000], [[original], 999], [[{ id: original.id, epoch: original.epoch }], 20000],
    [[original, { ...original, id: 'b'.repeat(32) }], 20000]
  ]) {
    const f = fixture({ startTime });
    f.storage.set(configKey, JSON.stringify({ ...settings, replyTurns: entries }));
    const before = f.storage.get(configKey);
    f.check(58);
    assert.equal(f.requests.length, 0);
    assert.equal(f.storage.get(configKey), before);
  }
  const f = fixture({ startTime: 20000 });
  f.storage.set(configKey, JSON.stringify({ ...settings, replyTurns: [original] }));
  f.save({ portToken: 'ibp_changed' }); f.save({ portToken: portTokenDefault }); f.check(58);
  assert.equal(f.requests.length, 0);
  assert.equal(f.saved().replyTurns, undefined);
});

test('cold recovery validates exact epoch, acceptance and stage, and aborts on settings change', () => {
  const f = fixture(); const url = startPost(f, 14);
  const g = fixture({ storage: f.storage, startTime: 21000 });
  g.check(14);
  g.load(1, 200, state({ result: answer }));
  g.tick(2000); checkGet(g.requests[1], url);
  g.load(2, 200, queued({ stage: 'invalid', result: answer }));
  g.tick(2000); checkGet(g.requests[2], url);
  assert.deepEqual(g.statuses(), []);
  g.load(3, 200, queued({ ticket: 'other-epoch.100', result: answer }));
  assert.deepEqual(g.statuses(), [3]);
  assert.match(g.messages.at(-1).data.Answer, /no longer available/);
  assert.equal(g.posts().length, 0);
  assert.equal(g.saved().replyTurns, undefined);
  assert.equal(g.timers.size, 0);

  const h = fixture(); startPost(h, 15);
  const i = fixture({ storage: h.storage, startTime: 21000 });
  i.check(15); const old = i.xhr(1);
  i.save({ portToken: 'ibp_changed' }); i.save({ portToken: portTokenDefault }); i.check(15);
  old.status = 200; old.responseText = JSON.stringify(queued({ result: answer })); old.onload();
  assert.deepEqual(i.aborted, [1]);
  assert.equal(i.requests.length, 1);
  assert.deepEqual(i.statuses(), [3]);
  assert.match(i.messages.at(-1).data.Answer, /settings changed/);
  assert.equal(i.timers.size, 0);
});

test('a late final ACK ends same-runtime fallback silently for an already delivered original turn', () => {
  const f = fixture(); const url = startPost(f, 71);
  f.load(2, 202, { accepted: true }); f.tick(1000);
  f.load(3, 200, queued({ result: answer }));
  const final = f.messages.at(-1);
  f.check(71); checkGet(f.requests[3], url);
  final.ack();
  assert.deepEqual(f.aborted, [4]);
  assert.deepEqual(f.statuses(), [1, 2]);
  assert.equal(f.saved().replyTurns, undefined);
  assert.equal(f.timers.size, 0);
});
