// Actual isolated city/skill browser regression; no external requests leave Playwright routing.
// Run against the exact staged candidate with loopback client server, at WIDTH=390 and 1440.
const { chromium } = require('playwright-core');
const bundled = require('@sparticuz/chromium');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const width = Number(process.env.WIDTH || 390);
const origin = process.env.ORIGIN || 'http://127.0.0.1:8765';
const parsedOrigin = new URL(origin);
assert.equal(parsedOrigin.hostname,'127.0.0.1','Only loopback fixtures are supported');
assert.equal(parsedOrigin.protocol,'http:');
assert.equal(parsedOrigin.origin,origin);
const client = path.join(__dirname,'../../client');
const source = readFileSync(path.join(client,'src/pages/dashboard/index.html'),'utf8');
const jobPage = origin+'/src/jobs/jobs.html';
const dashboardDir = origin+'/src/pages/dashboard/';
const cityFixture = dashboardDir+'city-context-fixture.html';
const resumeFixture = dashboardDir+'resume-context-fixture.html';
const jobsEndpoint = 'https://jobcluster-1.onrender.com/api/jobs/search';
const fixtureSearchEndpoints = [jobsEndpoint, origin+'/api/jobs/search'];
const atsEndpoint = 'https://jobcluster-6.onrender.com/api/resume/ats';
const skill = 'fictional-skill-context-47';
const staleCity = 'Delhi';

function piece(a,b) {
    const start=source.indexOf(a),end=source.indexOf(b,start+a.length);
    assert.ok(start>=0 && end>start,'exact source markers present');
    return source.slice(start,end);
}
function section(markup,id) {
    const marker='id="'+id+'" class="dashboard-section"';
    assert.equal(markup.split(marker).length,2);
    return markup.replace(marker,marker.slice(0,-1)+' active"');
}
const inlineStyles=source.match(/<style[^>]*>[\s\S]*?<\/style>/g);
assert.equal(inlineStyles.length,2);
const styles=['responsive.css','dashboard-styles.css'].map(name=>
    '<style>'+readFileSync(path.join(client,'src/styles',name),'utf8')+'</style>');
function fixtureHtml(markup,script) {
    assert.ok(!script.includes('</script>'));
    return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
        styles.join('\n')+inlineStyles.join('\n')+'<style>.hidden{display:none!important}</style>'+
        markup+'<script>'+script+'</script>';
}
// Mount the exact dashboard Find Jobs subtree and its actual source IIFE, excluding unrelated
// private dashboard/account scripts. The original city card click performs the navigation.
const cityMarkup=section(piece('<!-- Find Jobs Section -->','<!-- Resume Analysis Results Panel -->'),'section-find-jobs');
const cityScriptWithTag=piece('<!-- Find Jobs Script -->','<!-- Global Auth: Extract token from URL');
const cityScript=cityScriptWithTag.match(/<script>([\s\S]*?)<\/script>/)[1];
const cityHtml=fixtureHtml(cityMarkup,cityScript);
// Use the same exact dashboard subtree/function extraction as resume-score-truth.cjs.
const resumeMarkup=section(piece('<!-- Resume Checker Content -->','<!-- Build Resume Section -->'),'section-upload-resume');
const resumeScript=[
    'let isProcessing=false, uploadedResumeFile=null, resumeInput, uploadLabel, loadingSection;',
    piece('window.handleFileSelect = function (e)','window.startAnalysis = async function (e)'),
    piece('window.startAnalysis = async function (e)','// HELPER FUNCTIONS'),
    piece('function showLoadingAnimation()','// Display results - Beautiful glassmorphism design with sub-scores'),
    piece('// Display results - Beautiful glassmorphism design with sub-scores','// Show error inside container'),
    piece('function escapeHtml(text) {','        })();')
].join('\n');
const resumeHtml=fixtureHtml(resumeMarkup,resumeScript);
const job=(title,location,type,snippet)=>({title,company:'Synthetic Co',location,type,snippet,url:'https://example.test/job'});
const delhi=Array.from({length:6},(_,i)=>job('Delhi '+(i+1),'Delhi','Remote','backend '+skill));
const pune=Array.from({length:8},(_,i)=>job('Pune '+(i+1),'Pune','Remote','backend '+skill));
const listings=[
    ...delhi,...pune,
    job('Pune no matching skill','Pune','Remote','backend Ruby'),
    job('Pune full time','Pune','Full-time','backend '+skill),
    job('Delhi no matching skill','Delhi','Remote','backend Ruby')
];
assert.equal(listings.length,17);

