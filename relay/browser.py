"""Text chat via the visible Muse web UI in a separate local Chrome profile."""
import argparse
import asyncio
import os
import re
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import web
from playwright.async_api import Error as BrowserError, TimeoutError as BrowserTimeout, async_playwright

from server import DeliveryUnconfirmed, NoReply, NotReady, TURN_TTL_SECONDS, make_app

THREAD_PATH = re.compile(r'/thread/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/?', re.I)
EDITOR = '[data-hatch-composer-root] [data-lexical-editor="true"], [data-hatch-composer-root] textarea'
STOP = '[data-testid="hatch-composer-stop-button"]'
APPROVAL = '[data-hatch-composer-approval-stack] button'
SMOKE_QUESTION = 'What is seventeen plus twenty five?'
FOLLOW_UP_QUESTION = 'What is twice that?'
VERIFY_QUESTION = 'What is one quarter of that?'
EXPECTED_REPLY = {
    SMOKE_QUESTION: r'\b(?:42|forty[ -]two)\b',
    FOLLOW_UP_QUESTION: r'\b(?:84|eighty[ -]four)\b',
    VERIFY_QUESTION: r'\b(?:21|twenty[ -]one)\b',
}
PREVIOUS_QUESTION = {FOLLOW_UP_QUESTION: SMOKE_QUESTION, VERIFY_QUESTION: FOLLOW_UP_QUESTION}

# A rendered user row can also contain the sender label and action buttons.
MATCH_USER = '''(row, question) => {
  const norm = text => text.replace(/\\s+/g, ' ').trim();
  return [row, ...row.querySelectorAll('p, span, div')]
    .some(node => node.getClientRects().length && norm(node.innerText) === norm(question));
}'''


