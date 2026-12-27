"""Synthetic aiohttp relay regression tests. No browser, credentials, or Muse calls."""
import asyncio
import unittest
from unittest.mock import patch

from aiohttp import ClientTimeout, web
from aiohttp.test_utils import TestClient, TestServer

import server
from browser import BrowserMuse, EDITOR

KEY = 'synthetic-key'
AUTH = {'Authorization': f'Bearer {KEY}'}
IDS = [f'{i:032x}' for i in range(1, 5)]


class Muse:
    def __init__(self, outcomes=(), *, hold=False):
        self.outcomes = list(outcomes)
        self.calls = []
        self.submissions = 0
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.finished = asyncio.Event()
        self.cancelled = asyncio.Event()
        if not hold:
            self.release.set()

    async def __call__(self, question):
        return await self.send_with_progress(question, None)

    async def send_with_progress(self, question, progress, *, reply_timeout_ms=35000):
        self.calls.append((question, reply_timeout_ms))
        outcome = self.outcomes.pop(0) if self.outcomes else 'synthetic answer'
        try:
            if outcome is server.NotReady:
                raise outcome
            self.submissions += 1
            if progress:
                progress('delivered')
            self.started.set()
            await self.release.wait()
            if isinstance(outcome, type) and issubclass(outcome, Exception):
                raise outcome
            if progress:
                progress('replying')
            return outcome
        except asyncio.CancelledError:
            self.cancelled.set()
            raise
        finally:
            if not self.outcomes:
                self.finished.set()


