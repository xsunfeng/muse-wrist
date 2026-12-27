import argparse
import asyncio
import hashlib
import hmac
import os
import re
import secrets
from itertools import count
from time import monotonic
from uuid import UUID

from aiohttp import web

REPLY_BYTES = 1536
TURN_TTL_SECONDS = 180
TURN_CAPACITY = 128
TURN_JOB_SECONDS = 72
TURN_REPLY_MS = 65000
TURN_RETRY_SECONDS = 1
TURN_LATE_READ_SECONDS = .6
REQUEST_ID = re.compile(r"[0-9a-f]{32}")
TURN_TICKET = re.compile(r"([0-9a-f]{32})\.([0-9]{1,16})")


def watch_text(text):
    text = text.replace('\x00', '')
    raw = text.encode()
    if len(raw) > REPLY_BYTES:
        return raw[: REPLY_BYTES - 3].decode('utf-8', errors='ignore').rstrip() + '…'
    return text


class NoReply(Exception):
    pass


class NotReady(Exception):
    """Not sent: the backend is not ready for a new question."""


class DeliveryUnconfirmed(RuntimeError):
    """Fixed reason code for a post-submit browser failure; never retry the send."""

    codes = {'browser_interrupted', 'turn_changed', 'chat_changed', 'extra_turn'}

    def __init__(self, code):
        super().__init__('Delivery unconfirmed')
        self.code = code if code in self.codes else 'browser_interrupted'


class GadgetCLI:
    def __init__(self, chat_id, command="musegadget"):
        self.chat_id = chat_id
        self.command = command

    async def __call__(self, question):
        process = await asyncio.create_subprocess_exec(
            self.command, "send-user-msg", "--wait", "40", "--session-id",
            self.chat_id, "-",
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(question.encode()), 44)
        except (TimeoutError, asyncio.CancelledError):
            if process.returncode is None:
                process.kill()
                await process.wait()
            raise
        if process.returncode == 3:
            raise NoReply
        if process.returncode != 0:
            raise RuntimeError
        answer = output.decode("utf-8").strip()
        if not answer:
            raise NoReply
        return answer