# Track the submitted row, not the total size of an infinite-scroll feed. The
# web app can replace a locally busy row with the server-acknowledged row.
FOLLOW_TURN = r'''(row, existing, question, pane) => {
  let transcript = row.parentElement;
  const feed = '[data-hatch-chat-column][role="log"]';
  const item = '[data-message-item]';
  const user = `${item}[data-message-role="user"]`;
  const visible = node => node.getClientRects().length && node.checkVisibility({visibilityProperty: true, opacityProperty: true});
  const matchesUser = ''' + MATCH_USER + r''';
  const before = node => node?.isConnected && Boolean(row.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING);
  const isUser = node => node.nodeType === 1 && node.matches(user);
  const msgId = node => node.getAttribute('data-message-id');
  const existingIds = new Set([...existing].map(msgId).filter(Boolean));
  const peers = new Set(transcript.querySelectorAll(user));
  const exact = text => text.replace(/\r\n?/g, '\n');
  function sendingState(node) {
    if (!isUser(node)) return null;
    const bubbles = [...node.querySelectorAll('p[dir="auto"]')].filter(p => exact(p.textContent) === question);
    if (bubbles.length !== 1) return null;
    const bubble = bubbles[0].closest('[aria-busy]');
    return node.contains(bubble) ? bubble.getAttribute('aria-busy') : null;
  }
  const supportedFeed = transcript.matches('[data-hatch-chat-column][role="log"]');
  let rowId = msgId(row);
  let awaitingAck = Boolean(rowId && supportedFeed && sendingState(row) === 'true');
  let acknowledged = Boolean(rowId && supportedFeed && sendingState(row) === 'false');
  function invalidated(records) {
    if (acknowledged && !transcript.isConnected) {
      // History refresh can replace the feed and mount its tail in two commits.
      // Stay in the same pane and only resume on the already-confirmed ID.
      if (!pane.isConnected) return true;
      const feeds = [...pane.querySelectorAll(feed)];
      if (feeds.length !== 1) return feeds.length > 1;
      const replacement = feeds[0];
      const users = [...replacement.querySelectorAll(user)];
      const same = users.filter(node => msgId(node) === rowId);
      if (same.length > 1 || users.some(node => !existingIds.has(msgId(node)) && msgId(node) !== rowId)) return true;
      if (records.some(({target, addedNodes, removedNodes}) => replacement.contains(target) &&
          [...addedNodes, ...removedNodes].some(node => isUser(node) &&
          !existingIds.has(msgId(node)) && !same.includes(node)))) return true;
      if (!same.length) return false;
      const candidate = same[0];
      if (candidate !== users.at(-1) || candidate.parentElement !== replacement) return true;
      if (sendingState(candidate) !== 'false') return false;
      transcript = replacement;
      row = candidate;
      peers.clear();
      for (const node of users) peers.add(node);
      return false;
    }
    // A removal's nextSibling can itself be removed later in the same batch.
    const removedNext = new Map();
    const addedUsers = new Set();
    for (const {target, nextSibling, addedNodes, removedNodes} of records) {
      if (target !== transcript) continue;
      for (const node of removedNodes) removedNext.set(node, nextSibling);
      for (const node of addedNodes) if (isUser(node)) addedUsers.add(node);
    }
    function beforeOrAtRow(node) {
      const seen = new Set();
      while (node && !node.isConnected && !seen.has(node)) {
        seen.add(node);
        node = removedNext.get(node);
      }
      return node === row || before(node);
    }
    const previousRow = row;
    const rowRemoved = records.some(record => [...record.removedNodes].some(node => node.contains(row)));
    if (rowRemoved || msgId(row) !== rowId) {
      // The same pane can remount an acknowledged row under its existing ID.
      // A different ID is accepted only for the original busy→sent handoff.
      const candidate = rowRemoved && addedUsers.size === 1 ? [...addedUsers][0] : row;
      const id = msgId(candidate);
      const users = [...transcript.querySelectorAll(user)];
      const remount = rowRemoved && acknowledged && id === rowId;
      const handoff = awaitingAck && id !== rowId;
      if ((!remount && !handoff) || (rowRemoved && (!removedNext.has(row) || row.isConnected)) ||
          addedUsers.size !== Number(rowRemoved) || candidate.parentElement !== transcript ||
          users.at(-1) !== candidate || users.some(node => node !== candidate && !peers.has(node)) ||
          !id || existingIds.has(id) || sendingState(candidate) !== 'false') return true;
      row = candidate;
      rowId = id;
      awaitingAck = false;
      acknowledged = true;
    }
    return records.some(({target, attributeName, oldValue, nextSibling, addedNodes, removedNodes}) => {
      if (target === row && (attributeName === 'data-message-role' || attributeName === 'data-message-item')) return true;
      if (!transcript.contains(target)) return false;
      if (target === transcript ? beforeOrAtRow(nextSibling) : before(target)) return false;
      if (attributeName === 'data-message-role' && (oldValue === 'user' || target.matches(user))) return true;
      return [...addedNodes, ...removedNodes].some(node => node !== row && node !== previousRow &&
        node.nodeType === 1 && (node.matches(user) || node.querySelector(user)));
    });
  }
  function answer() {
    if (!pane.contains(transcript) || !row.isConnected || row.parentElement !== transcript || !visible(row) || !row.matches(user) ||
        msgId(row) !== rowId || !matchesUser(row, question) ||
        (awaitingAck && sendingState(row) !== 'false')) return null;
    const nodes = [];
    for (const node of transcript.querySelectorAll(item)) {
      if (node === row || row.contains(node) || before(node)) continue;
      if (existing.has(node) || existingIds.has(msgId(node)) || node.dataset.messageRole === 'user') return null;
      if (node.dataset.messageRole === 'assistant' && visible(node)) nodes.push(node);
    }
    const texts = nodes.map(node => node.innerText.trim()).filter(Boolean);
    if (!texts.length || texts.some(text => /^Thinking(?:\s*(?:\.{3}|…))?$/i.test(text))) return null;
    return {text: texts.join('\n\n'), nodes};
  }
  return {row: () => row, invalidated, answer};
}'''


