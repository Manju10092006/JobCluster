// Run with NODE_PATH=/path/to/node_modules node tests/browser/job-search-filters.cjs
// Requires a loopback static server rooted at client on port 8765.
// External requests are intercepted or blocked; all listings are synthetic.
const {chromium}=require('playwright-core');
const bundled=require('@sparticuz/chromium');
const assert=require('node:assert/strict');
const width=Number(process.env.WIDTH || 390);
const origin=process.env.ORIGIN || 'http://127.0.0.1:8765';
assert.equal(new URL(origin).hostname,'127.0.0.1','Only loopback fixtures are supported');
const url=origin+'/src/jobs/jobs.html';
const job=(title,type,snippet='Synthetic listing')=>({title,company:'Synthetic Co',location:'India',type,snippet,url:'https://example.test/job'});
const initial=[
 ...Array.from({length:8},(_,i)=>job('Remote '+(i+1),'Remote')),
 ...Array.from({length:2},(_,i)=>job('Hybrid '+(i+1),'Hybrid')),
 ...Array.from({length:3},(_,i)=>job('Full-time '+(i+1),'Full-time')),
 ...Array.from({length:2},(_,i)=>job('Internship '+(i+1),'Internship')),
];
const typedFixture=[
 job('Missing type',undefined), job('Blank type',''), job('Whitespace type','  '),
 job('Null type',null), job('Non-string type',42), job('Provider label',' Contract - provider label '),
 job('Known full-time',' Full-time '), job('Known remote',' remote '),
 job('Known hybrid','Hybrid'), job('Known internship','Internship'), job('Known on-site','On-site'),
];
const changed=[job('Next internship 1','Internship'),job('Next remote','Remote'),job('Next internship 2','Internship')];
const categoryResults=[
 job('Category remote backend','Remote','backend'),
 job('Unrelated remote nurse','Remote','nursing'),
 job('Category hybrid backend','Hybrid','backend'),
];
const hostile='<img src=x onerror="window.__filterInjected=1">';
const invalidType='Remote"][';
const delay=ms=>new Promise(r=>setTimeout(r,ms));

