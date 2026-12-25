/* global Pebble, localStorage, XMLHttpRequest */
var configKey = 'muse-wrist-relay';
var pending = false;

function config() {
  try {
    return JSON.parse(localStorage.getItem(configKey)) || {};
  } catch (_) {
    return {};
  }
}

var RELAY_ORIGIN = "https://relay.example.com";

function relayKey(input) {
  return String(input || '').trim()
    .replace(/^(?:X-Muse-Wrist-Key|(?:Muse Wrist )?Relay key)\s*:\s*/i, '')
    .replace(/[\s\u200b-\u200d\ufeff]/g, '');
}

function relayToken(input) {
  var value = String(input || '').trim()
    .replace(/^(?:InstaBox )?(?:private )?(?:port )?(?:token|link)\s*:\s*/i, '')
    .replace(/^Bearer\s+/i, '');
  if (!/^https:\/\//i.test(value)) return value;
  var match = /^(https:\/\/[^/?#]+)(?:\/[^?#]*)?\?([^#]*)$/i.exec(value);
  if (!match || match[1].toLowerCase() !== RELAY_ORIGIN) return '';
  var query = match[2].split('&').filter(function (part) { return part.indexOf('_token=') === 0; });
  try {
    return query.length === 1 ? decodeURIComponent(query[0].slice(7)) : '';
  } catch (_) {
    return '';
  }
}

Pebble.addEventListener('configmessage', function (event) {
  var message = event.data || event.payload || event.message || event;
  var stored = config();
  var old = stored.origin === RELAY_ORIGIN ? stored : {};
  if (message.type === 'get') {
    event.respond({ origin: RELAY_ORIGIN, hasKey: !!old.key, hasPortToken: !!old.portToken });
    return;
  }
  if (message.type !== 'save') {
    event.respond({ error: 'Unrecognized settings request.' });
    return;
  }
  var key = relayKey(message.key) || old.key || '';
  if (!/^[a-f0-9]{64}$/i.test(key)) {
    event.respond({ field: 'key', error: 'Relay key: paste the 64-character key, not the InstaBox token.' });
    return;
  }
  var portToken = String(message.portToken || '').trim() ? relayToken(message.portToken) : (old.portToken || '');
  if (!/^ibp_[A-Za-z0-9._~-]+$/.test(portToken)) {
    event.respond({ field: 'portToken', error: 'InstaBox relay token: paste the ibp_ token or the private link for the relay shown above, not the installer download link.' });
    return;
  }
  try {
    var saved = { origin: RELAY_ORIGIN, key: key, portToken: portToken };
    if (sameRelay(old, saved) && old.replyTurns) saved.replyTurns = old.replyTurns;
    localStorage.setItem(configKey, JSON.stringify(saved));
    event.respond({ saved: true, hasKey: true, hasPortToken: true });
  } catch (_) {
    event.respond({ error: 'Could not save on this phone. Reopen settings in the Pebble app.' });
  }
});

function toWatch(turn, status, text, retryOnNack, onAck) {
  var data = { Turn: turn, Status: status };
  if (text) data.Answer = text;
  var settled = false;
  function send(ack, nack) {
    try { Pebble.sendAppMessage(data, ack, nack); } catch (_) {
      // AppMessage failure must not change the relay result.
    }
  }
  function ignore() {}
  function ack() { if (onAck) onAck(); }
  send(function () {
    if (settled) return;
    settled = true;
    ack();
  }, function () {
    if (settled) return;
    settled = true;
    if (retryOnNack) send(ack, ignore);
  });
}

function sameRelay(a, b) {
  return a.origin === b.origin && a.key === b.key && (a.portToken || '') === (b.portToken || '');
}

// Keep the current candidate and its predecessor in the existing settings.
// A lost POST can have taken effect; a definitive 429 must leave its predecessor intact.
function replyTurns(settings) {
  var saved = config();
  if (!sameRelay(settings, saved) || !Array.isArray(saved.replyTurns)) return [];
  return saved.replyTurns.slice(0, 2).filter(function (entry) {
    return entry && typeof entry.id === 'string' && /^[a-f0-9]{32}$/.test(entry.id) &&
      typeof entry.epoch === 'string' && /^[^.]+$/.test(entry.epoch);
  });
}

function updateReplyTurns(settings, id, entry, accepted) {
  var saved = config();
  if (!sameRelay(settings, saved)) return;
  var turns = replyTurns(settings);
  var next = turns.filter(function (turn) { return turn.id !== id; });
  if (entry) next = [entry].concat(accepted ? [] : next).slice(0, 2);
  if (JSON.stringify(turns) === JSON.stringify(next)) return;
  if (next.length) saved.replyTurns = next;
  else delete saved.replyTurns;
  try { localStorage.setItem(configKey, JSON.stringify(saved)); } catch (_) {}
}

var requestSequence = 0;
function nextRequestId() {
  function hex(word) { return ('00000000' + (word >>> 0).toString(16)).slice(-8); }
  return hex(Math.random() * 0x100000000) + hex(Math.random() * 0x100000000) +
    hex(Math.random() * 0x100000000) + hex(++requestSequence);
}

var busyText = 'Muse is still processing the previous question. Your new question was not sent.';
var notSentText = 'Not sent. Open the dedicated Muse chat in the relay browser and try again.';
var rejectedText = 'Relay key rejected. Check Muse Wrist settings on your phone.';
var changedText = 'Relay settings changed. Try again to use the new settings.';
var unknownText = 'Could not confirm delivery. Check the Pebble chat in Muse.';
var recoveryTimeoutText = 'No reply yet. Muse may still be processing. Check the Pebble chat in Muse.';

Pebble.addEventListener('appmessage', function (event) {
  var turn = event.payload.Turn;
  var question = event.payload.Question;
  if (typeof turn !== 'number' || typeof question !== 'string' || !question.trim()) return;
  var settings = config();
  if (pending && !sameRelay(pending.settings, settings)) pending.stop();
  if (!settings.origin || !settings.key) {
    toWatch(turn, 3, 'Open Muse Wrist settings in the Pebble phone app and connect your relay.', true);
    return;
  }
  if (pending) pending.rebind(turn);
  else startTurn(settings, turn, question);
});

function startTurn(settings, turn, question) {
  var request = { settings: settings, stop: stop, rebind: rebind, acknowledged: acknowledged };
  pending = request;
  var id = nextRequestId();
  var active, callTimer, nextTimer, watchdog, checkingTimer;
  var epoch, payload, stage = 1, reconnected = false, preflightRetried = false;
  var posts = 0, accepted = false, possiblySent = false, checking = false, recovering = false;

  function abortXHR(xhr) {
    if (xhr) try { xhr.abort(); } catch (_) {}
  }
  function cancelWork() {
    clearTimeout(callTimer);
    clearTimeout(nextTimer);
    clearTimeout(watchdog);
    clearTimeout(checkingTimer);
    var xhr = active;
    active = null;
    abortXHR(xhr);
  }
  function stop() {
    if (pending !== request) return;
    pending = false;
    cancelWork();
  }
  function finish(status, text) {
    if (pending !== request) return;
    stop();
    toWatch(turn, status, text, true, status === 2 ? function () {
      updateReplyTurns(settings, id);
      if (pending && sameRelay(pending.settings, settings)) pending.acknowledged(id);
    } : null);
  }
  function acknowledged(replyId) {
    if (recovering && id === replyId) {
      finish(3, 'The previous reply already arrived. Your new question was not sent.');
    }
  }
  function currentTarget() { return { id: id, epoch: epoch }; }
  function previousTarget() {
    return replyTurns(settings).filter(function (entry) { return entry.id !== id; })[0];
  }
  function rememberAccepted() {
    if (accepted) return;
    accepted = true;
    updateReplyTurns(settings, id, currentTarget(), true);
  }
  function rebind(newTurn) {
    if (recovering) {
      if (turn !== newTurn) {
        turn = newTurn;
        toWatch(turn, 8);
      }
      return;
    }
    turn = newTurn;
    var target = possiblySent || accepted ? currentTarget() : previousTarget();
    if (target) recover(target);
    else finish(3, 'The previous question was not sent. Send your question again.');
  }
  function recover(target) {
    cancelWork();
    recovering = true;
    id = target.id;
    epoch = target.epoch;
    question = payload = null;
    toWatch(turn, 8);
    watchdog = setTimeout(function () { finish(3, recoveryTimeoutText); }, 10000);
    recoveryTick();
  }
  function recoveryTick() {
    nextTimer = setTimeout(recoveryTick, 2000);
    if (active) return;
    call('GET', null, 5000, function (status, body) {
      if (status === 401) return finish(3, rejectedText);
      var ticket = status === 200 && readTicket(body);
      if (status === 404 || status === 410 || (ticket && ticket[1] !== epoch)) {
        updateReplyTurns(settings, id);
        return finish(3, 'The previous reply is no longer available. Check the Pebble chat in Muse.');
      }
      if (explicitlyNotSent(body) || (ticket && explicitlyNotSent(body.result))) return notSent();
      if (ticket && body.accepted === true) updateReplyTurns(settings, id, currentTarget(), true);
      if (ticket && body.accepted === true && body.result && isAnswer(body.result)) {
        finish(2, body.result.answer);
      }
      // A missing/504 result may still be reconciled by a later GET.
    });
  }
  function schedule(fn) {
    nextTimer = setTimeout(function () {
      if (pending === request) fn();
    }, 1000);
  }
  function reconnect() {
    if (reconnected) return;
    reconnected = true;
    if (stage === 1 && !checking) toWatch(turn, 4);
  }
  function transient(status) {
    return status === 0 || status === 502 || status === 503 || status === 504;
  }
  function rejected(status, method) {
    if (status === 401) {
      if (method === 'POST') updateReplyTurns(settings, id);
      finish(3, rejectedText);
    } else if (status === 429) {
      updateReplyTurns(settings, id);
      var previous = previousTarget();
      if (previous) recover(previous);
      else finish(3, busyText);
    } else return false;
    return true;
  }
  function call(method, data, deadline, receive) {
    if (pending !== request) return;
    if (!sameRelay(settings, config())) return finish(3, changedText);
    var xhr, settled = false;
    function done(status, body, abort) {
      if (settled || pending !== request || active !== xhr) return;
      settled = true;
      active = null;
      clearTimeout(callTimer);
      if (abort) abortXHR(xhr);
      if (!sameRelay(settings, config())) return finish(3, changedText);
      receive(status, body);
    }
    try {
      xhr = new XMLHttpRequest();
      active = xhr;
      xhr.open(method, settings.origin + '/turn/' + id, true);
      xhr.setRequestHeader('Authorization', 'Bearer ' + (settings.portToken || settings.key));
      if (settings.portToken) xhr.setRequestHeader('X-Muse-Wrist-Key', settings.key);
      if (data !== null) xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.onload = function () {
        var body;
        try { body = JSON.parse(xhr.responseText); } catch (_) {}
        done(xhr.status, body);
      };
      xhr.onerror = xhr.ontimeout = xhr.onabort = function () { done(0); };
      // The PKJS shim does not implement xhr.timeout; use a local deadline.
      callTimer = setTimeout(function () { done(0, null, true); }, deadline);
      if (method === 'POST') {
        possiblySent = true;
        updateReplyTurns(settings, id, currentTarget());
      }
      xhr.send(data);
    } catch (_) {
      if (settled) throw _;
      if (!xhr) active = xhr;
      done(0, null, true);
    }
  }
  function isAnswer(result) {
    return result.status === 200 && typeof result.answer === 'string' && result.answer;
  }
  function readTicket(body) {
    return body && typeof body.ticket === 'string' && /^([^.]+)\.\d+$/.exec(body.ticket);
  }
  function explicitlyNotSent(body) { return body && body.error === 'not_sent'; }
  function notSent() {
    updateReplyTurns(settings, id);
    finish(3, notSentText);
  }
  function result(body) {
    var reply = body.result;
    if (explicitlyNotSent(reply)) {
      notSent();
    } else if (body.accepted === true && isAnswer(reply)) {
      finish(2, reply.answer);
    } else if (possiblySent || accepted) {
      recover(currentTarget());
    } else {
      finish(3, unknownText);
    }
  }
  function post() {
    ++posts;
    call('POST', payload, 5000, function (status, body) {
      if (status === 202 && body && body.accepted === true) rememberAccepted();
      else if (rejected(status, 'POST')) return;
      else if (explicitlyNotSent(body)) return notSent();
      else if (transient(status)) reconnect();
      else if (status >= 400 && status < 500) {
        updateReplyTurns(settings, id);
        return finish(3, unknownText);
      } else if (status !== 202) {
        return recover(currentTarget());
      }
      // Re-check acceptance and epoch before any repeat POST. Only a
      // transport/transient failure permits a second POST.
      schedule(transient(status) && posts === 1 ? retryCheck : poll);
    });
  }
  function poll() { get(false, false); }
  function retryCheck() { get(false, true); }
  function preflight() { get(true, false); }
  function get(first, canRetryPost) {
    var again = first ? preflight : canRetryPost ? retryCheck : poll;
    call('GET', null, first ? 12000 : 5000, function (status, body) {
      if (status !== 401 && status !== 429 && explicitlyNotSent(body)) return notSent();
      if (transient(status)) {
        if (first && preflightRetried) {
          return finish(3, 'Relay offline or blocked. Check the relay address and Pebble permissions.');
        }
        if (first) preflightRetried = true;
        reconnect();
        return schedule(again);
      }
      if (rejected(status, 'GET')) return;
      if (first && (status === 404 || status === 405)) {
        return finish(3, 'Restart relay to enable safe retry.');
      }
      if (status !== 200) return finish(3, unknownText);
      var ticket = readTicket(body);
      if (ticket && epoch && ticket[1] !== epoch) {
        updateReplyTurns(settings, id);
        return finish(3, 'Relay restarted. Check the Pebble chat in Muse before sending again.');
      }
      if (!ticket || typeof body.accepted !== 'boolean' ||
          (body.stage !== 'pending' && body.stage !== 'delivered' && body.stage !== 'replying') ||
          !(body.result === null || (body.result && typeof body.result === 'object'))) {
        if (first) return finish(3, 'Could not verify the relay. No question was sent.');
        return schedule(again);
      }
      if (first) {
        epoch = ticket[1];
        payload = JSON.stringify({ ticket: body.ticket, question: question });
      }
      if (body.accepted) rememberAccepted();
      if (body.result) return result(body);
      var nextStage = body.stage === 'replying' ? 6 : body.stage === 'delivered' ? 5 : 1;
      if (nextStage > stage) {
        stage = nextStage;
        toWatch(turn, stage);
      }
      if (!accepted && (first || canRetryPost)) return post();
      schedule(poll);
    });
  }
  toWatch(turn, 1);
  watchdog = setTimeout(function () {
    if (possiblySent || accepted) recover(currentTarget());
    else finish(3, 'Timed out waiting for the relay. No question was sent.');
  }, 88000);
  checkingTimer = setTimeout(function () {
    if (pending === request) {
      checking = true;
      toWatch(turn, 7);
    }
  }, 30000);
  preflight();
}