class RelayTest(unittest.IsolatedAsyncioTestCase):
    async def client(self, muse, *, private=False, middleware=None):
        app = server.make_app(KEY, muse, private_port=private)
        if middleware:
            app.middlewares.append(middleware)
        client = TestClient(TestServer(app, handler_cancellation=True))
        await client.start_server()
        self.addAsyncCleanup(client.close)
        return client

    async def turn(self, client, method, rid=IDS[0], *, headers=AUTH, status=200, **kwargs):
        async with client.request(method, f'/turn/{rid}', headers=headers, **kwargs) as response:
            self.assertEqual(status, response.status)
            self.assertEqual('no-store', response.headers['Cache-Control'])
            return await response.json()

    async def submit(self, client, ticket, rid=IDS[0], *, question='synthetic question', status=202, **kwargs):
        return await self.turn(client, 'POST', rid, status=status, json={'ticket': ticket, 'question': question}, **kwargs)

    async def test_auth_modes_and_validation(self):
        for private in True, False:
            muse = Muse()
            client = await self.client(muse, private=private)
            headers = {'X-Muse-Wrist-Key': KEY} if private else AUTH
            wrong = AUTH if private else {'X-Muse-Wrist-Key': KEY}
            for method in 'GET', 'POST':
                await self.turn(client, method, headers=wrong, status=401)
                await self.turn(client, method, 'A' * 32, headers=headers, status=400)
            info = await self.turn(client, 'GET', headers=headers)
            self.assertEqual({'ticket', 'stage', 'accepted', 'result'}, set(info))
            for ticket in None, 17, 'not-a-ticket', 'a' * 32 + '.nan', 'a' * 32 + '.1e5':
                await self.submit(client, ticket, headers=headers, status=400)
            await self.submit(client, info['ticket'], headers=headers, question='\x00', status=400)
            await self.submit(client, info['ticket'], headers=headers, question='x' * 5000, status=413)
            self.assertEqual([], muse.calls)

    async def test_duplicate_before_and_after_completion_and_shared_lock(self):
        muse = Muse(hold=True)
        client = await self.client(muse)
        initial = await self.turn(client, 'GET')
        self.assertEqual(('pending', False, None), (initial['stage'], initial['accepted'], initial['result']))
        ticket = initial['ticket']
        acks = await asyncio.gather(*(self.submit(client, ticket) for _ in range(5)))
        self.assertEqual([{'accepted': True}] * 5, acks)
        await asyncio.wait_for(muse.started.wait(), 1)
        self.assertEqual({'ticket': ticket, 'stage': 'delivered', 'accepted': True, 'result': None}, await self.turn(client, 'GET'))
        await self.submit(client, ticket, question='modified question', status=409)
        epoch, seconds = ticket.split('.')
        await self.submit(client, f'{epoch}.{int(seconds) - 1}', status=409)
        other = (await self.turn(client, 'GET', IDS[1]))['ticket']
        await self.submit(client, other, IDS[1], status=429)
        async with client.post('/ask', headers=AUTH, json={'question': 'other synthetic question'}) as response:
            self.assertEqual(429, response.status)
        muse.release.set()
        await asyncio.wait_for(muse.finished.wait(), 1)
        self.assertEqual({'ticket': ticket, 'stage': 'replying', 'accepted': True,
                          'result': {'status': 200, 'answer': 'synthetic answer'}}, await self.turn(client, 'GET'))
        await self.submit(client, ticket)
        self.assertEqual([('synthetic question', 65000)], muse.calls)
        self.assertEqual(1, muse.submissions)

    async def test_post_timeout_lost_ack_does_not_cancel_the_job(self):
        committed = asyncio.Event()
        handler_exited = asyncio.Event()
        hold_ack = asyncio.Event()

        @web.middleware
        async def drop_first_ack(request, handler):
            response = await handler(request)
            if request.method == 'POST' and response.status == 202 and not committed.is_set():
                committed.set()
                try:
                    await hold_ack.wait()
                finally:
                    handler_exited.set()
            return response

        muse = Muse(hold=True)
        client = await self.client(muse, middleware=drop_first_ack)
        ticket = (await self.turn(client, 'GET'))['ticket']
        with self.assertRaises(TimeoutError):
            await self.submit(client, ticket, timeout=ClientTimeout(total=.1))
        self.assertTrue(committed.is_set())
        await asyncio.wait_for(handler_exited.wait(), 1)
        self.assertFalse(muse.cancelled.is_set())
        self.assertTrue((await self.turn(client, 'GET'))['accepted'])
        await self.submit(client, ticket)
        muse.release.set()
        await asyncio.wait_for(muse.finished.wait(), 1)
        self.assertEqual(200, (await self.turn(client, 'GET'))['result']['status'])
        self.assertEqual(1, muse.submissions)

    async def test_restart_and_expiry(self):
        clock = [1000]
        with patch.object(server, 'monotonic', lambda: clock[0]):
            muse = Muse()
            client = await self.client(muse)
            ticket = (await self.turn(client, 'GET'))['ticket']
            clock[0] = 1100
            await self.submit(client, ticket)
            await asyncio.wait_for(muse.finished.wait(), 1)
            clock[0] = 1179
            self.assertEqual(ticket, (await self.turn(client, 'GET'))['ticket'])
            await self.submit(client, ticket)
            restarted_muse = Muse()
            restarted = await self.client(restarted_muse)
            self.assertNotEqual(ticket.split('.')[0], (await self.turn(restarted, 'GET'))['ticket'].split('.')[0])
            await self.submit(restarted, ticket, status=409)
            clock[0] = 1180
            await self.submit(client, ticket, status=409)
            self.assertFalse((await self.turn(client, 'GET'))['accepted'])
            self.assertEqual(1, muse.submissions)
            self.assertEqual([], restarted_muse.calls)

    async def test_capacity_does_not_evict_valid_result(self):
        with patch.object(server, 'TURN_CAPACITY', 1):
            muse = Muse()
            client = await self.client(muse)
            first = (await self.turn(client, 'GET'))['ticket']
            await self.submit(client, first)
            await asyncio.wait_for(muse.finished.wait(), 1)
            second = (await self.turn(client, 'GET', IDS[1]))['ticket']
            await self.submit(client, second, IDS[1], status=429)
            self.assertEqual(200, (await self.turn(client, 'GET'))['result']['status'])
            await self.submit(client, first)
            self.assertEqual(1, muse.submissions)

    async def test_retry_only_pre_enter_and_cache_failures(self):
        with patch.object(server, 'TURN_RETRY_SECONDS', 0):
            for outcomes, attempts, submissions, result in (
                ([server.NotReady, server.NoReply], 2, 1, {'status': 504, 'error': 'no_reply'}),
                ([server.NoReply], 1, 1, {'status': 504, 'error': 'no_reply'}),
                ([RuntimeError], 1, 1, {'status': 502, 'error': 'delivery_unconfirmed'}),
                ([server.NotReady, server.NotReady], 2, 0, {'status': 503, 'error': 'not_sent'}),
            ):
                with self.subTest(outcomes=outcomes):
                    muse = Muse(outcomes)
                    client = await self.client(muse)
                    ticket = (await self.turn(client, 'GET'))['ticket']
                    await self.submit(client, ticket)
                    await asyncio.wait_for(muse.finished.wait(), 1)
                    self.assertEqual(result, (await self.turn(client, 'GET'))['result'])
                    await self.submit(client, ticket)
                    self.assertEqual(attempts, len(muse.calls))
                    self.assertEqual(submissions, muse.submissions)

    async def test_job_timeout_does_not_resend(self):
        with patch.object(server, 'TURN_JOB_SECONDS', .05):
            muse = Muse(hold=True)
            client = await self.client(muse)
            ticket = (await self.turn(client, 'GET'))['ticket']
            await self.submit(client, ticket)
            await asyncio.wait_for(muse.cancelled.wait(), 1)
            self.assertEqual({'status': 504, 'error': 'no_reply'}, (await self.turn(client, 'GET'))['result'])
            await self.submit(client, ticket)
            self.assertEqual(1, muse.submissions)

    async def test_cleanup_cancels_and_joins_job(self):
        muse = Muse(hold=True)
        client = await self.client(muse)
        ticket = (await self.turn(client, 'GET'))['ticket']
        await self.submit(client, ticket)
        await asyncio.wait_for(muse.started.wait(), 1)
        await client.close()
        self.assertTrue(muse.cancelled.is_set())
        self.assertTrue(muse.finished.is_set())

    async def test_legacy_status_ask_and_reverse_lock(self):
        muse = Muse(hold=True)
        client = await self.client(muse)
        target = (await self.turn(client, 'GET', IDS[1]))['ticket']
        async with client.get(f'/status/{IDS[0]}', headers=AUTH) as response:
            self.assertEqual({'stage': 'pending'}, await response.json())
        legacy = asyncio.create_task(client.post('/ask', headers=AUTH, json={'question': ' legacy ', 'request_id': IDS[0]}))
        try:
            await asyncio.wait_for(muse.started.wait(), 1)
            async with client.get(f'/status/{IDS[0]}', headers=AUTH) as response:
                self.assertEqual('no-store', response.headers['Cache-Control'])
                self.assertEqual({'stage': 'delivered'}, await response.json())
            await self.submit(client, target, IDS[1], status=429)
        finally:
            muse.release.set()
            async with await legacy as response:
                self.assertEqual(200, response.status)
                self.assertEqual({'answer': 'synthetic answer'}, await response.json())
        self.assertEqual([('legacy', 35000)], muse.calls)

    async def test_browser_observer_parameters_without_browser(self):
        url = 'https://muse.ai/thread/00000000-0000-0000-0000-000000000001'

        class Editor:
            def __init__(self, is_editor):
                self.is_editor = is_editor

            def filter(self, **_kwargs):
                return self

            async def count(self):
                return int(self.is_editor)

            async def is_editable(self, **_kwargs):
                return True

            async def evaluate_handle(self, _script):
                return Before()

            async def fill(self, *_args, **_kwargs):
                pass

            async def press(self, *_args, **_kwargs):
                page.enters += 1

        class Before:
            async def evaluate(self, _script):
                return 0

            async def dispose(self):
                page.before_disposed += 1

        class Page:
            enters = 0
            before_disposed = 0

            def __init__(self):
                self.url = url
                self.params = []
                self.disposed = False

            def locator(self, selector):
                return Editor(selector == EDITOR)

            async def evaluate(self, script, params):
                self.params.append(params['replyTimeoutMs'])
                assert "'question_not_detected'), replyTimeoutMs)" in script
                return {'status': 'answer', 'answer': 'synthetic browser answer'}

            async def evaluate_handle(self, script, params):
                await self.evaluate(script, params)
                return Handle()

        class Handle:
            async def evaluate(self, _script):
                return {'status': 'answer', 'answer': 'synthetic browser answer'}

            async def dispose(self):
                page.disposed = True

        page = Page()
        muse = BrowserMuse(page, url)
        self.assertEqual('synthetic browser answer', await muse('synthetic question'))
        self.assertEqual('synthetic browser answer', await muse.send_with_progress('synthetic question', lambda _: None, reply_timeout_ms=65000))
        self.assertEqual([35000, 65000], page.params)
        self.assertEqual(2, page.enters)
        self.assertTrue(page.disposed)
        self.assertEqual(2, page.before_disposed)


if __name__ == '__main__':
    unittest.main()