# The existing DOM contract exposes roles, not a verified stable message ID. For late
# reads keep the actual optimistic user node from this composer's Enter event. Never
# relocate it by text or by index, even if the same chat remounts with identical HTML.
ARM_LATE_REPLY = r'''(editor, {slot, token, path, question, priorUsers, ttlMs, stop, approval}) => {
  const followTurn = ''' + FOLLOW_TURN + r''';
  const onSideChat = () => location.origin === 'https://muse.ai' && location.pathname.replace(/\/$/, '') === path;
  if (!onSideChat()) return;
  const key = Symbol.for(slot);
  window[key]?.clear();
  const exact = text => text.replace(/\r\n?/g, '\n');
  const draft = () => exact(editor.value ?? editor.innerText);
  const item = '[data-message-item]';
  const user = `${item}[data-message-role="user"]`;
  const users = root => Array.from(root.querySelectorAll(user));
  if (draft() !== question) return;
  const prior = users(document);
  if (prior.length !== priorUsers) return;
  const existing = new Set(document.querySelectorAll(item));
  const composer = editor.closest('[data-hatch-composer-root]');
  const visible = node => node.getClientRects().length && node.checkVisibility({visibilityProperty: true, opacityProperty: true});
  const controls = `${stop}, ${approval}`;
  const running = () => Array.from(pane.querySelectorAll(controls)).some(visible);
  const identityAttrs = ['data-message-item', 'data-message-role', 'data-message-id'];
  const state = { token, clear, read, confirmed: false };
  let row, pane, follow, snapshot, endKeyTask, enter;
  const observer = new MutationObserver(records => {
    if (!onSideChat()) return clear();
    if (!row) return capture();
    if (follow.invalidated(records)) return clear();
    if (snapshot && (running() || records.some(({target}) => follow.row().parentElement.contains(target)))) snapshot = null;
  });
  const expiry = setTimeout(clear, ttlMs);
  let keyDeadline = setTimeout(clear, 4000);
  window[key] = state;
  window.addEventListener('pagehide', clear);
  window.navigation?.addEventListener('currententrychange', clear);
  document.addEventListener('keydown', start, true);

  function clear() {
    observer.disconnect();
    document.removeEventListener('keydown', start, true);
    window.removeEventListener('pagehide', clear);
    window.navigation?.removeEventListener('currententrychange', clear);
    clearTimeout(expiry);
    clearTimeout(keyDeadline);
    clearTimeout(endKeyTask);
    if (window[key] === state) delete window[key];
  }
  function start(event) {
    if (!event.isTrusted || event.key !== 'Enter' || event.isComposing || event.repeat ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !editor.contains(event.target)) return;
    document.removeEventListener('keydown', start, true);
    clearTimeout(keyDeadline);
    if (!onSideChat() || draft() !== question || !sameNodes(users(document), prior)) return clear();
    enter = event;
    keyDeadline = setTimeout(() => { if (!state.confirmed) clear(); }, 4000);
    observer.observe(document.body, {childList: true, subtree: true, characterData: true,
      attributes: true, attributeOldValue: true, attributeFilter: [...identityAttrs, 'class', 'style', 'hidden', 'aria-hidden']});
    // Only an optimistic append during this trusted Enter dispatch is attributable.
    // A later identical message could have come from another client.
    endKeyTask = setTimeout(() => { enter = null; if (!row) clear(); }, 0);
  }
  function sameNodes(actual, expected) {
    return actual.length === expected.length && expected.every((node, i) => node === actual[i]);
  }
  function findPrompt(candidate) {
    const exactText = node => visible(node) && exact(node.textContent) === question;
    if (exactText(candidate)) return candidate;
    // Match the same kinds of visible text nodes as the normal delivery detector,
    // but without collapsing whitespace or accepting action/sender labels.
    const parts = [...candidate.querySelectorAll('p, span, div')].filter(node =>
      !node.closest('button, [role="button"], [data-message-actions], [data-message-sender]') && exactText(node));
    const leaves = parts.filter(node => !parts.some(other => other !== node && node.contains(other)));
    return leaves.length === 1 ? leaves[0] : null;
  }
  function capture() {
    if (!enter?.eventPhase || !editor.isConnected || draft() !== '') return;
    const current = users(document);
    const candidate = current.at(-1);
    if (current.length !== prior.length + 1 || !sameNodes(current.slice(0, -1), prior) ||
        existing.has(candidate) || !visible(candidate)) return;
    const body = findPrompt(candidate);
    if (!body) return;
    pane = composer?.parentElement;
    while (pane && !pane.querySelector(item)) pane = pane.parentElement;
    if (!pane || pane === document.body || !pane.contains(candidate) ||
        pane.querySelectorAll('[data-hatch-composer-root]').length !== 1) return clear();
    row = state.row = candidate;
    follow = followTurn(row, existing, question, pane);
  }
  function read() {
    if (!state.confirmed || !onSideChat() || !pane.contains(follow.row())) return null;
    const current = !running() && follow.answer();
    if (!current) { snapshot = null; return null; }
    const {text, nodes} = current;
    const now = performance.now();
    if (snapshot?.text !== text || !sameNodes(nodes, snapshot.nodes)) {
      snapshot = {text, nodes, since: now};
      return null;
    }
    return now - snapshot.since >= 1400 ? text : null;
  }
}'''


