'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomBytes, webcrypto, createHmac } = require('node:crypto');
const { createLocalHandoff, hashVerifier, HandoffError, WIRE_PATH } = require('../staging/oauth-handoff');
const browser = require('../../client/src/components/local-oauth-handoff-stage');

const ENV = { NODE_ENV: 'test', JOBCLUSTER_LOCAL_HANDOFF_STAGE: '1' };
const USER = { id: 'synthetic-user', email: 'owner@example.invalid', displayName: 'Synthetic User' };
const random = () => randomBytes(32).toString('base64url');
function signed(user) {
    // Synthetic signing key and fixture-only claim. Never an actual app JWT.
    const header = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url');
    const claims = Buffer.from(JSON.stringify({ sub: user.id, stage: 'synthetic-only' })).toString('base64url');
    const mac = createHmac('sha256', 'synthetic-test-key-not-real').update(header+'.'+claims).digest('base64url');
    return header + '.' + claims + '.' + mac;
}
const TOKEN = signed(USER);
function options(extra = {}) {
    return { env: ENV, authOrigin: 'http://127.0.0.1:4001',
             clientOrigin: 'http://127.0.0.1:4002', mintToken: signed, ...extra };
}
async function listen(server) {
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    return 'http://127.0.0.1:' + server.address().port;
}
async function close(server) {
    if (server.listening) {
        server.closeAllConnections();
        await new Promise(resolve=>server.close(resolve));
    }
}
async function fixture(t, extra = {}) {
    let stage, authOrigin, clientOrigin;
    let minted = 0;
    const delivered = [];
    const providerStates = new Map();
    const client = http.createServer((req,res)=>{
        delivered.push({ path: req.url, referrer: req.headers.referer });
        res.setHeader('Referrer-Policy','no-referrer');
        res.setHeader('Cache-Control','no-store');
        if(extra.browserSource && req.url==='/fixture-stage.js'){
            res.setHeader('Content-Type','application/javascript');
            return res.end(extra.browserSource);
        }
        if(extra.browserSource && req.url==='/fixture-signin'){
            res.setHeader('Content-Type','text/html; charset=utf-8');
            return res.end('<!doctype html><title>Synthetic sign-in only</title><script src="/fixture-stage.js"></script>'+
                '<a id="google" href="'+authOrigin+'/auth/google">Sign in with Google</a>'+
                '<script>document.getElementById("google").addEventListener("click",event=>{event.preventDefault();'+
                'JobClusterLocalOAuthHandoff.start(window,{enabled:true,authOrigin:'+JSON.stringify(authOrigin)+'})});</script>');
        }
        if(extra.browserSource && req.url==='/dashboard'){
            res.setHeader('Content-Type','text/html; charset=utf-8');
            return res.end('<!doctype html><title>Synthetic dashboard only</title><script src="/fixture-stage.js"></script>'+
                '<script>JobClusterLocalOAuthHandoff.finish(window,{enabled:true,authOrigin:'+JSON.stringify(authOrigin)+'})'+
                '.then(result=>{window.stageStatus=result.status;window.stageTokenReceived=typeof result.token==="string"});</script>');
        }
        res.end('<!doctype html><title>Synthetic dashboard only</title>');
    });
    clientOrigin = await listen(client);
    const auth = http.createServer(async (req,res)=>{
        try {
            if (await stage.handleExchange(req,res)) return;
            const url = new URL(req.url, authOrigin);
            if (url.pathname === '/auth/google') {
                // The stand-in provider/session exists solely inside this test.
                // Real Google and Passport are never called.
                if (req.headers.host !== new URL(authOrigin).host) { res.statusCode=404;res.end();return; }
                const sessionId = random();
                const state = stage.begin(sessionId,url.searchParams.get('challenge'));
                providerStates.set(sessionId,state);
                res.setHeader('Set-Cookie', 'fixture_sid='+sessionId+'; Path=/; HttpOnly; SameSite=Lax');
                res.setHeader('Cache-Control','no-store');
                res.setHeader('Referrer-Policy','no-referrer');
                res.statusCode=303;
                res.setHeader('Location','/fixture/callback?state='+state);
                res.end();
            } else if (url.pathname === '/fixture/callback') {
                const sid = /^fixture_sid=([A-Za-z0-9_-]{43})$/.exec(req.headers.cookie||'')?.[1];
                const state = url.searchParams.get('state');
                const providerStateValidated = !!sid && providerStates.get(sid)===state &&
                    !url.searchParams.has('fixtureDenied');
                if (providerStateValidated) providerStates.delete(sid);
                stage.redirectCallback(req,res,{ sessionId:sid,state,providerStateValidated,authenticatedUser:USER });
            } else { res.statusCode=404;res.end(); }
        } catch { res.statusCode=400;res.end('fixture_rejected'); }
    });
    authOrigin = await listen(auth);
    t.after(async()=>{await close(auth);await close(client);});
    stage = createLocalHandoff(options({authOrigin,clientOrigin,...extra,mintToken:user=>{
        minted++;return signed(user);
    }}));
    return {authOrigin,clientOrigin,stage,delivered,minted:()=>minted};
}
async function callback(f, verifier=random()) {
    const start = await fetch(f.authOrigin+'/auth/google?challenge='+hashVerifier(verifier),{redirect:'manual'});
    assert.equal(start.status,303);
    const cookie=start.headers.get('set-cookie').split(';',1)[0];
    const path=start.headers.get('location');
    const outcome=await fetch(f.authOrigin+path,{headers:{cookie},redirect:'manual'});
    assert.equal(outcome.status,303);
    const url = new URL(outcome.headers.get('location'));
    assert.equal(url.origin,f.clientOrigin);
    assert.equal(url.pathname,'/dashboard');
    assert.equal(url.search,'');
    assert.ok(/^#jc_handoff=[A-Za-z0-9_-]{43}$/.test(url.hash));
    assert.equal(outcome.headers.get('cache-control'),'no-store');
    assert.equal(outcome.headers.get('referrer-policy'),'no-referrer');
    assert.equal(await outcome.text(),'');
    assert.ok(!url.href.includes(TOKEN) && !url.href.includes(verifier));
    return { verifier, code:url.hash.split('=')[1], url };
}
async function exchange(f,code,verifier,origin=f.clientOrigin,body=null) {
    return fetch(f.authOrigin+WIRE_PATH,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
        body:body===null?JSON.stringify({code,verifier}):body,redirect:'manual'});
}

