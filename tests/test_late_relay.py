"""Isolated v0.3.11 relay regressions: synthetic browser DOM and loopback HTTP only."""
import asyncio
import os
import unittest
from unittest.mock import patch

from aiohttp.test_utils import TestClient, TestServer
from playwright.async_api import async_playwright

from browser import BrowserMuse
import server

URL = 'https://muse.ai/thread/00000000-0000-0000-0000-000000000001'
OTHER = 'https://muse.ai/thread/00000000-0000-0000-0000-000000000002'
KEY = 'fixture-only'
AUTH = {'Authorization': f'Bearer {KEY}'}
A, B = 'a' * 32, 'b' * 32
QUESTION = 'Same exact question?'
TIMEOUT = {'status': 504, 'error': 'no_reply'}

HTML = '''<!doctype html><meta charset=utf-8>
<section id="side"><main id="transcript"></main><div data-hatch-composer-root>
<textarea id="composer"></textarea><button type="button" hidden id="stop" data-testid="hatch-composer-stop-button">Stop</button>
<div data-hatch-composer-approval-stack><button hidden id="approve" type="button">Approve</button></div></div></section>
<aside id="main"></aside>
<script>
const transcript = document.querySelector('#transcript');
const composer = document.querySelector('#composer');
const stop = document.querySelector('#stop');
const approve = document.querySelector('#approve');
let enters = 0, clicks = 0, mode = 'local';
document.addEventListener('click', () => clicks++);
function message(role, text, parent = transcript) {
  const node = document.createElement('article');
  node.dataset.messageItem = '';
  node.dataset.messageRole = role;
  node.innerText = text;
  parent.append(node);
  return node;
}
composer.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  enters++;
  if (mode === 'ignore') return;
  const question = composer.value;
  composer.value = '';
  stop.hidden = false;
  if (mode === 'remote') setTimeout(() => message('user', question), 50);
  else if (mode === 'main-only') message('user', question, document.querySelector('#main'));
  else if (mode === 'text-lookalike') message('user', question.replace(' ', '  '));
  else if (mode === 'simultaneous') { message('user', question); message('user', question); }
  else if (mode === 'wrapped') {
    const row = message('user', '');
    row.innerHTML = '<span data-message-sender>You</span><div><p><span></span></p></div><button>Copy</button>';
    row.querySelector('p span').textContent = question;
  }
  else message('user', question);
});
</script>'''


class RelayFixture(unittest.IsolatedAsyncioTestCase):
    async def client_for(self, muse):
        client = TestClient(TestServer(server.make_app(KEY, muse), handler_cancellation=True))
        await client.start_server()
        self.addAsyncCleanup(client.close)
        return client

    async def request(self, method='GET', rid=A, *, status=200, headers=AUTH, client=None, **kwargs):
        if client is None:
            client = self.client
        async with client.request(method, f'/turn/{rid}', headers=headers, **kwargs) as r:
            self.assertEqual(status, r.status)
            self.assertEqual('no-store', r.headers['Cache-Control'])
            return await r.json() if method != 'HEAD' else None

    async def send(self, rid=A, question=QUESTION, client=None):
        initial = await self.request(rid=rid, client=client)
        self.assertFalse(initial['accepted'])
        self.assertIsNone(initial['result'])
        data = {'ticket': initial['ticket'], 'question': question}
        self.assertEqual({'accepted': True}, await self.request('POST', rid, status=202, json=data, client=client))
        return data

    async def await_result(self, rid=A):
        async with asyncio.timeout(3):
            while True:
                body = await self.request(rid=rid)
                if body['result']:
                    return body
                await asyncio.sleep(.02)