async function browserFixture(executablePath,run) {
    const browser=await chromium.launch({executablePath,args:bundled.args.filter(a=>!a.startsWith('--disable-web-security'))});
    try {
        const page=await browser.newPage({viewport:{width,height:844}});
        const requests=[],uploads=[],errors=[];
        page.on('pageerror',error=>errors.push(String(error)));
        await page.addInitScript(()=>{window.lucide={createIcons(){}};window.Lenis=class{on(){}raf(){}start(){}stop(){}};window.tailwind={};});
        await page.route('**/*',async route=>{
            const req=route.request(),target=req.url();
            if(target===cityFixture)return route.fulfill({contentType:'text/html',body:cityHtml});
            if(target===resumeFixture)return route.fulfill({contentType:'text/html',body:resumeHtml});
            if([...fixtureSearchEndpoints,atsEndpoint].includes(target) && req.method()==='OPTIONS'){
                return route.fulfill({status:204,headers:{'access-control-allow-origin':origin,'access-control-allow-methods':'POST, OPTIONS','access-control-allow-headers':'content-type'}});
            }
            if(fixtureSearchEndpoints.includes(target) && req.method()==='POST'){
                const payload=req.postDataJSON();
                requests.push({url:target,payload,auth:req.headers().authorization});
                const query=payload.query ?? payload.keywords;
                if(query==='fixture-unavailable')return route.fulfill({status:503,json:{success:false,error:'synthetic unavailable'},headers:{'access-control-allow-origin':origin}});
                const jobs=query==='fixture-empty'?[]:payload.location==='Delhi'
                    ?listings.filter(j=>j.location==='Delhi'):listings;
                return route.fulfill({json:{success:true,jobs},headers:{'access-control-allow-origin':origin}});
            }
            if(target===atsEndpoint && req.method()==='POST'){
                uploads.push({body:req.postData(),auth:req.headers().authorization});
                return route.fulfill({json:{success:true,score:0,summary:'Fictional fixture only',skills:[skill],strengths:[],weaknesses:[],suggestions:[]},headers:{'access-control-allow-origin':origin}});
            }
            if(target.startsWith(origin+'/'))return route.continue();
            return route.abort();
        });
        const f={
            page,requests,uploads,
            count:async value=>page.waitForFunction(v=>document.getElementById('results-count')?.textContent===v,value),
            titles:()=>page.locator('#jobs-container .job-card h3').allTextContents(),
            cityChip:()=>page.getByRole('button',{name:'Remove City: Pune',exact:true}),
            skillsChip:()=>page.getByRole('button',{name:'Remove Resume skills',exact:true}),
            seed:async()=>page.evaluate(([city,token])=>{
                localStorage.setItem('selected_city',city);
                localStorage.setItem('resume_skills',JSON.stringify([token]));
            },[staleCity,skill]),
            assertMarkers:async (city,withSkills)=>{
                await page.waitForURL(url=>url.pathname==='/src/jobs/jobs.html');
                const url=new URL(page.url());
                assert.equal(url.searchParams.get('cityContext'),city);
                assert.equal(url.searchParams.get('resumeContext'),withSkills?'1':null);
                assert.ok(!url.href.includes(skill));
                assert.equal(await page.evaluate(()=>localStorage.getItem('selected_city')),staleCity,'stale legacy value is never a hidden filter or rewritten');
            },
            search:async(value)=>{
                await page.locator('#search-input').fill(value);
                await page.locator('#search-input').press('Enter');
            }
        };
        await run(f);
        assert.ok(requests.length>0);
        for(const {url,payload,auth} of requests){
            assert.ok(!url.includes(skill)&&!JSON.stringify(payload).includes(skill),'stored skills must not enter a search payload');
            assert.equal(auth,undefined,'no real account used');
            const keys=Object.keys(payload).sort();
            assert.ok(JSON.stringify(keys)===JSON.stringify(['location','query'])||JSON.stringify(keys)===JSON.stringify(['keywords','location','page']),'existing search request fields only');
        }
        assert.deepEqual(errors,[],'no uncaught page errors');
    } finally { await browser.close(); }
}