def thread_url(url):
    parsed = urlsplit(url)
    if parsed.scheme != 'https' or parsed.netloc != 'muse.ai' or not THREAD_PATH.fullmatch(parsed.path):
        raise ValueError('Open a dedicated Muse side chat, not Main chat.')
    return f'https://muse.ai{parsed.path.rstrip("/")}'


class BrowserMuse:
    def __init__(self, page, url, report=None):
        self.page = page
        self.url = thread_url(url)
        self.report = report or (lambda _status: None)
        self.follow_up_attempted = False
        self.late_slot = secrets.token_hex(16)

    async def recover_turn(self, token):
        try:
            if thread_url(self.page.url) != self.url:
                return None
            return await self.page.evaluate('''({slot, token, path}) => {
              if (location.origin !== 'https://muse.ai' || location.pathname.replace(/\\/$/, '') !== path) return null;
              const capture = window[Symbol.for(slot)];
              return capture?.token === token ? capture.read() : null;
            }''', {'slot': self.late_slot, 'token': token, 'path': urlsplit(self.url).path})
        except (BrowserError, ValueError):
            return None

    async def follow_up(self, question):
        if self.follow_up_attempted or question not in PREVIOUS_QUESTION:
            raise NotReady
        prior_question = PREVIOUS_QUESTION[question]
        previous = await self.read_reply(prior_question)
        if not re.search(EXPECTED_REPLY[prior_question], previous, re.I):
            self.report('Muse: not sent (the test answer in this side chat does not match).')
            raise NotReady
        self.follow_up_attempted = True
        return await self(question)

    async def read_reply(self, question):
        """Read the existing last turn in the selected side chat. Never use the composer."""
        result = await self.page.evaluate('''({ question, path, stop, approval }) => {
          const matchesUser = ''' + MATCH_USER + ''';
          const visible = selector => Array.from(document.querySelectorAll(selector))
            .some(node => node.getClientRects().length > 0);
          if (location.origin !== 'https://muse.ai' || location.pathname.replace(/\\/$/, '') !== path ||
              visible(stop) || visible(approval)) return {status: 'not_ready'};
          const rows = Array.from(document.querySelectorAll('[data-message-item]'))
            .filter(row => row.getClientRects().length);
          const i = rows.findLastIndex(row => row.dataset.messageRole === 'user');
          if (i < 0 || !matchesUser(rows[i], question)) return {status: 'question_not_detected'};
          const answer = rows.slice(i + 1).filter(row => row.dataset.messageRole === 'assistant')
            .map(row => row.innerText.trim()).filter(Boolean).join('\\n\\n');
          return answer ? {status: 'answer', answer} : {status: 'reply_not_detected'};
        }''', {'question': question, 'path': urlsplit(self.url).path, 'stop': STOP, 'approval': APPROVAL})
        self.report(f"Muse read-only: {result['status']} (nothing submitted).")
        if result['status'] != 'answer':
            raise NotReady
        return result['answer'].replace('\x00', '')

    async def __call__(self, question):
        return await self.send_with_progress(question, None)

    async def send_with_progress(self, question, progress, *, reply_timeout_ms=35000, on_delivery=None):
        self.report('Muse: the bridge reached the selected side chat.')

        async def visible(selector):
            return await self.page.locator(selector).filter(visible=True).count() > 0

        try:
            if thread_url(self.page.url) != self.url or await visible(STOP) or await visible(APPROVAL):
                raise NotReady
            editor = self.page.locator(EDITOR).filter(visible=True)
            if await editor.count() != 1 or not await editor.is_editable(timeout=1500):
                raise NotReady
        except (NotReady, ValueError, BrowserError):
            self.report('Muse: not sent (chat changed, composer not ready, or approval pending).')
            raise NotReady from None

        before = None
        try:
            before = await editor.evaluate_handle('''editor => {
              if ((editor.value ?? editor.innerText).trim()) return null;
              const existing = new Set(document.querySelectorAll('[data-message-item]'));
              const users = [...existing].filter(row => row.dataset.messageRole === 'user').length;
              return {existing, users, composer: editor.closest('[data-hatch-composer-root]')};
            }''')
            prior_users = await before.evaluate('before => before?.users ?? null')
            if prior_users is None:
                self.report('Muse: not sent (the composer already contains a draft).')
                raise NotReady
            await editor.fill(question, timeout=2500)
            path = urlsplit(self.url).path
            token = None
            if on_delivery is not None:
                token = secrets.token_hex(16)
                try:
                    await editor.evaluate(ARM_LATE_REPLY, {
                        'slot': self.late_slot, 'token': token, 'path': path, 'question': question,
                        'priorUsers': prior_users, 'ttlMs': TURN_TTL_SECONDS * 1000, 'stop': STOP, 'approval': APPROVAL,
                    }, timeout=500)
                except BrowserError:
                    token = None  # Late recovery is optional; don't reattempt a send for it.
            if thread_url(self.page.url) != self.url:
                self.report('Muse: not sent (the side chat changed before submission).')
                raise NotReady
            await editor.press('Enter', timeout=2500)
            self.report('Muse: pressed Enter in Chrome; waiting to confirm the question and reply.')
            observe_turn = '''({ question, path, stop, approval, before, reportProgress, replyTimeoutMs, slot, token }) => {
              const matchesUser = ''' + MATCH_USER + ''';
              const followTurn = ''' + FOLLOW_TURN + ''';
              const active = (root, selector) => Array.from(root.querySelectorAll(selector))
                .some(node => node.getClientRects().length > 0);
              let last = null;
              let changed = performance.now();
              let row, pane, follow;
              let replying = false;
              let finished = false;
              // A private JSHandle pulls these events. No page-global callback or Python binding.
              const events = [];
              let receive;
              const next = () => events.length ? events.shift() : new Promise(resolve => { receive = resolve; });
              function publish(event) {
                if (!receive) return void events.push(event);
                const resolve = receive;
                receive = undefined;
                resolve(event);
              }
              function finish(status, answer = null) {
                if (finished) return;
                finished = true;
                observer.disconnect();
                clearTimeout(deadline);
                clearInterval(check);
                window.removeEventListener('pagehide', leave);
                window.navigation?.removeEventListener('currententrychange', update);
                const capture = token && window[Symbol.for(slot)];
                if (capture?.token === token && (!capture.confirmed || !['reply_timeout', 'approval'].includes(status))) {
                  capture.clear();
                }
                publish({status, answer});
              }
              function leave() { finish('chat_changed'); }
              function update() {
                if (finished) return;
                if (location.origin !== 'https://muse.ai' || location.pathname.replace(/\\/$/, '') !== path) return leave();
                if (!row) {
                  if (active(document, approval)) return finish('approval');
                  const users = [...document.querySelectorAll('[data-message-item][data-message-role="user"]')];
                  const candidate = users.at(-1);
                  if (users.length > before.users + 1) return finish('extra_turn');
                  if (users.length !== before.users + 1 || before.existing.has(candidate) || !matchesUser(candidate, question)) return;
                  pane = before.composer?.parentElement;
                  while (pane && !pane.contains(candidate)) pane = pane.parentElement;
                  if (!pane || pane === document.body || pane === document.documentElement ||
                      pane.querySelectorAll('[data-hatch-composer-root]').length !== 1) return;
                  row = candidate;
                  follow = followTurn(row, before.existing, question, pane);
                  if (reportProgress) {
                    const capture = token && window[Symbol.for(slot)];
                    const confirmed = capture?.token === token && capture.row === row;
                    if (confirmed) capture.confirmed = true;
                    publish({stage: 'delivered', delivery: confirmed ? token : null});
                  }
                }
                if (!pane.isConnected) return finish('turn_changed');
                if (active(pane, approval)) return finish('approval');
                const current = follow.answer();
                if (current && !replying && reportProgress) {
                  replying = true;
                  publish({stage: 'replying'});
                }
                if (!current || active(pane, stop)) { last = null; return; }
                const now = performance.now();
                if (!last || current.text !== last.text || current.nodes.length !== last.nodes.length ||
                    current.nodes.some((node, i) => node !== last.nodes[i])) {
                  last = current;
                  changed = now;
                } else if (now - changed >= 1400) return finish('answer', current.text);
              }
              const observer = new MutationObserver(records => {
                if (follow?.invalidated(records)) return finish('turn_changed');
                update();
              });
              const deadline = setTimeout(() => finish(row ? 'reply_timeout' : 'question_not_detected'), replyTimeoutMs);
              // Style/animation visibility can change without a DOM mutation.
              const check = setInterval(update, 200);
              window.addEventListener('pagehide', leave);
              window.navigation?.addEventListener('currententrychange', update);
              observer.observe(document.body, {childList: true, subtree: true, characterData: true,
                attributes: true, attributeOldValue: true});
              update();
              return reportProgress ? {next} : next();
            }'''
            params = {'question': question, 'path': path, 'stop': STOP,
                      'approval': APPROVAL, 'before': before, 'reportProgress': progress is not None,
                      'replyTimeoutMs': reply_timeout_ms, 'slot': self.late_slot, 'token': token}
            if progress is None:
                result = await self.page.evaluate(observe_turn, params)
            else:
                events = await self.page.evaluate_handle(observe_turn, params)
                try:
                    while True:
                        result = await events.evaluate('events => events.next()')
                        if 'stage' not in result:
                            break
                        progress(result['stage'])
                        if on_delivery is not None and result.get('delivery'):
                            on_delivery(result['delivery'])
                finally:
                    await events.dispose()
        except (BrowserTimeout, BrowserError, ValueError):
            # The key could have been pressed. Do not try another send.
            self.report('Muse: Chrome could not finish the turn; delivery is unconfirmed.')
            raise DeliveryUnconfirmed('browser_interrupted') from None
        finally:
            if before is not None:
                await before.dispose()
        status = result['status']
        self.report({
            'approval': 'Muse: an approval appeared; no action was approved.',
            'reply_timeout': 'Muse: the question appeared, but no complete reply was detected.',
            'turn_changed': 'Muse: the delivered turn changed; no ambiguous reply was forwarded.',
            'question_not_detected': 'Muse: could not match the submitted question on the page.',
            'chat_changed': 'Muse: Chrome left the selected side chat after submission.',
            'extra_turn': 'Muse: more than one new user turn appeared; no reply was forwarded.',
            'answer': 'Muse: matched the new question and its completed reply.',
        }[status])
        if status in ('reply_timeout', 'question_not_detected', 'approval'):
            raise NoReply
        if status != 'answer':
            raise DeliveryUnconfirmed(status)
        return result['answer'].replace('\x00', '')