class BrowserFixture(RelayFixture):
    async def asyncSetUp(self):
        manager = async_playwright()
        playwright = await manager.start()
        self.addAsyncCleanup(manager.__aexit__, None, None, None)
        chrome = await playwright.chromium.launch(
            executable_path=os.environ.get('MUSE_TEST_CHROMIUM'),
            args=['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking', '--no-proxy-server'],
        )
        self.addAsyncCleanup(chrome.close)
        context = await chrome.new_context(service_workers='block', offline=True)
        self.addAsyncCleanup(context.close)
        self.allowed = {URL, OTHER}

        async def route(request):
            if request.request.url in self.allowed:
                await request.fulfill(content_type='text/html', body=HTML)
            else:
                await request.abort()

        await context.route('**/*', route)
        self.page = await context.new_page()
        await self.page.goto(URL)
        self.muse = BrowserMuse(self.page, URL)
        self.client = await self.client_for(self.muse)
        d = patch.object(server, 'TURN_REPLY_MS', 200)
        d.start()
        self.addCleanup(d.stop)

    async def evaluate(self, code, arg=None):
        return await self.page.evaluate(code, arg)

    async def time_out(self, *, expected_stage='delivered'):
        data = await self.send()
        body = await self.await_result()
        self.assertEqual((data['ticket'], expected_stage, True, TIMEOUT),
                         (body['ticket'], body['stage'], body['accepted'], body['result']))
        return data

    async def counts(self, enters=1):
        self.assertEqual([enters, 0], await self.evaluate('() => [enters, clicks]'))

    async def assert_stays_timed_out(self):
        self.assertEqual(TIMEOUT, (await self.request())['result'])
        await asyncio.sleep(1.45)
        self.assertEqual(TIMEOUT, (await self.request())['result'])
        await self.counts()

    async def captured(self):
        return await self.evaluate('slot => Boolean(window[Symbol.for(slot)])', self.muse.late_slot)

    async def test_exact_turn_recovers_only_stable_final_from_side_chat(self):
        await self.evaluate('''q => {
            mode = 'wrapped';
            message('user', q);
            message('assistant', 'OLD ANSWER');
        }''', QUESTION)
        data = await self.time_out()
        self.assertTrue(await self.captured())
        await self.evaluate('''() => {
            window.output = message('assistant', 'Partial');
            message('assistant', 'MAIN ANSWER', document.querySelector('#main'));
        }''')
        self.assertEqual(TIMEOUT, (await self.request())['result'])
        await self.evaluate('''() => { stop.hidden = true; approve.hidden = false; output.innerText = 'Thinking…'; }''')
        self.assertEqual(TIMEOUT, (await self.request())['result'])
        await self.evaluate('''() => { approve.hidden = true; }''')
        self.assertEqual(TIMEOUT, (await self.request())['result'])
        await self.evaluate('''() => { output.innerText = 'First draft'; }''')
        self.assertEqual(TIMEOUT, (await self.request())['result'])
        await asyncio.sleep(.75)
        await self.evaluate('''() => { output.innerText = 'Final side-chat answer'; }''')
        await asyncio.sleep(.7)
        self.assertEqual(TIMEOUT, (await self.request())['result'])
        await asyncio.sleep(1.45)
        final = await self.request()
        self.assertEqual({'ticket': data['ticket'], 'stage': 'replying', 'accepted': True,
                          'result': {'status': 200, 'answer': 'Final side-chat answer'}}, final)
        await self.evaluate('''() => { transcript.replaceChildren(); }''')
        self.assertEqual(final, await self.request())
        await self.request('POST', status=202, json=data)
        await self.counts()

    async def test_same_text_added_then_removed_does_not_inherit_another_users_answer(self):
        await self.time_out()
        await self.evaluate('''q => {
            const other = message('user', q);
            message('assistant', 'not our answer');
            other.remove();
            stop.hidden = true;
        }''', QUESTION)
        await self.assert_stays_timed_out()

    async def test_identical_remount_is_not_our_turn_even_with_same_id(self):
        await self.time_out()
        await self.evaluate('''() => {
            const row = transcript.firstElementChild;
            row.dataset.messageId = 'fixture-unverified-id';
            row.replaceWith(row.cloneNode(true));
            message('assistant', 'replacement answer');
            stop.hidden = true;
        }''')
        await self.assert_stays_timed_out()

    async def test_navigation_to_main_and_back_invalidates_capture(self):
        await self.time_out()
        await self.evaluate('''() => {
            message('assistant', 'Would otherwise recover');
            stop.hidden = true;
        }''')
        self.assertEqual(TIMEOUT, (await self.request())['result'])
        await self.evaluate('() => history.pushState({}, "", "/")')
        await self.evaluate('''() => {
            window.mainQueries = 0;
            window.realQueryAll = document.querySelectorAll;
            document.querySelectorAll = function (...args) {
                mainQueries++;
                return realQueryAll.apply(this, args);
            };
        }''')
        self.assertEqual(TIMEOUT, (await self.request())['result'])
        self.assertEqual(0, await self.evaluate('() => mainQueries'))
        await self.evaluate('''() => {
            document.querySelectorAll = realQueryAll;
            history.back();
        }''')
        await self.page.wait_for_url(URL)
        self.assertFalse(await self.captured())
        await self.assert_stays_timed_out()

    async def test_async_same_text_append_has_no_local_delivery_identity(self):
        await self.evaluate("() => { mode = 'remote'; }")
        await self.time_out()
        await self.evaluate('''() => { message('assistant', 'remote answer'); stop.hidden = true; }''')
        await self.assert_stays_timed_out()

    async def test_whitespace_normalized_lookalike_is_not_exact(self):
        await self.evaluate("() => { mode = 'text-lookalike'; }")
        await self.time_out()
        await self.evaluate('''() => { message('assistant', 'wrong answer'); stop.hidden = true; }''')
        await self.assert_stays_timed_out()

    async def test_main_pane_same_text_is_not_a_side_chat_delivery(self):
        await self.evaluate("() => { mode = 'main-only'; }")
        await self.time_out()
        await self.evaluate('''() => {
            message('assistant', 'MAIN ANSWER', document.querySelector('#main'));
            stop.hidden = true;
        }''')
        await self.assert_stays_timed_out()

    async def test_only_pending_without_a_new_user_never_recovers(self):
        await self.evaluate('''q => {
            message('user', q);
            mode = 'ignore';
        }''', QUESTION)
        await self.time_out(expected_stage='pending')
        self.assertFalse(await self.captured())
        await self.evaluate("() => { message('assistant', 'unrelated'); }")
        await self.assert_stays_timed_out()

    async def test_multiple_appends_abort_and_release_the_observer(self):
        await self.evaluate("() => { mode = 'simultaneous'; }")
        await self.send()
        self.assertEqual({'status': 502, 'error': 'delivery_unconfirmed'}, (await self.await_result())['result'])
        self.assertFalse(await self.captured())
        await self.counts()

    async def test_existing_fast_final_still_works(self):
        with patch.object(server, 'TURN_REPLY_MS', 2200):
            await self.send()
            await self.page.wait_for_selector('[data-message-role="user"]')
            await self.evaluate('''() => { message('assistant', 'Fast final'); stop.hidden = true; }''')
            self.assertEqual({'status': 200, 'answer': 'Fast final'}, (await self.await_result())['result'])
            self.assertFalse(await self.captured())
            await self.counts()


