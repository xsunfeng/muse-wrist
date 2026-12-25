import asyncio, bz2, json, os, queue, shutil, socket, subprocess, sys, tempfile, time
from pathlib import Path
from uuid import UUID
from aiohttp import web
from PIL import Image
from libpebble2.communication import PebbleConnection
from libpebble2.communication.transports.qemu import MessageTargetQemu, QemuTransport
from libpebble2.communication.transports.qemu.protocol import QemuButton
from libpebble2.services.appmessage import AppMessageService, CString, Int32, Uint32
from libpebble2.services.voice import SetupResult, TranscriptionResult
from emulator_voice import ScriptedVoiceService
from server import make_app, NoReply

APP=UUID('24a57ecc-249a-4680-8d27-95ee759e487a')
ROOT=Path(__file__).resolve().parent
SDK=Path(os.environ['PEBBLE_SDK_DIR']).expanduser().resolve()
PBW=Path(os.environ['PEBBLE_PBW']).expanduser().resolve()
QUESTIONS=['What is twenty one plus twenty two?', 'What is twice that?']
ANSWERS=['Start early and follow the shaded loop. Fill your water bottle before leaving. Check the map for a refill point halfway around. If rain is likely, take the short path back to the visitor center and choose a museum instead. Leave time for lunch near the square. '*2,'Try the cafe by the visitor center.']

def ports():
    with socket.socket() as a,socket.socket() as b:
        a.bind(('127.0.0.1',0)); b.bind(('127.0.0.1',0))
        return a.getsockname()[1],b.getsockname()[1]

def monread(m):
    buf=b''
    while not buf.endswith(b'(qemu) '):
        p=m.recv(4096)
        if not p: raise EOFError('QEMU monitor closed')
        buf+=p

def snap(mon,out,name):
    raw=out/'temp.ppm'
    with socket.create_connection(('127.0.0.1',mon),3) as c:
        monread(c); c.sendall(f'screendump {raw}\n'.encode()); monread(c)
    with Image.open(raw) as image:
        image.resize((image.width*2,image.height*2),Image.Resampling.NEAREST).save(out/f'{name}.png')

class FixtureVoiceService(ScriptedVoiceService):
    # Like the official phone, accept a new setup when an older session was cancelled.
    def _handle_session_setup(self, flags, message):
        self._session_id = self.SESSION_ID_INVALID
        return super()._handle_session_setup(flags, message)

