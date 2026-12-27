// Offline exact-source regression for bounded JobCluster request lifecycle.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(process.env.JOB_SEARCH_SOURCE || path.join(__dirname,'../client/src/jobs/main.js'),'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
    let resolve, reject;
    const promise = new Promise((yes,no) => { resolve=yes; reject=no; });
    return { promise, resolve, reject };
}
function response(titles) {
    return {ok:true,json:async()=>({success:true,jobs:titles.map(title=>({title}))})};
}
function fixture() {
    const timers=new Map(), calls=[], count={textContent:''}, button={style:{},disabled:false,innerHTML:''};
    let now=0, next=0;
    const context=vm.createContext({
        AbortController, URL, URLSearchParams, console,
        window:{},
        document:{addEventListener(){},getElementById(id){
            if(id==='results-count')return count;
            if(id==='load-more-btn')return button;
            return null;
        }},
        setTimeout(fn,delay){const id=++next;timers.set(id,{fn,at:now+delay});return id;},
        clearTimeout(id){timers.delete(id);},
        fetch(url,options){const wait=deferred();calls.push({url,options,...wait});return wait.promise;}
    });
    vm.runInContext(source,context);
    // Preserve actual request, response, filters, state and error/count functions.
    // Replace only DOM rendering effects; actual HTML/card flow is covered by browser fixture.
    vm.runInContext(`
        renderJobs = jobs => {
            if (jobs !== undefined) {
                allJobs=jobs; filteredJobs=jobs; jooblePage=1; hasMoreJobs=jobs.length>0;
            }
        };
        applyLocalFilters = () => { filteredJobs=allJobs; updateResultsCount(); };
        showLoadingState=()=>{};
        hideLoadingState=()=>{};
    `,context);
    const run=code=>vm.runInContext(code,context);
    const advance=async ms=>{
        now+=ms;
        for(const [id,timer] of [...timers]) if(timer.at<=now){timers.delete(id);timer.fn();}
        await tick();
    };
    return {run,advance,calls,timers,count,button, state:()=>JSON.parse(run('JSON.stringify({pending:!!pendingSearch,isLoading,searchFailed,appendFailed,hasMoreJobs,jooblePage,titles:allJobs.map(job=>job.title)})'))};
}
test('unresponsive headers time out, same-query retry is possible, late result never overwrites it',async()=>{
    const f=fixture();
    const pending=f.run("searchJobsOnce('slow','India')");
    f.run("searchJobsOnce('slow','India')");
    assert.equal(f.calls.length,1);
    assert.equal(JSON.parse(f.calls[0].options.body).query,'slow');
    await f.advance(11999);
    assert.equal(f.state().pending,true);
    await f.advance(1);
    assert.equal(f.state().pending,false,'hung request was not released at deadline');
    assert.equal(f.calls[0].options.signal.aborted,true);
    assert.equal(f.state().searchFailed,true);
    assert.equal(f.count.textContent,'Search unavailable');
    assert.equal(f.timers.size,0);
    await pending;
    const retry=f.run("searchJobsOnce('slow','India')");
    assert.equal(f.calls.length,2);
    f.calls[1].resolve(response(['Recovered']));
    await retry;
    f.calls[0].resolve(response(['Late']));
    await tick();
    assert.deepEqual(f.state().titles,['Recovered']);
    assert.equal(f.state().searchFailed,false);
    assert.equal(f.timers.size,0);
});
test('deadline includes post-header body parsing and zero results remain genuine empty',async()=>{
    const f=fixture();
    const q=f.run("searchJobsOnce('body','India')");
    const body=deferred();
    f.calls[0].resolve({ok:true,json:()=>body.promise});
    await tick();
    await f.advance(12000);
    assert.equal(f.state().pending,false,'unresponsive body was not released');
    assert.equal(f.calls[0].options.signal.aborted,true);
    assert.equal(f.count.textContent,'Search unavailable');
    await q;
    const retry=f.run("searchJobsOnce('body','India')");
    f.calls[1].resolve(response([]));
    await retry;
    body.resolve({success:true,jobs:[{title:'Late body'}]});
    await tick();
    assert.equal(f.count.textContent,'No jobs found');
    assert.deepEqual(f.state().titles,[]);
    assert.equal(f.timers.size,0);
});
test('different fresh query aborts previous transport and stale cleanup leaves new request in flight',async()=>{
    const f=fixture();
    const old=f.run("searchJobsOnce('old','India')");
    const latest=f.run("searchJobsOnce('new','India')");
    assert.equal(f.calls.length,2);
    assert.equal(f.calls[0].options.signal?.aborted,true);
    assert.equal(f.calls[1].options.signal?.aborted,false);
    await old;
    assert.equal(f.state().pending,true);
    f.calls[1].resolve(response(['New']));
    await latest;
    f.calls[0].resolve(response(['Old']));
    await tick();
    assert.deepEqual(f.state().titles,['New']);
    assert.equal(f.state().searchFailed,false);
    assert.equal(f.timers.size,0);
});
test('append deadline retains earlier records, rolls back page and restores retry; empty append stops',async()=>{
    const f=fixture();
    const initial=f.run("searchJobsOnce('engineer','India')");
    f.calls[0].resolve(response(['Earlier']));
    await initial;
    f.run("loadMoreJobs()");
    assert.equal(f.calls[1].url,'/api/jobs/search');
    assert.equal(JSON.parse(f.calls[1].options.body).page,2);
    assert.equal(f.state().isLoading,true);
    f.run("loadMoreJobs()");
    assert.equal(f.calls.length,2);
    f.button.disabled=true;
    await f.advance(12000);
    assert.equal(f.state().isLoading,false,'hung append did not release load state');
    assert.equal(f.calls[1].options.signal.aborted,true);
    assert.equal(f.state().jooblePage,1);
    assert.deepEqual(f.state().titles,['Earlier']);
    assert.equal(f.state().appendFailed,true);
    assert.equal(f.count.textContent,'Could not load more jobs. Please try again.');
    assert.equal(f.button.disabled,false);
    f.run("loadMoreJobs()");
    assert.equal(JSON.parse(f.calls[2].options.body).page,2);
    f.calls[2].resolve(response([]));
    await tick();
    f.calls[1].resolve(response(['Late append']));
    await tick();
    assert.equal(f.state().hasMoreJobs,false);
    assert.equal(f.count.textContent,'1 job found');
    assert.deepEqual(f.state().titles,['Earlier']);
    assert.equal(f.button.style.display,'none');
    assert.equal(f.timers.size,0);
});
test('new fresh query aborts append and cannot have its results or page overwritten',async()=>{
    const f=fixture();
    const initial=f.run("searchJobsOnce('first','India')");
    f.calls[0].resolve(response(['First']));
    await initial;
    f.run("loadMoreJobs()");
    const latest=f.run("searchJobsOnce('second','India')");
    assert.equal(f.calls[1].options.signal?.aborted,true);
    f.calls[2].resolve(response(['Second']));
    await latest;
    f.calls[1].resolve(response(['Stale append']));
    await tick();
    assert.deepEqual(f.state().titles,['Second']);
    assert.equal(f.state().jooblePage,1);
    assert.equal(f.state().isLoading,false);
    assert.equal(f.state().pending,false);
    assert.equal(f.timers.size,0);
});
test('normal live and rejected response semantics unchanged; no automatic provider retry',async()=>{
    const f=fixture();
    const success=f.run("searchJobsOnce('normal','India')");
    f.calls[0].resolve(response(['Live']));
    await success;
    assert.equal(f.count.textContent,'1 job found');
    const failed=f.run("searchJobsOnce('bad','India')");
    f.calls[1].resolve({ok:false,json:async()=>({success:false,jobs:[],error:'Synthetic failure'})});
    await failed;
    assert.equal(f.count.textContent,'Search unavailable');
    await f.advance(24000);
    assert.equal(f.calls.length,2);
    assert.equal(f.timers.size,0);
});
