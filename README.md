# Muse Wrist

Muse Wrist is a Pebble watch app for dictating a question, reading Muse’s reply, and asking a follow-up in the same chat. It supports Pebble Time (`basalt`), Pebble Time 2 (`emery`), and Pebble Round 2 (`gabbro`). It uses the **stock Pebble phone app** for dictation and network access; there is no separate phone app.

## Demo

![Muse Wrist on Pebble Time, Time 2 and Round 2: dictate a question, confirm it, read the reply and ask a follow-up](docs/images/walkthrough.gif)

*Pebble SDK emulator screenshots with sample questions and replies. The animation is edited for pace, not a measure of response time.*

**Full-size screenshots:** [Pebble Time](docs/images/time.png) · [Pebble Time 2](docs/images/time-2.png) · [Pebble Round 2](docs/images/round-2.png)

This setup uses an owner-only InstaBox, a private HTTPS port, and a visible Chromium window signed in to Muse by the owner. Use **one dedicated Muse side chat**, not Main or a shared chat. Do not use that chat for other conversations while the relay is running. The phone and relay do not need to be on the same Wi-Fi.

## Watch controls · v0.3.31

- **Select** at the microphone starts Pebble dictation. The phone may wake the relay with a read-only request, but the question stays on the watch until you confirm.
- **Confirm:** press Select at the checkmark to send, or Back at the gray microphone to discard the draft and speak again. Use Up and Down to page through long questions or replies.
- **Muse Thinking:** the four segments track phone receipt, delivery to Muse, the start of a reply, and the final answer. The active segment pulses. This is not a timer or a generation percentage.
- **Muse Reply:** press Select at the microphone with a plus sign to ask a follow-up. The watch gives a short vibration on a reply or a terminal error.

## 1. Prepare the relay on InstaBox

### Free plan ($0)