test('stage hard disabled in production, unconfigured or non-loopback origins',()=>{
    for(const env of [{...ENV,NODE_ENV:'production'},{NODE_ENV:'test'},{...ENV,NODE_ENV:'staging'}]){
        assert.throws(()=>createLocalHandoff(options({env})),/stage_disabled/);
    }
    for(const clientOrigin of ['https://example.invalid','http://localhost:4002','http://127.0.0.1:4002/path',
        'http://user@127.0.0.1:4002','http://127.0.0.1:4002/']){
        assert.throws(()=>createLocalHandoff(options({clientOrigin})),/stage_configuration/);
    }
});

test('trusted callback session/state binding cannot be skipped or replayed',async t=>{
    const f=await fixture(t);
    const verifier=random(), challenge=hashVerifier(verifier);
    const start=await fetch(f.authOrigin+'/auth/google?challenge='+challenge,{redirect:'manual'});
    const cookie=start.headers.get('set-cookie').split(';',1)[0];
    const path=start.headers.get('location');
    for (const headers of [{}, {cookie:'fixture_sid='+random()}]){
        const bad=await fetch(f.authOrigin+path,{headers,redirect:'manual'});
        assert.equal(bad.status,400);assert.equal(bad.headers.get('location'),null);
    }
    const wrong=await fetch(f.authOrigin+'/fixture/callback?state='+random(),{headers:{cookie},redirect:'manual'});
    assert.equal(wrong.status,400);
    const denied=await fetch(f.authOrigin+path+'&fixtureDenied=1',{headers:{cookie},redirect:'manual'});
    assert.equal(denied.status,400);
    const valid=await fetch(f.authOrigin+path,{headers:{cookie},redirect:'manual'});
    assert.equal(valid.status,303);
    const replay=await fetch(f.authOrigin+path,{headers:{cookie},redirect:'manual'});
    assert.equal(replay.status,400);
    assert.equal(f.minted(),0);
});

