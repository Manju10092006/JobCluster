// Run with NODE_PATH=/path/to/node_modules node tests/browser/job-provider-render.cjs
const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const bundled=require('@sparticuz/chromium');
const origin=process.env.ORIGIN || 'http://127.0.0.1:8765';
const width=Number(process.env.WIDTH || 390);
(async()=>{
 const browser=await chromium.launch({executablePath:await bundled.executablePath(),args:bundled.args.filter(a=>!a.startsWith('--disable-web-security'))});
 try{
 const page=await browser.newPage({viewport:{width,height:844}});
 await page.addInitScript(()=>{window.lucide={createIcons(){}};window.Lenis=class{on(){} raf(){} start(){} stop(){}}});
 const requests=[];
 const job={id:'synthetic-1',title:"Research & Development",company:"O'Connor & Sons",location:'Hyderabad, India',salary:'₹18-25 LPA',type:'Remote',snippet:"Team's research projects",url:'https://example.test/jobs/one?ref=a&source=b',logo:'https://example.test/logo.png'};
 await page.route('**/*',async route=>{
 const url=route.request().url();
 if(url.includes('/api/jobs/search')){requests.push(url);return route.fulfill({json:{success:true,jobs:[job,{id:'synthetic-2',title:'Associate Engineer',company:'Example Company',location:'India',type:'Full-time'}]}});}
 if(url.startsWith(origin+'/'))return route.continue();
 return route.abort();
 });
 await page.goto(origin+'/src/jobs/jobs.html?search=developer&location=India');
 const card=page.locator('.job-card').filter({hasText:job.title});
 await card.waitFor({state:'attached'});
 assert.equal(await card.locator('h3').textContent(),job.title);
 assert.equal(await card.locator('p').textContent(),job.company);
 assert.equal(await card.locator('.badge').textContent(),'Remote');
 assert.equal(await card.locator('.apply-btn').getAttribute('href'),job.url);
 assert.equal(await card.locator('.apply-btn').getAttribute('rel'),'noopener noreferrer');
 const saved=JSON.parse(await card.locator('.save-btn').getAttribute('data-job'));
 assert.equal(saved.title,job.title);assert.equal(saved.company,job.company);assert.equal(saved.description,job.snippet);assert.equal(saved.url,job.url);
 await card.locator('.flex-shrink-0').getByText('O',{exact:true}).waitFor({state:'attached'});
 const other=page.locator('.job-card').filter({hasText:'Associate Engineer'});
 assert.equal(await other.locator('.apply-btn').getAttribute('aria-disabled'),'true');
 assert.equal(await other.locator('.apply-btn').getAttribute('href'),null);
 assert.equal((await other.locator('.flex-shrink-0').textContent()).trim(),'E');
 assert.ok(requests.length>0);
 console.log('PASS rendered normal provider punctuation, dataset, link, missing URL, logo fallback, viewport',width);
 }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