def drive(watch_port,mon,port,out,model):
    t=QemuTransport(port=watch_port); w=PebbleConnection(t); w.connect()
    voice=FixtureVoiceService(w); app=AppMessageService(w)
    v,q,a=queue.Queue(),queue.Queue(),queue.Queue()
    voice.register_handler('session_setup',lambda uuid,_codec:v.put(uuid))
    app.register_handler('appmessage',lambda _tx,uuid,data:q.put((uuid,data)))
    app.register_handler('ack',lambda tx,_uuid:a.put(tx)); w.run_async()
    def click(b):
        t.send_packet(QemuButton(state=b),MessageTargetQemu()); time.sleep(.1)
        t.send_packet(QemuButton(state=0),MessageTargetQemu())
    try:
        time.sleep(1); snap(mon,out,'idle'); prior=None
        if model=='basalt':
            click(4); assert v.get(timeout=5)==APP
            voice.send_session_setup_result(SetupResult.Success,APP)
            time.sleep(1); snap(mon,out,'stalled-dictation')
            time.sleep(25); snap(mon,out,'dictation-recovery')
            assert q.empty()
            assert (out/'stalled-dictation.png').read_bytes()!=(out/'dictation-recovery.png').read_bytes()
            print('Basalt: stalled dictation recovered without sending',flush=True)
        click(4)
        assert v.get(timeout=5)==APP
        voice.send_session_setup_result(SetupResult.Success,APP)
        time.sleep(1.4); voice.send_stop_audio()
        voice.send_dictation_result(TranscriptionResult.Success,[['Discard','this']],APP)
        time.sleep(3.1); snap(mon,out,'discard-draft'); assert q.empty()

        for i,(question,answer) in enumerate(zip(QUESTIONS,ANSWERS),1):
            click(1 if i==1 else 4); assert v.get(timeout=5)==APP
            voice.send_session_setup_result(SetupResult.Success,APP)
            time.sleep(1.4); snap(mon,out,f'listening-{i}'); voice.send_stop_audio()
            voice.send_dictation_result(TranscriptionResult.Success,[question[:-1].split()+[chr(8)+"?"]],APP)
            time.sleep(3.1); snap(mon,out,f'confirm-{i}'); assert q.empty(); click(4)
            uuid,data=q.get(timeout=6); turn=data[10000]
            assert uuid==APP and data[10001]==question and turn!=prior, (uuid, data, question, prior)
            prior=turn
            if i==1:
                time.sleep(.4); snap(mon,out,'sending-to-phone')
                def bar_width(name):
                    with Image.open(out/f'{name}.png') as im:
                        rgb=im.convert('RGB'); y={'basalt':161,'emery':203,'gabbro':220}[model]*2
                        return sum(b>r+20 and b>g+20 for r,g,b in (rgb.getpixel((x,y)) for x in range(rgb.width)))
                assert bar_width('sending-to-phone')==0
                start=time.monotonic(); bar=[]
                for t_sec in (5,11,13):
                    time.sleep(max(0,start+t_sec-time.monotonic()))
                    name=f'bar-{t_sec}s'; snap(mon,out,name); bar.append(bar_width(name))
                expected=176 if model=='basalt' else 240
                assert 0 < bar[0] < bar[1] and bar[1:]==[expected-16,expected-16],(model,bar)
                print(f'{model} bar advancing at 5s and capped short of full at 11s and 13s: {bar}',flush=True)
            p=subprocess.run(['node',str(ROOT/'fixture-phone.cjs'),str(port),str(turn),question],capture_output=True,text=True,check=True,timeout=15)
            msgs=[json.loads(s) for s in p.stdout.splitlines()]
            assert [m['Status'] for m in msgs]==([1,4,5,6,8,2] if i==1 else [1,5,6,2]) and msgs[-1]['Answer']==answer
            for msg in msgs:
                assert msg['Turn']==turn
                data={10000:Uint32(turn),10002:Int32(msg['Status'])}
                if 'Answer' in msg: data[10003]=CString(msg['Answer'])
                tx=app.send_message(APP,data); assert a.get(timeout=5)==tx
                time.sleep(.65)
                snap(mon,out,f"{'reply' if 'Answer' in msg else 'waiting'}-{i}")
                if i==1 and msg['Status']==1:
                    time.sleep(3.2); snap(mon,out,'waiting-advanced')
                if msg['Status']==4: snap(mon,out,'retrying-relay')
                if msg['Status']==8: snap(mon,out,'checking-last-reply')
                if msg['Status'] in (5,6): snap(mon,out,f"stage-{msg['Status']}-{i}")
                if i==1 and msg['Status']==6:
                    for frame in range(6):
                        snap(mon,out,f'thinking-{frame}')
                        time.sleep(.24)
                    frames=[Image.open(out/f'thinking-{k}.png').convert('RGB') for k in range(6)]
                    mid=frames[0].width//2
                    y={'basalt':39,'emery':61,'gabbro':78}[model]*2+(4 if model=='basalt' else 0)
                    icon=(mid-64,y,mid+94,y+132)
                    assert len({im.crop(icon).tobytes() for im in frames})>=3
                    print(f'{model} animation: at least three distinct Jolly frames at Muse is replying',flush=True)

            if i == 1:
                click(8); time.sleep(.5); snap(mon,out,'reply-page-2')
                assert (out/'reply-page-2.png').read_bytes() != (out/'reply-1.png').read_bytes()
            assert q.empty()
            print(f'{model} turn {i}: confirmed dictation, reply {answer}, watch ACK',flush=True)
    finally: t.socket.close()

