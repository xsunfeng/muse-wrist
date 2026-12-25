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

function fixture({ failMethod, portToken = portTokenDefault, storage } = {}) {
  storage ||= new Map([[configKey, JSON.stringify({ ...settings, portToken })]]);
  const requests = [], messages = [], aborted = [], timers = new Map();
  const listeners = {};
  let nextId = 0, nextTimer = 0, now = 0;
  const ctx = vm.createContext({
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
    assert.deepEqual(f.saved(), { ...settings, replyTurns: [{ id: old.slice(-32), epoch: 'test-epoch' }] });
    const g = fixture({ storage: f.storage });
    const rejected = startPost(g, 4, 'separate draft');
    assert.notEqual(old, rejected);
    g.load(2, 429, {});
    assert.deepEqual(g.messages.at(-1).data, { Turn: 4, Status: 8 });
    checkGet(g.requests[2], old);
    assert.deepEqual(g.saved().replyTurns, [{ id: old.slice(-32), epoch: 'test-epoch' }]);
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
    assert.deepEqual(g.saved().replyTurns, [{ id: old.slice(-32), epoch: 'test-epoch' }]);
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