test('real HTTP fragment handoff mints JWT only after verifier, no token URL/body/log',async t=>{
    const f=await fixture(t);
    const {code,verifier,url}=await callback(f);
    assert.equal(f.minted(),0);
    // Browser navigation sends only path; fragment is not an HTTP request component.
    assert.equal((await fetch(url.href)).status,200);
    assert.deepEqual(f.delivered,[{path:'/dashboard',referrer:undefined}]);
    const bad=await exchange(f,code,random());
    assert.equal(bad.status,400);assert.equal(f.minted(),0);
    const accepted=await exchange(f,code,verifier);
    assert.equal(accepted.status,200);
    assert.deepEqual(await accepted.json(),{token:TOKEN});
    assert.equal(accepted.headers.get('cache-control'),'no-store');
    assert.equal(accepted.headers.get('referrer-policy'),'no-referrer');
    assert.equal(accepted.headers.get('access-control-allow-origin'),f.clientOrigin);
    assert.equal(accepted.headers.get('access-control-allow-credentials'),null);
    assert.equal(f.minted(),1);
    assert.equal((await exchange(f,code,verifier)).status,400);
    assert.equal(f.minted(),1);
});

test('real HTTP exact origin, preflight, wrong content type and duplicate-body refusal',async t=>{
    const f=await fixture(t);
    const {code,verifier}=await callback(f);
    const blocked=await exchange(f,code,verifier,f.clientOrigin+'.invalid');
    assert.equal(blocked.status,403);assert.equal(blocked.headers.get('access-control-allow-origin'),null);
    const noOrigin=await fetch(f.authOrigin+WIRE_PATH,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code,verifier})});
    assert.equal(noOrigin.status,403);
    const preflight=await fetch(f.authOrigin+WIRE_PATH,{method:'OPTIONS',headers:{Origin:f.clientOrigin,
        'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type'}});
    assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),f.clientOrigin);
    const wrongPreflight=await fetch(f.authOrigin+WIRE_PATH,{method:'OPTIONS',headers:{Origin:f.clientOrigin,
        'Access-Control-Request-Method':'GET','Access-Control-Request-Headers':'content-type'}});
    assert.equal(wrongPreflight.status,403);
    const wrongType=await fetch(f.authOrigin+WIRE_PATH,{method:'POST',headers:{Origin:f.clientOrigin,'Content-Type':'text/plain'},body:'private synthetic'});
    assert.equal(wrongType.status,400);assert.equal((await wrongType.text()).includes('private synthetic'),false);
    const duplicate=await exchange(f,code,verifier,f.clientOrigin,'{"code":"'+code+'","code":"'+code+'","verifier":"'+verifier+'"}');
    assert.equal(duplicate.status,400);
    const big=await exchange(f,code,verifier,f.clientOrigin,'x'.repeat(2050));
    assert.equal(big.status,400);
    const get=await fetch(f.authOrigin+WIRE_PATH,{headers:{Origin:f.clientOrigin}});
    assert.equal(get.status,405);
    assert.equal(f.minted(),0);
    assert.equal((await exchange(f,code,verifier)).status,200);
});

test('concurrent redemption admits exactly one actual HTTP request',async t=>{
    const f=await fixture(t);
    const {code,verifier}=await callback(f);
    const result=await Promise.all([exchange(f,code,verifier),exchange(f,code,verifier)]);
    assert.deepEqual(result.map(r=>r.status).sort(),[200,400]);
    assert.equal(f.minted(),1);
});

