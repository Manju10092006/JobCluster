// Run with NODE_PATH=/path/to/node_modules node tests/browser/job-search-order.cjs
// URL defaults to local server rooted at client directory.
const {chromium}=require('playwright-core');
const bundled=require('@sparticuz/chromium');
const assert=require('node:assert/strict');
const width=Number(process.env.WIDTH || 390);
const origin=process.env.ORIGIN || 'http://127.0.0.1:8765';
const url=origin+'/src/jobs/jobs.html?search=developer&location=India';
const delay=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
const browser=await chromium.launch({executablePath:await bundled.executablePath(),args:bundled.args.filter(a=>!a.startsWith('--disable-web-security'))});
try {
const page=await browser.newPage({viewport:{width,height:844}});
await page.addInitScript(()=>{window.lucide={createIcons(){}}; window.Lenis=class {on(){} raf(){} start(){} stop(){}}});
const requests=[];
const gates=new Map();
let startupChecks=false;
const job=(title,type='Full-time')=>({title,company:'Synthetic Co',location:'India',type,snippet:'Synthetic listing backend',url:'https://example.test/job'});
await page.route('**/*', async route=>{
 const target=route.request().url();
 if(target.includes('/api/jobs/search')){
  const payload=route.request().postDataJSON();
  const query=payload.query || payload.keywords;
  requests.push(query);
  if(startupChecks || query==='developer') {await route.fulfill({json:{success:true,jobs:[job('Developer initial')]}});return;}
  let release;const wait=new Promise(r=>release=r);gates.set(query,release);
  const result=await wait;
  await route.fulfill(result);return;
 }
 if(target.startsWith(origin+'/')) return route.continue();
 return route.abort();
});
await page.goto(url);
await page.getByText('Developer initial',{exact:true}).waitFor();
await delay(1600);
assert.deepEqual(requests,['developer'],'one initial request even after previous startup timers');
const submit=async q=>{await page.locator('#search-input').fill(q);await page.locator('#search-input').press('Enter');};
const waitGate=async q=>{await page.waitForTimeout(30);for(let i=0;i<100&&!gates.has(q);i++)await delay(20);assert.ok(gates.has(q),'request dispatched: '+q);};
await submit('stale success');await waitGate('stale success');
await submit('latest success');await waitGate('latest success');
gates.get('latest success')({json:{success:true,jobs:[job('Newest result')]}});
await page.getByText('Newest result',{exact:true}).waitFor();
gates.get('stale success')({json:{success:true,jobs:[job('Old result')]}});
await delay(400);
assert.equal(await page.getByText('Newest result',{exact:true}).count(),1);
assert.equal(await page.getByText('Old result',{exact:true}).count(),0);
await submit('stale error');await waitGate('stale error');
await submit('latest second');await waitGate('latest second');
gates.get('latest second')({json:{success:true,jobs:[job('Newest second')]}});
await page.getByText('Newest second',{exact:true}).waitFor();
gates.get('stale error')({status:503,json:{success:false,error:'Unavailable'}});
await delay(400);
assert.equal(await page.getByText('Newest second',{exact:true}).count(),1);
assert.equal(await page.getByText('Search unavailable',{exact:true}).count(),0);
await submit('latest error');await waitGate('latest error');
// Current main returns HTTP200 with an explicit error field on provider failure.
gates.get('latest error')({status:200,json:{success:false,error:'Unavailable',jobs:[]}});
await page.getByText('Search unavailable',{exact:true}).waitFor();
assert.equal(await page.getByText('Newest second',{exact:true}).count(),0);
await submit('genuine empty'); await waitGate('genuine empty');
gates.get('genuine empty')({json:{success:false,jobs:[]}});
await page.getByText('No jobs found',{exact:true}).first().waitFor();
assert.equal(await page.getByText('Search unavailable',{exact:true}).count(),0);
await submit('deduplicated');await waitGate('deduplicated');await page.locator('#search-input').press('Enter');await delay(100);
assert.equal(requests.filter(q=>q==='deduplicated').length,1);
gates.get('deduplicated')({json:{success:true,jobs:[job('Deduplicated result')]}});
await page.getByText('Deduplicated result',{exact:true}).waitFor();
startupChecks=true;
for(const [suffix,expected,location] of [
 ['?skills=Python,SQL&location=Hyderabad','Python SQL','Hyderabad'],
 ['?category=Software%20Engineering','javascript react node backend','India'],
 ['?q=analyst&location=Pune','analyst','Pune'],
 ['?role=intern&location=Chennai','intern','Chennai'],
 ['','developer','India']
]){
 const before=requests.length;
 await page.goto(origin+'/src/jobs/jobs.html'+suffix);
 await page.getByText('Developer initial',{exact:true}).waitFor();
 assert.equal(await page.locator('#search-input').inputValue(),expected);
 assert.equal(await page.locator('#location-input').inputValue(),location);
 await delay(1100);
 assert.deepEqual(requests.slice(before),[expected]);
}
console.log('PASS',width,requests);
} finally {await browser.close()}
})().catch(err=>{console.error(err);process.exitCode=1});
