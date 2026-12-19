const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { resolve, sep, extname } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const root = resolve(__dirname, '../../client');
const front = 'http://localhost:8080';
const token = 'isolated-fixture-not-a-real-token';
const job = { id:'fixture-1', jobId:'fixture-1', title:'Synthetic Developer', company:'Fixture company', location:'India', type:'Full-time', description:'Synthetic test listing.', snippet:'Synthetic test listing.', link:'https://example.invalid/job' };
const mime = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg','.webp':'image/webp'};
(async () => {
  const runtime = process.env.CHROMIUM_RUNTIME ? (await import(process.env.CHROMIUM_RUNTIME)).default : null;
  const browser = await chromium.launch(runtime ? { executablePath:await runtime.executablePath(), args:runtime.args } : {});
  try {
    const page = await browser.newPage({ viewport:{width:1280,height:900}, reducedMotion:'reduce' });
    const search = [], saved = [], bad = [], errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', async route => {
      const req = route.request(), u = new URL(req.url());
      const api = u.origin === front || u.origin === 'https://jobcluster-1.onrender.com';
      const headers = {'access-control-allow-origin':front,'access-control-allow-headers':'authorization, content-type','access-control-allow-methods':'GET, POST, OPTIONS'};
      if (api && ['/api/jobs/search','/api/saved-jobs'].includes(u.pathname)) {
        if (req.method()==='OPTIONS') return route.fulfill({status:204,headers});
        if (u.pathname.endsWith('/search') && req.method()==='POST') {
          search.push({origin:u.origin,body:req.postDataJSON()});
          return route.fulfill({headers,json:{success:true,jobs:[job],totalCount:1}});
        }
        if (u.pathname.endsWith('/saved-jobs') && req.method()==='GET') {
          const auth=(await req.allHeaders()).authorization;
          saved.push({origin:u.origin,synthetic:auth==='Bearer '+token});
          return route.fulfill({headers,status:auth==='Bearer '+token?200:401,json:{success:auth==='Bearer '+token,jobs:[job]}});
        }
        return route.abort();
      }
      if (u.origin !== front) return route.abort();
      const path = resolve(root, '.' + decodeURIComponent(u.pathname === '/' ? '/src/pages/index.html' : u.pathname));
      if (!path.startsWith(root + sep)) return route.abort();
      try { return route.fulfill({body:await readFile(path),contentType:mime[extname(path)]}); }
      catch { bad.push(u.pathname); return route.fulfill({status:404}); }
    });
    await page.addInitScript(key => localStorage.setItem('jc_token',key),token);
    await page.goto(front+'/',{waitUntil:'domcontentloaded'});
    const cta = page.locator('a[href*="search=developer"]');
    assert.ok(await cta.isVisible());
    await cta.evaluate(anchor => anchor.click());
    await page.waitForURL('**/src/jobs/jobs.html*');
    await page.getByText(job.title,{exact:true}).first().waitFor({state:'visible',timeout:10000});
    assert.ok(search.some(s=>(s.body.query??s.body.keywords)==='developer'&&s.body.location==='India'));
    console.log('PASS landing CTA carried developer/India and rendered fixture result; requests:',JSON.stringify(search));
    const savedLink = page.getByRole('link',{name:'Saved Jobs',exact:true});
    assert.ok(await savedLink.isVisible());
    assert.equal(await savedLink.getAttribute('href'),'saved-jobs.html');
    await savedLink.evaluate(anchor => anchor.click());
    await page.waitForURL('**/src/jobs/saved-jobs.html');
    await page.getByText(job.title,{exact:true}).first().waitFor({state:'visible',timeout:10000});
    assert.ok(saved.some(s=>s.synthetic));
    console.log('PASS visible Saved Jobs link rendered fixture with synthetic authorization; calls:',JSON.stringify(saved));
    console.log('Local 404s:',JSON.stringify([...new Set(bad)]),'page errors:',JSON.stringify(errors));
  } finally { await browser.close(); }
})().catch(e=>{ console.error(e);process.exitCode=1; });