(async()=>{
    const executablePath=await bundled.executablePath();
    await browserFixture(executablePath,async f=>{
        const p=f.page;
        await p.goto(cityFixture);
        await f.seed();
        // Actual dashboard source handler, not a constructed jobs URL.
        await p.locator('[data-city="Pune"]').click();
        await f.assertMarkers('Pune',true);
        await f.count('9 jobs found');
        assert.equal(f.requests[0].payload.query ?? f.requests[0].payload.keywords,'developer');
        assert.equal(f.requests[0].payload.location,'India');
        assert.deepEqual(await f.titles(),pune.slice(0,6).map(j=>j.title));
        assert.equal(await f.cityChip().count(),1);
        assert.equal(await f.skillsChip().count(),1);
        assert.ok(!(await p.locator('#active-filters').textContent()).includes(skill),'chip must not expose stored text');
        const remote=p.locator('input.filter-checkbox[data-filter="jobType"][value="Remote"]');
        await remote.check();await f.count('8 jobs found');
        const beforePage=f.requests.length;
        await p.locator('#pagination').getByRole('button',{name:'2',exact:true}).click();
        assert.deepEqual(await f.titles(),['Pune 7','Pune 8']);
        assert.equal(await p.locator('#results-count').textContent(),'8 jobs found');
        assert.equal(f.requests.length,beforePage,'pagination is local only');
        // Exercise city chip removal independently, retaining the explicit local skill context.
        const beforeChip=f.requests.length;
        await f.cityChip().click();await f.count('14 jobs found');
        await f.assertMarkers(null,true);
        assert.equal(f.requests.length,beforeChip,'context chip removal is local');
        assert.equal((await p.locator('#pagination .active-page').textContent()).trim(),'1');
        // Re-enter through actual city card so location-only override has live city context.
        await p.goto(cityFixture);
        await p.locator('[data-city="Pune"]').click();
        await f.assertMarkers('Pune',true);await f.count('9 jobs found');
        await remote.check();await f.count('8 jobs found');
        await p.locator('#location-input').fill('Delhi');
        await p.locator('#location-input').press('Enter');await f.count('6 jobs found');
        await f.assertMarkers(null,true);
        assert.deepEqual(await f.titles(),delhi.map(j=>j.title));
        assert.equal(await f.cityChip().count(),0);
        assert.equal(await f.skillsChip().count(),1);
        assert.equal(await remote.isChecked(),true);
        assert.equal(f.requests.at(-1).payload.location,'Delhi');
        const beforeRemove=f.requests.length;
        await f.skillsChip().click();await f.count('7 jobs found');
        assert.equal(f.requests.length,beforeRemove,'skills chip removal is local');
        await f.assertMarkers(null,false);
        // Direct jobs entry must ignore old global storage values, and clear-all resets both chips.
        await p.goto(jobPage+'?search=developer');await f.count('17 jobs found');
        assert.equal(await f.cityChip().count(),0);assert.equal(await f.skillsChip().count(),0);
        // Intersect real category/Remote URL behavior with an explicit local context.
        await p.goto(jobPage+'?'+new URLSearchParams({category:'Software Engineering',jobType:'Remote',cityContext:'Pune',resumeContext:'1'}));
        await f.count('8 jobs found');
        assert.ok((await p.locator('#active-filters').textContent()).includes('Software Engineering'));
        assert.equal(await remote.isChecked(),true);
        await p.getByRole('button',{name:'Clear All',exact:true}).click();await f.count('17 jobs found');
        await f.assertMarkers(null,false);
        assert.equal(await f.cityChip().count(),0);assert.equal(await f.skillsChip().count(),0);
        await f.search('fixture-unavailable');await f.count('Search unavailable');
        assert.equal(await p.locator('#jobs-container .job-card').count(),0);
        await f.search('fixture-empty');await f.count('No jobs found');
        assert.equal(await p.locator('#jobs-container .job-card').count(),0);
        assert.equal(await p.locator('#empty-state h3').textContent(),'No jobs found');
        console.log('PASS actual dashboard city click, mixed pagination, Remote/category, local context removal, location override, clear, stale isolation, unavailable/empty, query privacy; width '+width);
    });
    await browserFixture(executablePath,async f=>{
        const p=f.page;
        await p.goto(resumeFixture);await f.seed();
        await p.waitForTimeout(750); // same original legacy delayed listener setup as resume-score-truth
        await p.locator('#resumeUpload').setInputFiles({name:'fictional.txt',mimeType:'text/plain',buffer:Buffer.from('Fictional fixture only.')});
        await p.locator('#startAnalysisBtn').click();
        await p.locator('#atsResultsCard').waitFor({state:'visible'});
        await p.waitForFunction(()=>document.querySelector('#startAnalysisBtn span')?.textContent==='Find Jobs');
        assert.equal(f.uploads.length,1);
        assert.equal(f.uploads[0].auth,undefined);
        // Actual post-analysis button click must request only explicit local skill context.
        await p.locator('#startAnalysisBtn').click();
        await f.assertMarkers(null,true);await f.count('15 jobs found');
        assert.equal(await f.cityChip().count(),0);assert.equal(await f.skillsChip().count(),1);
        assert.equal(f.requests[0].payload.location,'India');
        assert.ok(!(f.requests[0].payload.query ?? f.requests[0].payload.keywords).includes(skill));
        console.log('PASS actual synthetic analysis Find Jobs click, marker isolation and skill privacy; width '+width);
    });
})().catch(error=>{console.error(error);process.exitCode=1});