test('state and handoff expiry, bounded state capacity, replacement and proof attempt cap',async t=>{
    let now=100;
    const f=await fixture(t,{now:()=>now,capacity:1,stateLifetimeMs:1000,codeLifetimeMs:100});
    const sid=random(),v=random();
    const old=f.stage.begin(sid,hashVerifier(v));
    const current=f.stage.begin(sid,hashVerifier(v));
    assert.notEqual(old,current);
    assert.throws(()=>f.stage.begin(random(),hashVerifier(v)),/stage_busy/);
    now+=1001;
    const next=f.stage.begin(random(),hashVerifier(v));
    assert.ok(next);
    now+=1001;
    const first=await callback(f);
    now+=101;
    assert.equal((await exchange(f,first.code,first.verifier)).status,400);
    const second=await callback(f);
    for(let i=0;i<5;i++)assert.equal((await exchange(f,second.code,random())).status,400);
    assert.equal((await exchange(f,second.code,second.verifier)).status,400);
    assert.equal(f.minted(),0);
});

function browserFixture(f) {
    const map=new Map(), calls=[];
    const location={origin:f.clientOrigin,href:f.clientOrigin+'/signin',assign(url){this.href=url;}};
    const win={location,crypto:webcrypto,btoa,sessionStorage:{
        setItem(k,v){map.set(k,v);},getItem(k){return map.get(k)||null;},removeItem(k){map.delete(k);}
    },history:{state:null,replaceState(_state,_title,path){location.href=f.clientOrigin+path;}},
    fetch(url,opts){calls.push({url,opts,at:location.href});return fetch(url,{...opts,headers:{...opts.headers,Origin:f.clientOrigin}});}};
    return {win,map,calls};
}

test('actual browser-helper protocol: S256 start, scrub before exchange, token only returned in memory',async t=>{
    const f=await fixture(t),{win,map,calls}=browserFixture(f);
    const config={enabled:true,authOrigin:f.authOrigin};
    assert.equal((await browser.start(win,config)).status,'started');
    const pending=JSON.parse(map.get(browser.STORAGE_KEY)), start=new URL(win.location.href);
    assert.equal(start.searchParams.get('challenge'),hashVerifier(pending.verifier));
    assert.ok(!start.href.includes(pending.verifier));
    const first=await fetch(start.href,{redirect:'manual'});
    const cookie=first.headers.get('set-cookie').split(';',1)[0];
    const next=await fetch(f.authOrigin+first.headers.get('location'),{headers:{cookie},redirect:'manual'});
    win.location.href=next.headers.get('location');
    const result=await browser.finish(win,config);
    assert.deepEqual(result,{status:'accepted',token:TOKEN});
    assert.equal(win.location.href,f.clientOrigin+'/dashboard');
    assert.equal(map.has(browser.STORAGE_KEY),false);
    assert.equal(calls.length,1);assert.equal(calls[0].url,f.authOrigin+WIRE_PATH);
    assert.equal(calls[0].at,f.clientOrigin+'/dashboard');
    assert.equal(calls[0].opts.credentials,'omit');
    assert.equal(calls[0].opts.referrerPolicy,'no-referrer');
    assert.equal(calls[0].opts.redirect,'error');
    assert.ok(!calls[0].url.includes(result.token));
    assert.equal((await browser.finish(win,config)).status,'absent');
    assert.equal(calls.length,1);
});

test('browser rejects missing/stale proof and failed history scrub without an exchange',async t=>{
    const f=await fixture(t),{win,map,calls}=browserFixture(f), config={enabled:true,authOrigin:f.authOrigin};
    const first=await callback(f);
    win.location.href=first.url.href;
    assert.equal((await browser.finish(win,config)).status,'rejected');
    assert.equal(win.location.href,f.clientOrigin+'/dashboard');
    map.set(browser.STORAGE_KEY,JSON.stringify({verifier:first.verifier,createdAt:Date.now()-301000}));
    win.location.href=first.url.href;
    assert.equal((await browser.finish(win,config)).status,'rejected');
    assert.equal(map.has(browser.STORAGE_KEY),false);
    map.set(browser.STORAGE_KEY,JSON.stringify({verifier:first.verifier,createdAt:Date.now()}));
    win.location.href=first.url.href;
    win.history.replaceState=()=>{throw Error('synthetic denied')};
    assert.equal((await browser.finish(win,config)).status,'rejected');
    assert.equal(calls.length,0);assert.equal(f.minted(),0);
});