The [InstaBox Free plan](https://instabox.sh/docs/account/pricing) is sufficient for this setup; no paid upgrade is required. It includes one standard Linux machine (4 vCPU, 8 GiB RAM), 20 GiB of disk, and 100 GiB of outbound traffic per month. Select **Free** and a standard Linux machine in the dashboard; keep port 8766 private.

Free machines [auto-pause after 30 minutes of inactivity and have a per-run limit](https://instabox.sh/docs/machines/auto-pause), so this is not an always-on relay. Authenticated requests can wake an automatically paused machine, but the next watch request may take longer. If you paused or stopped the machine yourself, resume or start it manually. If it boots without restoring the old process, start the relay again. Check the current [plan limits](https://instabox.sh/docs/account/limits) if behavior or allowances differ.

Open the **Computer** desktop on your private InstaBox. In a terminal inside that desktop, clone the public source and enter its root:

```sh
git clone https://github.com/xsunfeng/muse-wrist.git
cd muse-wrist
```

Use Python 3.11 or newer and a system-installed Chromium (`chromium` or `chromium-browser` on `PATH`). On a managed desktop, verify first with `command -v chromium || command -v chromium-browser`:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Use your distribution’s Chromium package if it is not already installed. Keep its sandbox enabled. Start the relay from the desktop so you can see and interact with Chromium.

Create the local **relay key** once. This writes 64 hex characters to `relay-key` in the repository root with mode `0600`, prints no key, and refuses to overwrite an existing file:

```sh
.venv/bin/python - <<'PY'
import os
import secrets

fd = os.open('relay-key', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, 'w', encoding='ascii') as handle:
    os.fchmod(handle.fileno(), 0o600)
    handle.write(secrets.token_hex(32) + '\n')
PY
```

Keep `relay-key`, the Chromium profile, and any private port links out of Git, screenshots, logs, and shared messages. Never commit credentials, a configured relay hostname, or a personal installer.

## 2. Publish only the private HTTPS port and start

Follow the [InstaBox port docs](https://instabox.sh/docs/access/ports) to publish port 8766. If your existing port is already private, reuse it rather than publishing another one:

```sh
instabox-port publish 8766 --private --name 'Muse Wrist'
```

The relay listens only at `127.0.0.1:8766`. Verify the published port is **Private**, never Public. Keep its HTTPS hostname and access token available to yourself only. The two secrets have different purposes:

| Phone setting | Where it comes from | What it authorizes |
| --- | --- | --- |
| Relay key | The local `relay-key` file | Requests to Muse Wrist’s relay (`X-Muse-Wrist-Key`) |
| Private port token | The InstaBox private port for **8766** (bare `ibp_…` token) | Access through the InstaBox HTTPS gateway (`Authorization: Bearer …`) |

Do not substitute an installer-download token, an InstaBox account token, or a Muse sign-in credential for either value. Enter the secrets only in your own Pebble app settings; don’t send them to anyone.

In the InstaBox **Computer** desktop terminal, from the repo root:

```sh
./start
```

In the visible Chromium window, sign in to Muse yourself if needed and open the dedicated side chat. Return to the terminal running the setup, press **Enter**, then type **START** and press Enter. Leave the browser on that chat. The relay does not handle login, profile reauthentication, or approval prompts for you.

## 3. Configure and build the Pebble installer

Use the official [Pebble developer setup](https://developer.repebble.com/) and **Pebble SDK 4.44**. Build from the repository root (the directory with `package.json` and `wscript`); this project uses Waf. The source defaults to `relay.example.com`, which is not a working personal relay. Replace that example locally with your InstaBox HTTPS **hostname only**: no `https://`, path, query string, or token. Then build a new installer:

```sh
python3 configure_relay.py YOUR_PRIVATE_RELAY_HOSTNAME
pebble build
```

`configure_relay.py` updates both PebbleKit JS and the manifest’s Internet permission. Keep the portable example host in the repository; treat the configured source and installer as local to your setup. The repository does not include a `.pbw`; build it after setting your own hostname. The installer does not embed either secret. If the hostname changes, reconfigure, rebuild, and reinstall.

## 4. Install and test on the watch

1. Pair your watch with the current stock Pebble phone app. Transfer the newly built `build/*.pbw` to your own phone using a private channel. Open the **`.pbw` itself** with the Pebble app (on iOS, use the Files share sheet if needed); don’t unzip it. Complete installation and confirm **Muse Wrist** appears on the watch.
2. In the Pebble phone app, open **Muse Wrist → Settings**. Enter the relay key and the port-8766 private token in their respective fields, then save. The hostname comes from the build. If the settings screen cannot connect, open Muse Wrist on the paired watch, reconnect the phone if necessary, and reopen Settings.
3. From the watch, press **Select**, dictate a fresh, harmless question, and confirm **Send** with Select. Verify the new prompt appears **once** in the dedicated Muse side chat and the reply appears on the physical watch. Use Select to ask one short follow-up that depends on that reply, and verify both the chat and the watch again. For an off-Wi-Fi check, turn off Wi-Fi on the phone and leave cellular data and Bluetooth on before sending a fresh turn.
4. If a question appears in Muse but the watch does not show the reply, do not immediately resend it. `Muse received` confirms the relay saw the new prompt in the chat, not that the reply reached the watch. Check the chat and note the last status the watch showed.

## Restart and troubleshoot

- **After updating the repo:** Stop the old relay with **Ctrl+C** in the terminal running it, then run `./start` again. Select the same dedicated chat in Chromium and repeat **Enter**, then **START**. Updating files alone does not replace the running process. You do not need to rotate the key or republish the private port for a normal restart.
- **`Address already in use` / `Errno 98`:** Another process still holds 8766. On the relay host, `ss -ltnp 'sport = :8766'` can identify the listener. If it is your old relay, return to its terminal and stop it. If it was suspended with Ctrl+Z, resume it in that terminal with `fg` before Ctrl+C. Check that the listener is gone before starting again. Do not stop an unrelated process.
- **Relay offline after inactivity:** An authenticated private-port request can wake an automatically paused InstaBox, but startup can take time and the first turn may time out. If you manually paused or stopped the instance, use **Resume** or **Start** in InstaBox. If Chromium has lost its session, sign in again in the desktop and restart the relay with the same side chat. Run a fresh owner test after confirming readiness; do not replay a question that already reached Muse.
- **`Checking last reply`:** The phone checks for the existing turn’s reply immediately, then about every **2 seconds** for up to **10 seconds**. This is read-only: it does not resend the question or cancel generation. It can only recover a reply the relay can still attribute to that exact turn in the dedicated side chat. `No reply yet` is not a guarantee that Muse did not receive the question. After delivery, the watch can also request a read-only check of the same turn if the phone stops reporting progress.

The relay writes local status checkpoints to `reply-checkpoints.log` (turn number, elapsed milliseconds and event, not questions or replies). A successful HTTP response does not confirm delivery to the watch.

The relay depends on a signed-in browser and the Muse web UI. Fixture and emulator results do not establish physical-watch, cellular, or cold-start reliability for your setup. Verify those with your own phone and watch.

## Local tests

All automated tests use synthetic data. Do not aim them at a real private endpoint or a signed-in Muse browser.

### Relay and phone fixtures

From the repository root, use the virtual environment from step 1. To run the isolated browser cases, install Playwright’s *test* Chromium separately (or set `MUSE_TEST_CHROMIUM` to an existing Chromium executable). The test creates a fresh offline context and fulfills its own mock requests; the system Chromium profile is never used.

```sh
. .venv/bin/activate
python -m playwright install chromium
PYTHONPATH=relay python -m unittest discover -s tests -p 'test_*.py'
```

The JS tests exercise Pebble’s real XHR shim with a simulated native bridge. Obtain the official shim from the [Core Devices mobile app](https://github.com/coredevices/mobileapp/blob/e806799acd4e7ccc86c890c1245eab5eba7e9dea/libpebble3/src/commonMain/kotlin/io/rebble/libpebblecommon/js/XmlHttpRequestJs.kt). The upstream file is not vendored here.

```sh
MUSE_XHR_SHIM=/path/to/XmlHttpRequestJs.kt node --test tests/pkjs.test.cjs
```

### SDK emulator and end-to-end fixture

Use Linux with Pebble SDK 4.44, the `pebble` CLI and its QEMU runtime dependencies, Node.js 18+, and the following Python packages. Use the repo’s default example hostname for these builds. Each QEMU runs in a fresh directory with loopback serial and HTTP ports.

```sh
python -m pip install -r requirements-test.txt
pebble build
export PEBBLE_SDK_DIR=/absolute/path/to/SDKs/4.44
export PEBBLE_PBW="$(printf '%s\n' "$PWD"/build/*.pbw)"
for model in basalt emery gabbro; do
  PYTHONPATH=relay python tests/vm-test.py "$model"
done
```

`PEBBLE_PBW` must name one file. If you have multiple `.pbw` files in `build/`, set the path explicitly. Set `PEBBLE_CLI` if `pebble` is not on `PATH`. Test screenshots and logs stay in an isolated temporary directory printed by the runner.
