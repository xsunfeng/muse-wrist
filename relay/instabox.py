"""Private Linux desktop. Check the selected chat by default; never publish a port."""
import argparse
import asyncio
import getpass
import re
import shutil
import sys
from pathlib import Path

from aiohttp import web
from browser import BrowserError, open_side_chat


async def main(serve):
    chromium = shutil.which('chromium') or shutil.which('chromium-browser')
    if not chromium or not sys.stdin.isatty():
        raise SystemExit('Run from a terminal on the private Chromium desktop.')
    profile = Path.home() / '.local/share/muse-wrist/chromium'
    print('Use only your own private desktop. Open a dedicated side chat, never Main.')
    if not serve:
        print('Check only: no server, no messages. Sign in directly in the new window.')
    async with open_side_chat(profile, chromium=chromium) as muse:
        if not serve:
            print('PASS: dedicated chat editor visible. No server started, nothing sent.')
            return
        key = (Path(__file__).resolve().parent.parent / 'relay-key').read_text().strip()
        if not re.fullmatch('[0-9a-fA-F]{64}', key):
            raise SystemExit('Invalid relay key. Not started.')
        if input('Allow authenticated watch questions in this side chat? Type START: ') != 'START':
            return
        runner = web.AppRunner(make_private_app(key, muse, trace_path=Path(__file__).resolve().parent.parent / 'reply-checkpoints.log'),
                               access_log=None)
        await runner.setup()
        try:
            await web.TCPSite(runner, '127.0.0.1', 8766).start()
            print('Private relay ready on loopback:8766. Keep this terminal and window open. Ctrl-C stops it.')
            await muse.page.wait_for_event('close', timeout=0)
        finally:
            await runner.cleanup()


def make_private_app(key, muse, *, trace_path=None):
    from server import make_app

    def checkpoint(number, elapsed_ms, event):
        line = f'MWTRACE turn={number} elapsed_ms={elapsed_ms} event={event}'
        print(line, flush=True)
        if trace_path is not None:
            try:
                with trace_path.open('a') as output:
                    print(line, file=output)
            except OSError:
                pass  # Logging must not affect a turn.

    return make_app(key, muse, private_port=True, checkpoint=checkpoint)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--serve', action='store_true', help='Allow confirmed questions through a separately configured private gateway')
    try:
        asyncio.run(main(parser.parse_args().serve))
    except KeyboardInterrupt:
        pass
    except BrowserError:
        raise SystemExit('Check the Chromium desktop and sandbox. Nothing was retried.') from None