test('expired provider state and full code store do not issue a handoff',async t=>{
    let now=100;
    const f=await fixture(t,{now:()=>now,capacity:1,stateLifetimeMs:1000,codeLifetimeMs:100});
    const start=await fetch(f.authOrigin+'/auth/google?challenge='+hashVerifier(random()),{redirect:'manual'});
    const cookie=start.headers.get('set-cookie').split(';',1)[0];
    const path=start.headers.get('location');
    now+=1001;
    const expired=await fetch(f.authOrigin+path,{headers:{cookie},redirect:'manual'});
    assert.equal(expired.status,400);assert.equal(expired.headers.get('location'),null);
    await callback(f);
    const again=await fetch(f.authOrigin+'/auth/google?challenge='+hashVerifier(random()),{redirect:'manual'});
    const secondCookie=again.headers.get('set-cookie').split(';',1)[0];
    const blocked=await fetch(f.authOrigin+again.headers.get('location'),{headers:{cookie:secondCookie},redirect:'manual'});
    assert.equal(blocked.status,400);assert.equal(blocked.headers.get('location'),null);
    now+=101;
    await callback(f);
    assert.equal(f.minted(),0);
});

test('mounted exchange rejects spoofed Host and chunked oversize body without minting',async t=>{
    const f=await fixture(t),{code,verifier}=await callback(f);
    const request=(headers,chunks)=>new Promise((resolve,reject)=>{
        const req=http.request(f.authOrigin+WIRE_PATH,{method:'POST',headers},res=>{
            res.resume();res.on('end',()=>resolve(res.statusCode));
        });
        req.on('error',reject);
        for(const chunk of chunks)req.write(chunk);
        req.end();
    });
    assert.equal(await request({Host:'example.invalid',Origin:f.clientOrigin,'Content-Type':'application/json'},
        [JSON.stringify({code,verifier})]),404);
    assert.equal(await request({Origin:f.clientOrigin,'Content-Type':'application/json'},
        ['x'.repeat(1500),'x'.repeat(1000)]),400);
    assert.equal(f.minted(),0);
    assert.equal((await exchange(f,code,verifier)).status,200);
});

test('optional Chromium end-to-end synthetic browser redirect and cross-origin proof exchange',
    {skip:!process.env.JOBCLUSTER_STAGE_BROWSER_EXECUTABLE}, async t=>{
    const {readFileSync}=require('node:fs');
    const {chromium}=require('playwright-core');
    const source=readFileSync(require.resolve('../../client/src/components/local-oauth-handoff-stage'),'utf8');
    const f=await fixture(t,{browserSource:source});
    const br=await chromium.launch({executablePath:process.env.JOBCLUSTER_STAGE_BROWSER_EXECUTABLE,
        args:['--no-sandbox','--disable-dev-shm-usage']});
    try {
        const page=await br.newPage(),observed=[];
        await page.route('**/*',route=>{
            const target=new URL(route.request().url());
            return [f.authOrigin,f.clientOrigin].includes(target.origin)?route.continue():route.abort();
        });
        page.on('request',req=>observed.push({url:req.url(),method:req.method()}));
        await page.goto(f.clientOrigin+'/fixture-signin');
        await page.getByRole('link',{name:'Sign in with Google'}).click();
        await page.waitForFunction(()=>window.stageStatus==='accepted');
        assert.equal(page.url(),f.clientOrigin+'/dashboard');
        const result=await page.evaluate(key=>({received:window.stageTokenReceived,
            proof:sessionStorage.getItem(key),persistent:localStorage.length}),browser.STORAGE_KEY);
        assert.deepEqual(result,{received:true,proof:null,persistent:0});
        assert.equal(f.minted(),1);
        assert.ok(observed.some(r=>r.method==='POST'&&r.url===f.authOrigin+WIRE_PATH));
        assert.ok(observed.every(r=>!r.url.includes(TOKEN)&&!r.url.includes('token=')));
        assert.ok(f.delivered.some(r=>r.path==='/dashboard'));
        assert.ok(f.delivered.every(r=>!r.path.includes('jc_handoff')&&!r.path.includes(TOKEN)&&
            !(r.referrer||'').includes('jc_handoff')&&!(r.referrer||'').includes(TOKEN)));
    } finally { await br.close(); }
});