def make_app(key, send, *, private_port=False, checkpoint=None):
    app = web.Application(client_max_size=4096)
    turning = asyncio.Lock()
    header, expected = ('X-Muse-Wrist-Key', key) if private_port else ('Authorization', f'Bearer {key}')

    active = None
    epoch = secrets.token_hex(16)
    turns = {}
    job = None
    turn_numbers = count(1)

    def trace(turn, event):
        if checkpoint is not None:
            checkpoint(turn["number"], round((monotonic() - turn["started"]) * 1000), event)

    def busy():
        return turning.locked() or (job is not None and not job.done())

    def authorized(request):
        return hmac.compare_digest(request.headers.get(header, '').encode(), expected.encode())

    async def status(request):
        headers = {"Cache-Control": "no-store"}
        if not authorized(request):
            return web.json_response({"error": "unauthorized"}, status=401, headers=headers)
        stage = active["stage"] if active and active["id"] == request.match_info["request_id"] else "pending"
        return web.json_response({"stage": stage}, headers=headers)

    async def ask(request):
        nonlocal active
        if not authorized(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        try:
            body = await request.json()
            question = body.get("question") if isinstance(body, dict) else None
            question = question.strip() if isinstance(question, str) else ""
            if not question or len(question.encode()) > 511 or "\x00" in question:
                raise ValueError
        except (ValueError, UnicodeError):
            return web.json_response({"error": "invalid_question"}, status=400)
        request_id = body.get("request_id")
        if "request_id" in body and (not isinstance(request_id, str) or not re.fullmatch(r"[0-9a-f]{32}", request_id)):
            return web.json_response({"error": "invalid_request_id"}, status=400)
        if busy():
            return web.json_response({"error": "busy"}, status=429)
        async with turning:
            turn = {"id": request_id, "stage": "pending"} if request_id is not None else None
            active = turn

            def progress(stage):
                if turn is not None and active is turn:
                    turn["stage"] = stage

            try:
                async with asyncio.timeout(45):
                    send_with_progress = getattr(send, "send_with_progress", None) if turn is not None else None
                    if send_with_progress is None:
                        answer = await send(question)
                    else:
                        answer = await send_with_progress(question, progress)
            except NotReady:
                return web.json_response({"error": "not_sent"}, status=503)
            except (NoReply, TimeoutError):
                return web.json_response({"error": "no_reply"}, status=504)
            except (OSError, RuntimeError, UnicodeError):
                return web.json_response({"error": "delivery_unconfirmed"}, status=502)
            finally:
                active = None
        return web.json_response({"answer": watch_text(answer)}, headers={"Cache-Control": "no-store"})

    def turn_response(body, status=200):
        return web.json_response(body, status=status, headers={"Cache-Control": "no-store"})

    def prune_turns(now):
        for request_id, turn in list(turns.items()):
            if turn["result"] is not None and now >= turn["expires"]:
                del turns[request_id]

    recover_turn = getattr(send, "recover_turn", None)

    async def run_turn(turn, question):
        def progress(stage):
            turn["stage"] = stage
            trace(turn, stage)

        def confirm_delivery(token):
            if turn["stage"] == "delivered":
                turn["delivery"] = token

        async with turning:
            try:
                async with asyncio.timeout(TURN_JOB_SECONDS):
                    send_with_progress = getattr(send, "send_with_progress", None)
                    for attempt in range(2):
                        try:
                            if send_with_progress is None:
                                answer = await send(question)
                            elif recover_turn is not None:
                                answer = await send_with_progress(
                                    question, progress, reply_timeout_ms=TURN_REPLY_MS, on_delivery=confirm_delivery,
                                )
                            else:
                                answer = await send_with_progress(question, progress, reply_timeout_ms=TURN_REPLY_MS)
                            break
                        except NotReady:
                            turn.pop("delivery", None)
                            # BrowserMuse raises NotReady only before pressing Enter.
                            if attempt:
                                raise
                            await asyncio.sleep(TURN_RETRY_SECONDS)
                turn["result"] = {"status": 200, "answer": watch_text(answer)}
            except NotReady:
                turn["result"] = {"status": 503, "error": "not_sent"}
            except NoReply:
                trace(turn, 'reply_not_captured')
                turn["result"] = {"status": 504, "error": "no_reply"}
            except TimeoutError:
                trace(turn, 'job_deadline')
                turn["result"] = {"status": 504, "error": "no_reply"}
            except DeliveryUnconfirmed as error:
                trace(turn, error.code)
                if error.code == 'browser_interrupted' and turn.get('delivery'):
                    # The read-only observer may still have the exact turn. It
                    # refuses changed pages and ambiguous identity on its own.
                    turn["result"] = {"status": 504, "error": "no_reply"}
                else:
                    turn["result"] = {"status": 502, "error": "delivery_unconfirmed"}
            except Exception:
                trace(turn, 'relay_internal')
                turn["result"] = {"status": 502, "error": "delivery_unconfirmed"}
            finally:
                if turn["result"] is not None:
                    trace(turn, f'result_{turn["result"]["status"]}')
                if (turn["result"] or {}).get("status") != 504:
                    turn.pop("delivery", None)

    async def check_late_reply(turn):
        if (busy() or turn.get("checking") or "delivery" not in turn or
                (turn["result"] or {}).get("status") != 504):
            return
        # Don't reserve the send slot for a read, or queue behind a sender.
        turn["checking"] = True
        try:
            async with asyncio.timeout(TURN_LATE_READ_SECONDS):
                answer = await recover_turn(turn["delivery"])
            if answer and not busy() and monotonic() < turn["expires"]:
                turn["result"] = {"status": 200, "answer": watch_text(answer)}
                turn["stage"] = "replying"
                trace(turn, 'late_200')
                del turn["delivery"]
        except (OSError, RuntimeError, TimeoutError, UnicodeError):
            pass  # A failed read leaves the original 504 intact.
        finally:
            turn.pop("checking", None)

    async def turn_route(request):
        nonlocal job
        if not authorized(request):
            return turn_response({"error": "unauthorized"}, 401)
        request_id = request.match_info["request_id"]
        if not REQUEST_ID.fullmatch(request_id):
            return turn_response({"error": "invalid_request_id"}, 400)
        if request.method in ("GET", "HEAD"):
            now = int(monotonic())
            prune_turns(now)
            turn = turns.get(request_id)
            if turn is not None and request.method == "GET" and recover_turn is not None:
                await check_late_reply(turn)
                if turn["result"] is not None and monotonic() >= turn["expires"]:
                    now = int(monotonic())
                    prune_turns(now)
                    turn = None
            if turn is None:
                return turn_response({"ticket": f"{epoch}.{now}", "stage": "pending", "accepted": False, "result": None})
            result = turn["result"]
            if request.method == 'GET' and result is not None and turn.get('reported_get') != result['status']:
                turn['reported_get'] = result['status']
                trace(turn, f'get_{result["status"]}')
            return turn_response({"ticket": turn["ticket"], "stage": turn["stage"], "accepted": True, "result": result})

        try:
            body = await request.json()
            raw_question = body.get("question") if isinstance(body, dict) else None
            question = raw_question.strip() if isinstance(raw_question, str) else ""
            if not question or len(question.encode()) > 511 or "\x00" in question:
                raise ValueError
            fingerprint = hashlib.sha256(raw_question.encode()).digest()
        except (ValueError, UnicodeError):
            return turn_response({"error": "invalid_question"}, 400)
        except web.HTTPRequestEntityTooLarge:
            return turn_response({"error": "invalid_question"}, 413)
        ticket = body.get("ticket")
        match = TURN_TICKET.fullmatch(ticket) if isinstance(ticket, str) else None
        if match is None:
            return turn_response({"error": "invalid_ticket"}, 400)
        now = int(monotonic())
        issued = int(match[2])
        expires = issued + TURN_TTL_SECONDS
        if match[1] != epoch or str(issued) != match[2] or not issued <= now < expires:
            return turn_response({"error": "ticket_conflict"}, 409)

        prune_turns(now)
        turn = turns.get(request_id)
        if turn is not None:
            if ticket != turn["ticket"] or fingerprint != turn["fingerprint"]:
                return turn_response({"error": "turn_conflict"}, 409)
            return turn_response({"accepted": True}, 202)
        if busy() or len(turns) >= TURN_CAPACITY:
            return turn_response({"error": "busy"}, 429)

        # There is no await between checking availability and reserving the job.
        turn = {"ticket": ticket, "expires": expires, "fingerprint": fingerprint, "stage": "pending", "result": None,
                "number": next(turn_numbers), "started": monotonic()}
        turns[request_id] = turn
        trace(turn, 'accepted')
        job = asyncio.create_task(run_turn(turn, question))
        return turn_response({"accepted": True}, 202)

    async def cleanup(_app):
        if job is not None:
            job.cancel()
            await asyncio.gather(job, return_exceptions=True)
        turns.clear()

    app.router.add_post("/ask", ask)
    app.router.add_get("/status/{request_id}", status)
    app.router.add_get("/turn/{request_id}", turn_route)
    app.router.add_post("/turn/{request_id}", turn_route)
    app.on_cleanup.append(cleanup)
    return app


def main():
    parser = argparse.ArgumentParser(description="Local Pebble-to-Muse Gadget relay")
    parser.add_argument("--chat-id", type=UUID, required=True, help="Dedicated Muse side-chat UUID")
    parser.add_argument("--port", type=int, default=8766)
    args = parser.parse_args()
    key = os.environ.get("MUSE_WRIST_KEY", "")
    if not re.fullmatch(r"[0-9a-fA-F]{64}", key):
        parser.error("Set MUSE_WRIST_KEY to a 64-character random hex value")
    web.run_app(make_app(key, GadgetCLI(str(args.chat_id))), host="127.0.0.1", port=args.port, access_log=None)


if __name__ == "__main__":
    main()