(async()=>{
const browser=await chromium.launch({executablePath:await bundled.executablePath(),args:bundled.args.filter(a=>!a.startsWith('--disable-web-security'))});
try{
 const page=await browser.newPage({viewport:{width,height:844}});
 const errors=[];
 page.on('pageerror',err=>errors.push(err.message));
 await page.addInitScript(()=>{window.lucide={createIcons(){}};window.Lenis=class{on(){}raf(){}start(){}stop(){}};window.tailwind={};});
 const requests=[];
 const savedRequests=[];
 await page.route('**/*',async route=>{
  const target=route.request().url();
  if(target.includes('/api/saved-jobs')){
   const headers={'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Headers':'Authorization, Content-Type','Access-Control-Allow-Methods':'GET, POST, OPTIONS'};
   if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers});
   if(route.request().method()==='POST'){
    savedRequests.push(route.request().postDataJSON());
    return route.fulfill({headers,json:{success:true,saved:true}});
   }
   return route.fulfill({headers,json:{success:true,jobs:[]}});
  }
  if(target.includes('/api/jobs/search')){
   const payload=route.request().postDataJSON();
   const query=payload.query ?? payload.keywords;
   requests.push(query);
   const jobs=query==='type evidence'?typedFixture:query==='different search'?changed:query==='javascript react node backend'?(payload.location==='Pune'?[job('Category remote backend Pune','Remote','backend'),...categoryResults.slice(1)]:categoryResults):query===hostile.toLowerCase()||query==='constructor'?[job('Category match','Full-time',query)]:initial;
   return route.fulfill({json:{success:true,jobs}});
  }
  if(target.startsWith(origin+'/'))return route.continue();
  return route.abort();
 });
 const results=page.locator('#results-count');
 const titles=()=>page.locator('#jobs-container .job-card h3').allTextContents();
 // Exact values rather than text matching, for Full-time/Hybrid/Remote/Internship.
 const option=type=>page.locator('input.filter-checkbox[data-filter="jobType"][value="'+type+'"]');
 const activePage=()=>page.locator('#pagination .active-page').textContent();
 const expectCount=async value=>{await page.waitForFunction(v=>document.getElementById('results-count').textContent===v,value);};
 // Initial URL option applied before first render; exact first six and remaining two.
 await page.goto(url+'?search=developer&jobType=Remote');
 await expectCount('8 jobs found');
 assert.equal(await option('Remote').isChecked(),true);
 assert.equal(await page.getByRole('button',{name:'Remove Remote',exact:true}).count(),1);
 assert.deepEqual(await titles(),Array.from({length:6},(_,i)=>'Remote '+(i+1)));
 assert.equal((await activePage()).trim(),'1');
 const beforePagination=requests.length;
 await page.locator('#pagination').getByRole('button',{name:'2',exact:true}).click();
 assert.deepEqual(await titles(),['Remote 7','Remote 8']);
 assert.equal((await activePage()).trim(),'2');
 assert.equal(await page.locator('#pagination').getByRole('button',{name:'❯',exact:true}).isDisabled(),true);
 await page.locator('#pagination').getByRole('button',{name:'❮',exact:true}).click();
 assert.deepEqual(await titles(),Array.from({length:6},(_,i)=>'Remote '+(i+1)));
 assert.equal((await activePage()).trim(),'1');
 assert.equal(await page.locator('#pagination').getByRole('button',{name:'❮',exact:true}).isDisabled(),true);
 assert.equal(requests.length,beforePagination,'numbered controls are local only');
 await page.locator('#pagination').getByRole('button',{name:'2',exact:true}).click();
 await option('Hybrid').check();
 await expectCount('10 jobs found');
 assert.equal((await activePage()).trim(),'1','changing filters resets pagination');
 await option('Remote').uncheck();
 await expectCount('2 jobs found');
 assert.deepEqual(await titles(),['Hybrid 1','Hybrid 2']);
 assert.equal(await page.locator('#pagination button').count(),0);
 await option('Internship').check();
 await expectCount('4 jobs found');
 assert.deepEqual(await titles(),['Hybrid 1','Hybrid 2','Internship 1','Internship 2']);
 const beforeTag=requests.length;
 await page.getByRole('button',{name:'Remove Hybrid',exact:true}).click();
 await expectCount('2 jobs found');
 assert.equal(await option('Hybrid').isChecked(),false);
 assert.deepEqual(await titles(),['Internship 1','Internship 2']);
 assert.equal(requests.length,beforeTag+1);
 // A subsequent server search keeps the selected type and does not restore stale results.
 await page.locator('#search-input').fill('different search');
 await page.locator('#search-input').press('Enter');
 await page.waitForFunction(()=>document.querySelector('#jobs-container h3')?.textContent==='Next internship 1');
 assert.deepEqual(await titles(),['Next internship 1','Next internship 2']);
 assert.equal(await option('Internship').isChecked(),true);
 assert.equal(await results.textContent(),'2 jobs found');
 // Empty selection result then a direct checkbox change recovers without fetching.
 await option('Internship').uncheck();
 await option('Full-time').check();
 await expectCount('No jobs found');
 assert.deepEqual(await titles(),[]);
 assert.equal(await page.locator('#empty-state h3').textContent(),'No jobs found');
 assert.equal(await page.locator('#pagination button').count(),0);
 await option('Full-time').uncheck();
 await option('Remote').check();
 await expectCount('1 job found');
 assert.deepEqual(await titles(),['Next remote']);
 // Category entry and a location-only retry retain category/Remote filtering.
 // A genuinely different keyword search clears only the old category metadata.
 await page.goto(url+'?'+new URLSearchParams({category:'Software Engineering',jobType:'Remote'}));
 await expectCount('1 job found');
 assert.deepEqual(await titles(),['Category remote backend']);
 assert.ok((await page.locator('#active-filters').textContent()).includes('Software Engineering'));
 const beforeLocation=requests.length;
 await page.locator('#location-input').fill('Pune');
 await page.locator('#location-input').press('Enter');
 await page.waitForFunction(()=>document.querySelector('#jobs-container h3')?.textContent==='Category remote backend Pune');
 assert.deepEqual(await titles(),['Category remote backend Pune']);
 assert.equal(requests.length,beforeLocation+1);
 assert.ok((await page.locator('#active-filters').textContent()).includes('Software Engineering'));
 assert.equal(await option('Remote').isChecked(),true);
 await page.locator('#search-input').fill('different search');
 await page.locator('#search-input').press('Enter');
 await page.waitForFunction(()=>document.querySelector('#jobs-container h3')?.textContent==='Next remote');
 assert.deepEqual(await titles(),['Next remote']);
 assert.equal(await results.textContent(),'1 job found');
 assert.equal(await option('Remote').isChecked(),true);
 assert.deepEqual(await page.locator('#active-filters button').evaluateAll(buttons=>buttons.map(b=>b.getAttribute('aria-label'))),['Remove Remote']);
 // Existing legacy URL semantics: On-site means non-remote, not an invented checkbox.
 await page.goto(url+'?search=developer&jobType=On-site');
 await expectCount('7 jobs found');
 assert.deepEqual(await titles(),['Hybrid 1','Hybrid 2','Full-time 1','Full-time 2','Full-time 3','Internship 1']);
 await page.getByRole('button',{name:'Remove On-site',exact:true}).click();
 await expectCount('15 jobs found');
 assert.equal(await page.locator('#active-filters button').count(),0);
 // Unknown selector fragments are ignored, known URL values still select exactly.
 const unknown=new URLSearchParams({search:'developer',jobType:invalidType,experience:hostile,companyType:'Startup',industry:'Software'});
 await page.goto(url+'?'+unknown);
 await expectCount('15 jobs found');
 assert.equal(await page.locator('input[data-filter="jobType"]:checked').count(),0);
 assert.equal(await page.locator('input[data-filter="experience"]:checked').count(),0);
 assert.equal(await page.locator('input[data-filter="companyType"][value="Startup"]').isChecked(),true);
 assert.equal(await page.locator('input[data-filter="industry"][value="Software"]').isChecked(),true);
 assert.equal(await page.locator('#active-filters button[onclick]').count(),0);
 assert.equal(await page.locator('#active-filters img').count(),0);
 // Hostile category fallback remains literal DOM text, even when removed.
 for(const category of [hostile,'constructor']){
  await page.goto(url+'?'+new URLSearchParams({category}));
  await expectCount('1 job found');
  assert.deepEqual(await titles(),['Category match']);
  const chips=page.locator('#active-filters');
  assert.ok((await chips.textContent()).includes(category));
  assert.equal(await chips.locator('img,script,[onerror],button[onclick]').count(),0);
  assert.equal(await page.evaluate(()=>window.__filterInjected),undefined);
  const beforeChips=await chips.locator('button').count();
  await page.getByRole('button',{name:'Remove '+category,exact:true}).first().click();
  await page.waitForFunction(n=>document.querySelectorAll('#active-filters button').length===n-1,beforeChips);
  assert.equal(await chips.locator('img,script,[onerror],button[onclick]').count(),0);
 }
 // PR8's provider envelope preserves blank, whitespace and non-string types.
 // The UI must not invent Full-time or classify unfamiliar labels as On-site.
 await page.goto(url+'?search=type%20evidence');
 await expectCount('11 jobs found');
 assert.deepEqual(await titles(),['Missing type','Blank type','Whitespace type','Null type','Non-string type','Provider label']);
 const cards=page.locator('#jobs-container .job-card');
 const labels=await cards.evaluateAll(entries=>entries.map(card=>card.querySelector('.ri-briefcase-line').parentElement.textContent.trim()));
 assert.deepEqual(labels,['Not specified','Not specified','Not specified','Not specified','Not specified','Contract - provider label']);
 const savedTypes=await cards.evaluateAll(entries=>entries.map(card=>JSON.parse(card.querySelector('.save-btn').dataset.job).jobType));
 assert.deepEqual(savedTypes,['','','','','','Contract - provider label']);
 // Disposable fake token and intercepted local fixture: no real login or save.
 await page.evaluate(()=>localStorage.setItem('jc_token','synthetic-test-token'));
 await cards.first().locator('.save-btn').click();
 await page.waitForFunction(()=>document.querySelector('#jobs-container .save-btn')?.classList.contains('saved'));
 assert.equal(savedRequests.length,1);
 assert.equal(savedRequests[0].job.jobType,'');
 await page.evaluate(()=>localStorage.removeItem('jc_token'));
 await option('Full-time').check();
 await expectCount('1 job found');
 assert.deepEqual(await titles(),['Known full-time']);
 await option('Full-time').uncheck();
 await option('Remote').check();
 await expectCount('1 job found');
 assert.deepEqual(await titles(),['Known remote']);
 await page.goto(url+'?search=type%20evidence&jobType=On-site');
 await expectCount('4 jobs found');
 assert.deepEqual(await titles(),['Known full-time','Known hybrid','Known internship','Known on-site']);
 // The page has numbered local pagination, not a visible load-more control.
 assert.equal(await page.locator('#load-more-btn').count(),0);
 assert.deepEqual(errors,[],'no uncaught errors for synthetic filter scenarios');
 console.log('PASS',width,'job type, numbered pagination, changed search, exact URL options and inert category tags',requests);
}finally{await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1});