class StubMuse:
    def __init__(self):
        self.calls = []
        self.reads = []
        self.read_started = asyncio.Event()
        self.read_release = asyncio.Event()
        self.read_cancelled = asyncio.Event()
        self.next_started = asyncio.Event()
        self.next_release = asyncio.Event()
        self.confirm = True

    async def send_with_progress(self, question, progress, *, reply_timeout_ms, on_delivery):
        self.calls.append(question)
        if question == QUESTION:
            progress('delivered')
            if self.confirm:
                on_delivery('exact-token')
            raise server.NoReply
        self.next_started.set()
        await self.next_release.wait()
        return 'second result'

    async def recover_turn(self, token):
        self.reads.append(token)
        self.read_started.set()
        try:
            await self.read_release.wait()
        except asyncio.CancelledError:
            self.read_cancelled.set()
            raise
        return 'late\x00 ' + '🕐' * 1000


class RouteFixture(RelayFixture):
    async def asyncSetUp(self):
        self.muse = StubMuse()
        self.client = await self.client_for(self.muse)

    async def test_auth_unknown_head_post_no_recovery_and_terminal_cache(self):
        await self.send()
        await self.request(headers={}, status=401)
        self.assertFalse((await self.request(rid=B))['accepted'])
        await self.request('HEAD')
        self.assertEqual([], self.muse.reads)
        self.muse.read_release.set()
        first = await self.request()
        self.assertEqual(200, first['result']['status'])
        self.assertEqual(server.watch_text('late\x00 ' + '🕐' * 1000), first['result']['answer'])
        self.assertEqual(first, await self.request())
        await self.request('POST', status=202, json={'ticket': first['ticket'], 'question': QUESTION})
        self.assertEqual(['exact-token'], self.muse.reads)
        self.assertEqual([QUESTION], self.muse.calls)

    async def test_unconfirmed_504_never_reads(self):
        self.muse.confirm = False
        await self.send()
        self.assertEqual(TIMEOUT, (await self.await_result())['result'])
        self.assertEqual([], self.muse.reads)

    async def test_read_bounded_and_does_not_hold_or_release_the_send_slot(self):
        with patch.object(server, 'TURN_LATE_READ_SECONDS', .15):
            await self.send()
            pending = asyncio.create_task(self.request())
            await asyncio.wait_for(self.muse.read_started.wait(), 1)
            await self.send(B, 'second question')
            await asyncio.wait_for(self.muse.next_started.wait(), 1)
            self.assertEqual(TIMEOUT, (await self.request())['result'])
            self.assertEqual(TIMEOUT, (await pending)['result'])
            self.assertTrue(self.muse.read_cancelled.is_set())
            unused = (await self.request(rid='c' * 32))['ticket']
            await self.request('POST', 'c' * 32, status=429, json={'ticket': unused, 'question': 'third question'})
            self.muse.next_release.set()
            self.assertEqual({'status': 200, 'answer': 'second result'}, (await self.await_result(B))['result'])
            self.assertEqual(['exact-token'], self.muse.reads)
            self.assertEqual([QUESTION, 'second question'], self.muse.calls)

    async def test_relay_deadline_after_confirmation_can_recover(self):
        async def await_deadline(_question, progress, *, reply_timeout_ms, on_delivery):
            progress('delivered')
            on_delivery('exact-token')
            await asyncio.Future()

        self.muse.send_with_progress = await_deadline
        with patch.object(server, 'TURN_JOB_SECONDS', .07), patch.object(server, 'TURN_LATE_READ_SECONDS', .03):
            await self.send()
            self.assertEqual(TIMEOUT, (await self.await_result())['result'])
        self.muse.read_release.set()
        self.assertEqual(200, (await self.request())['result']['status'])

    async def test_expiry_and_restart_do_not_probe_or_return_expired_result(self):
        clock = [1000]
        with patch.object(server, 'monotonic', lambda: clock[0]):
            await self.send()
            pending = asyncio.create_task(self.request())
            await asyncio.wait_for(self.muse.read_started.wait(), 1)
            restarted = await self.client_for(self.muse)
            self.assertFalse((await self.request(client=restarted))['accepted'])
            clock[0] += server.TURN_TTL_SECONDS
            self.muse.read_release.set()
            self.assertFalse((await pending)['accepted'])
            self.assertFalse((await self.request())['accepted'])
            self.assertEqual(['exact-token'], self.muse.reads)


if __name__ == '__main__':
    unittest.main()
