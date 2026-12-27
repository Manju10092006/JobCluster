// Actual JobCluster jobs page, real browser clock and synthetic intercepted HTTP only.
// NODE_PATH=/path/to/pinned/node_modules BROWSER_EXECUTABLE=/path/to/chrome WIDTH=390 node tests/browser/job-search-deadline.browser.cjs
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const {chromium}=require('playwright-core');
const bundled=process.env.BROWSER_EXECUTABLE?null:require('@sparticuz/chromium');
const root=path.resolve(__dirname,'../..');
const files={
 '/client/src/jobs/jobs.html':['client/src/jobs/jobs.html','text/html; charset=utf-8'],
 '/client/src/jobs/main.js':['client/src/jobs/main.js','application/javascript; charset=utf-8'],
 '/client/src/jobs/jobsData.js':['client/src/jobs/jobsData.js','application/javascript; charset=utf-8'],
 '/client/src/jobs/js/gsap.min.js':['client/src/jobs/js/gsap.min.js','application/javascript; charset=utf-8'],
 '/client/src/jobs/js/ScrollTrigger.min.js':['client/src/jobs/js/ScrollTrigger.min.js','application/javascript; charset=utf-8'],
 '/client/src/jobs/js/city-skill-filter.js':['client/src/jobs/js/city-skill-filter.js','application/javascript; charset=utf-8'],
 '/client/src/jobs/js/jobs-save.js':['client/src/jobs/js/jobs-save.js','application/javascript; charset=utf-8'],
 '/client/src/components/global-auth.js':['client/src/components/global-auth.js','application/javascript; charset=utf-8'],
 '/client/src/components/auth-ui.js':['client/src/components/auth-ui.js','application/javascript; charset=utf-8'],
 '/client/src/jobs/style.css':['client/src/jobs/style.css','text/css; charset=utf-8'],
 '/client/src/styles/responsive.css':['client/src/styles/responsive.css','text/css; charset=utf-8']
};
function job(title,type='Remote'){
 return {id:'fixture-'+title,title,company:'Synthetic Employer',location:'India',type,salary:'Synthetic range',url:'https://example.invalid/synthetic-job',snippet:'Fictional fixture'};
}
function payload(jobs){return {success:true,jobs};}
const renderUrl='https://jobcluster-1.onrender.com/api/jobs/search';
(async()=>{
 const server=http.createServer((req,res)=>{
   const asset=files[new URL(req.url,'http://127.0.0.1').pathname];
   if(!asset){res.statusCode=404;res.end();return;}
   try{res.setHeader('Content-Type',asset[1]);res.end(fs.readFileSync(path.join(root,asset[0])));}
   catch(_){res.statusCode=404;res.end();}
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 let browser;
 const held=[];
 try{
   const origin='http://127.0.0.1:'+server.address().port;
   browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE||await bundled.executablePath(),args:bundled?bundled.args.filter(a=>!a.startsWith('--disable-web-security')):[]});
   const page=await browser.newPage({viewport:{width:Number(process.env.WIDTH||390),height:844}});
   const calls=[],errors=[],externalNavigations=[];
   let slowCount=0,appendCount=0;
   page.on('pageerror',error=>errors.push(String(error)));
   await page.addInitScript(()=>{
     window.tailwind={config:{}};
     window.lucide={createIcons(){}};
     window.Lenis=class{on(){} raf(){} start(){} stop(){} destroy(){}};
     // Observe actual signals without replacing native fetch or changing its timings.
     const fetchNative=window.fetch;
     window.__jobAborts=[];
     window.fetch=function(url,options){
       if(String(url).endsWith('/api/jobs/search')&&options?.signal){
         const body=JSON.parse(options.body);
         options.signal.addEventListener('abort',()=>window.__jobAborts.push(body.query??body.keywords),{once:true});
       }
       return fetchNative.call(window,url,options);
     };
   });
   await page.route('**/*',async route=>{
     const request=route.request(),url=request.url();
     if(url===renderUrl||url===origin+'/api/jobs/search'){
       const headers={'access-control-allow-origin':'*','access-control-allow-methods':'POST,OPTIONS','access-control-allow-headers':'Content-Type','content-type':'application/json'};
       if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
       const body=request.postDataJSON();calls.push(body);
       const fulfill=async jobs=>{try{return await route.fulfill({status:200,headers,body:JSON.stringify(payload(jobs))});}catch(_){return;}};
       const query=body.query??body.keywords;
       if(query==='slow'&&++slowCount===1){
         await new Promise(resolve=>held.push(resolve));
         return fulfill([job('Late Slow Fixture')]);
       }
       if(query==='race'){
         await new Promise(resolve=>held.push(resolve));
         return fulfill([job('Late Race Fixture')]);
       }
       if(body.page===2){
         if(++appendCount===1){await new Promise(resolve=>held.push(resolve));return fulfill([job('Late Append Fixture')]);}
         return fulfill([]);
       }
       if(query==='slow')return fulfill([job('Recovered Fixture')]);
       if(query==='latest')return fulfill([job('Latest Fixture')]);
       if(query==='empty')return fulfill([]);
       return fulfill(Array.from({length:8},(_,i)=>job('Initial Fixture '+i,i%2?'Full-time':'Remote')));
     }
     if(url.startsWith(origin+'/')&&Object.hasOwn(files,new URL(url).pathname))return route.continue();
     if(request.isNavigationRequest())externalNavigations.push(url);
     return route.abort();
   });
   await page.goto(origin+'/client/src/jobs/jobs.html?search=developer');
   await page.addStyleTag({content:'.hidden{display:none!important} [hidden]{display:none!important}'});
   const cards=page.locator('#jobs-container .job-card'), count=page.locator('#results-count');
   const titles=()=>cards.locator('h3').allTextContents();
   const waitCount=text=>page.waitForFunction(expected=>document.getElementById('results-count')?.textContent===expected,text,{timeout:20000});
   async function search(query){
     await page.locator('#search-input').fill(query);
     await page.locator('#searchBtn').click();
   }
   await waitCount('8 jobs found');
   assert.equal(await cards.count(),6);
   const first=await titles();
   await page.locator('#pagination button[onclick="handlePageChange(2)"]').first().click();
   assert.equal(await cards.count(),2);
   assert.notDeepEqual(await titles(),first);
   const remote=page.locator('input.filter-checkbox[data-filter="jobType"][value="Remote"]').first();
   await remote.evaluate(el=>el.click());
   assert.equal(await cards.count(),4);
   await remote.evaluate(el=>el.click());
   assert.deepEqual(await titles(),first);

   // Real deadline: hold response headers beyond 12 seconds, then retry the same query.
   const started=Date.now();
   await search('slow');
   await page.waitForFunction(()=>window.__jobAborts.includes('slow'),null,{timeout:20000});
   await waitCount('Search unavailable');
   const elapsed=Date.now()-started;
   assert.ok(elapsed>=11500&&elapsed<20000,`unexpected deadline ${elapsed}ms`);
   assert.equal(await cards.count(),0);
   assert.match(await page.locator('#empty-state h3').textContent(),/unavailable/i);
   assert.equal(calls.filter(x=>x.query==='slow').length,1);
   await page.locator('#searchBtn').click();
   await waitCount('1 job found');
   assert.deepEqual(await titles(),['Recovered Fixture']);
   held.shift()();
   await page.waitForTimeout(250);
   assert.deepEqual(await titles(),['Recovered Fixture']);
   assert.equal(calls.filter(x=>x.query==='slow').length,2);
   console.log('PASS real 12-second deadline, manual same-query recovery, late result ignored: '+elapsed+'ms');

   // Superseded fresh request signals abort and cannot overwrite newer results.
   await search('race');
   await page.waitForFunction(()=>!!pendingSearch);
   const heldDeadline=Date.now()+5000;
   while(!held.length&&Date.now()<heldDeadline)await new Promise(resolve=>setTimeout(resolve,20));
   assert.ok(held.length,'race request was not intercepted');
   await search('latest');
   await waitCount('1 job found');
   await page.waitForFunction(()=>window.__jobAborts.includes('race'));
   await page.waitForFunction(()=>document.querySelector('#jobs-container .job-card h3')?.textContent==='Latest Fixture');
   assert.deepEqual(await titles(),['Latest Fixture']);
   held.shift()();
   await page.waitForTimeout(250);
   assert.deepEqual(await titles(),['Latest Fixture']);

   // Existing legacy global append helper holds page 2, then permits exact page retry.
   const appendStarted=Date.now();
   await page.evaluate(()=>window.loadMoreJobs());
   await waitCount('Could not load more jobs. Please try again.');
   assert.ok(Date.now()-appendStarted>=11500);
   assert.deepEqual(await titles(),['Latest Fixture']);
   assert.equal(await page.evaluate(()=>isLoading),false);
   assert.equal(await page.evaluate(()=>jooblePage),1);
   assert.deepEqual(calls.filter(x=>x.page===2).map(x=>x.page),[2]);
   await page.evaluate(()=>window.loadMoreJobs());
   await page.waitForFunction(()=>!isLoading&&!hasMoreJobs);
   await waitCount('1 job found');
   assert.deepEqual(calls.filter(x=>x.page===2).map(x=>x.page),[2,2]);
   held.shift()();
   await page.waitForTimeout(250);
   assert.deepEqual(await titles(),['Latest Fixture']);
   await search('empty');
   await waitCount('No jobs found');
   assert.equal(await cards.count(),0);
   assert.deepEqual(externalNavigations,[]);
   assert.deepEqual(errors,[]);
   console.log('PASS actual JobCluster jobs page: normal, filters/pagination, timeout, supersession, append retry, genuine empty; synthetic only; width '+(process.env.WIDTH||390));
 } finally {
   for(const release of held)release();
   if(browser)await browser.close();
   server.closeAllConnections();
   await new Promise(resolve=>server.close(resolve));
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
