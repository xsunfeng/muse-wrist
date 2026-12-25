const assert=require('node:assert/strict'), vm=require('node:vm');
const [port,id,question]=process.argv.slice(2);
const origin='https://relay.example.com';
const events=new Map(), storage=new Map();
class XHR {
 headers={};
 controller=new AbortController();
 open(method,url){
  const u=new URL(url);
  assert.equal(u.origin,origin);assert.equal(u.href,origin+u.pathname);
  assert.ok((method==='POST'||method==='GET')&&/^\/turn\/[0-9a-f]{32}$/.test(u.pathname));
  this.path=u.pathname;this.method=method;
 }
 setRequestHeader(k,v){this.headers[k]=v;}
 abort(){this.controller.abort();}
 async send(body){
  assert.ok(/^\d{1,5}$/.test(port));
  const r=await fetch('http://127.0.0.1:'+port+this.path,{method:this.method,headers:this.headers,body,redirect:'error',signal:this.controller.signal}).catch(e=>{
   if(!this.controller.signal.aborted)this.onerror();
  });
  if(r){this.status=r.status;this.responseText=await r.text();this.onload();}
 }
}
vm.runInNewContext(require('node:child_process').execFileSync('unzip',['-p',process.env.PEBBLE_PBW,'pebble-js-app.js'],{encoding:'utf8'}),{Pebble:{addEventListener:(k,f)=>events.set(k,f),sendAppMessage:p=>console.log(JSON.stringify(p))},localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},XMLHttpRequest:XHR,setTimeout,clearTimeout});
events.get('configmessage')({data:{type:'save',origin,key:'a'.repeat(64),portToken:'ibp_fixture_only'},respond:r=>assert.equal(r.saved,true)});
events.get('appmessage')({payload:{Turn:Number(id),Question:question}});