@asynccontextmanager
async def open_side_chat(profile, *, recover=False, follow_up=None, chromium=None):
    profile = profile.expanduser()
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    async with async_playwright() as playwright:
        options = {'executable_path': chromium, 'chromium_sandbox': True} if chromium else {'channel': 'chrome'}
        context = await playwright.chromium.launch_persistent_context(str(profile), headless=False, **options)
        try:
            page = context.pages[0] if context.pages else await context.new_page()
            await page.goto('https://muse.ai/', wait_until='domcontentloaded', timeout=30000)
            if recover:
                print('Open the same Muse side chat with the existing answer. This run will not send anything.', flush=True)
            elif follow_up:
                print('Open the same Muse side chat with the previous test answer.', flush=True)
                print(f'Pressing Enter authorizes one follow-up only: {follow_up}', flush=True)
            else:
                print('Sign in in this Chrome window and create a dedicated Muse side chat.', flush=True)
            await asyncio.to_thread(input, 'Leave that side chat open, then press Enter here: ')
            try:
                url = thread_url(page.url)
                selector = '[data-message-item]' if recover else EDITOR
                await page.locator(selector).filter(visible=True).first.wait_for(timeout=5000)
            except (ValueError, BrowserError):
                raise SystemExit('Chrome is not on a ready Muse side chat. No message sent.') from None
            yield BrowserMuse(page, url, report=lambda status: print(status, flush=True))
        finally:
            await context.close()


async def serve(args, key):
    async with open_side_chat(args.profile) as muse:
        runner = web.AppRunner(make_app(key, muse), access_log=None)
        await runner.setup()
        try:
            site = web.TCPSite(runner, '127.0.0.1', args.port)
            await site.start()
            print(f'Relay ready on 127.0.0.1:{args.port}. Keep the Muse side chat open.', flush=True)
            await muse.page.wait_for_event('close', timeout=0)
        finally:
            await runner.cleanup()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=8766)
    parser.add_argument('--profile', type=Path, default=Path.home() / '.local/share/muse-wrist/chrome')
    args = parser.parse_args()
    key = os.environ.get('MUSE_WRIST_KEY', '')
    if not re.fullmatch(r'[0-9a-fA-F]{64}', key):
        parser.error('Set MUSE_WRIST_KEY to a private 64-character hex value.')
    try:
        asyncio.run(serve(args, key))
    except KeyboardInterrupt:
        pass
    except BrowserError:
        raise SystemExit('Chrome closed or failed to start. No message was retried.') from None


if __name__ == '__main__':
    main()