def watch(model,port):
    fw=SDK/'sdk-core/pebble'/model/'qemu'; out=Path(tempfile.mkdtemp(prefix='muse-wrist-'+model+'-'))
    print('Evidence:',out.name,flush=True)
    flash=out/'flash.bin'
    with bz2.open(fw/'qemu_spi_flash.bin.bz2') as source,flash.open('wb') as dest: shutil.copyfileobj(source,dest)
    wp,mp=ports(); sound=['-audiodev','none,id=audio0'] if model=='emery' else []
    board='pebble-snowy-bb' if model=='basalt' else 'pebble-'+model
    cpu='cortex-m4' if model=='basalt' else 'cortex-m33'
    spi_drive=f'if=none,id=spi-flash,format=raw,file={flash}' if model=='basalt' else f'if=mtd,format=raw,file={flash}'
    cmd=[str(SDK/'toolchain/bin/qemu-pebble'),'-rtc','base=localtime','-serial','null','-serial',f'tcp:127.0.0.1:{wp},server=on,wait=off','-serial',f'file:{out / "serial.log"}','-monitor',f'tcp:127.0.0.1:{mp},server=on,wait=off','-display','none','-machine',board+(',audiodev=audio0' if sound else ''),'-cpu',cpu,'-kernel',str(fw/'qemu_micro_flash.bin'),'-drive',spi_drive,*sound]
    with (out/'qemu.log').open('wb') as log,subprocess.Popen(cmd,stdout=log,stderr=subprocess.STDOUT) as emu:
        try:
            for _ in range(60):
                try:
                    with socket.create_connection(('127.0.0.1',mp),1) as c: monread(c)
                    break
                except OSError:
                    if emu.poll() is not None: raise RuntimeError('QEMU stopped')
                    time.sleep(.2)
            else: raise RuntimeError('QEMU did not launch')
            if model=='basalt':
                time.sleep(8)
                snap(mp,out,'boot')
            install=[os.environ.get('PEBBLE_CLI','pebble'),'install','--qemu',f'127.0.0.1:{wp}',str(PBW)]
            with (out/'install.log').open('wb') as log: subprocess.run(install,stdout=log,stderr=subprocess.STDOUT,timeout=30,check=True)
            drive(wp,mp,port,out,model)
        finally:
            if emu.poll() is None: emu.terminate(); emu.wait(timeout=5)

async def main(model):
    from server import NotReady
    seen=[]
    posts={}
    dropped=False
    wake_failed=False
    class FixtureMuse:
        async def send_with_progress(self,q,progress,*,reply_timeout_ms,on_delivery=None):
            assert reply_timeout_ms==65000
            assert len(seen)<2 and q==QUESTIONS[len(seen)]
            seen.append(q)
            progress('delivered')
            if len(seen)==1: on_delivery('fixture-original-delivery')
            await asyncio.sleep(1.5)
            progress('replying'); await asyncio.sleep(1.8)
            if len(seen)==1: raise NoReply
            return ANSWERS[len(seen)-1]
        async def recover_turn(self, token):
            assert token=='fixture-original-delivery' and len(seen)==1
            self.reads=getattr(self,'reads',0)+1
            return ANSWERS[0] if self.reads>=3 else None
    app=make_app('a'*64,FixtureMuse(),private_port=True)
    @web.middleware
    async def require_token(request,handler):
        nonlocal dropped,wake_failed
        if request.headers.get('Authorization')!='Bearer ibp_fixture_only': return web.Response(status=401)
        if request.method=='GET' and not wake_failed:
            wake_failed=True
            return web.Response(status=503)
        if request.method=='POST':
            body=await request.json()
            assert body==posts.setdefault(request.path,body)
            response=await handler(request)
            assert response.status==202
            if not dropped:
                dropped=True
                return web.Response(status=502)
            return response
        return await handler(request)
    app.middlewares.append(require_token)
    runner=web.AppRunner(app,access_log=None); await runner.setup()
    try:
        await web.TCPSite(runner,'127.0.0.1',0).start()
        await asyncio.wait_for(asyncio.to_thread(watch,model,runner.addresses[0][1]),90)
        assert seen==QUESTIONS and len(posts)==2 and dropped and wake_failed
        print(f'PASS {model}: two fixture replies ACKed',flush=True)
    finally: await runner.cleanup()

asyncio.run(main(sys.argv[1]))
