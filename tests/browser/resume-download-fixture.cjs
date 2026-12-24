'use strict';
const { chromium }=require('playwright-core');
const fs=require('node:fs/promises');
const path=require('node:path');
const http=require('node:http');
const assert=require('node:assert/strict');
(async()=>{
 const script=await fs.readFile(path.join(__dirname,'../../client/src/components/resume-history.js'));
 const server=http.createServer((req,res)=>{
 if(req.url==='/resume-history.js'){res.setHeader('Content-Type','text/javascript');res.end(script);}
 else {res.setHeader('Content-Type','text/html');res.end('<button id="get" onclick="downloadResume(\'fixture-entry\')">Download</button><script src="/resume-history.js"></script>');}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
 const base='http://127.0.0.1:'+server.address().port;
 const packaged=require('@sparticuz/chromium'); browser=await chromium.launch({executablePath:await packaged.executablePath(),headless:true,args:packaged.args.filter(a=>!a.startsWith('--disable-web-security'))});
 const page=await browser.newPage({acceptDownloads:true});let success=true,requests=0;const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async route=>{
 const req=route.request(),url=req.url();
 if(url.startsWith(base+'/'))return route.continue();
 if(url==='https://jobcluster-6.onrender.com/api/resume/download/fixture-entry'){
 const headers={'Access-Control-Allow-Origin':base,'Access-Control-Allow-Headers':'authorization','Access-Control-Allow-Methods':'GET, OPTIONS','Access-Control-Expose-Headers':'Content-Disposition'};
 if(req.method()==='OPTIONS')return route.fulfill({status:204,headers});
 assert.equal(req.headers().authorization,'Bearer synthetic-browser-token');requests++;
 return route.fulfill({status:success?200:404,headers:{...headers,'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="resume.txt"'},body:'Synthetic browser download.'});
 }
 return route.abort();
 });
 await page.goto(base+'/');
 await page.evaluate(()=>localStorage.setItem('jc_token','synthetic-browser-token'));
 const pending=page.waitForEvent('download');await page.locator('#get').click();const download=await pending;
 assert.equal(download.suggestedFilename(),'resume.txt');const body=await fs.readFile(await download.path(),'utf8');assert.equal(body,'Synthetic browser download.');
 success=false;const dialog=page.waitForEvent('dialog');const pendingClick=page.locator('#get').click();const d=await dialog;assert.match(d.message(),/not available/);await d.dismiss();await pendingClick;
 assert.equal(requests,2);assert.deepEqual(errors,[]);console.log('Actual script: authenticated download and unavailable-original message passed in Chromium.');
 }finally{if(browser)await browser.close();await new Promise(r=>server.close(r));}
})().catch(e=>{console.error(e);process.exitCode=1;});
