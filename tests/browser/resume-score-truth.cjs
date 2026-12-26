// Synthetic browser test of the actual legacy upload subtree and source functions.
// Run with NODE_PATH=/path/to/pinned/node_modules node tests/browser/resume-score-truth.cjs.
// The page is fulfilled in-memory, all non-fixture requests are intercepted/blocked.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright-core');
const bundled = require('@sparticuz/chromium');
const repo = path.join(__dirname, '../..');
const client = path.join(repo, 'client');
const source = readFileSync(path.join(client, 'src/pages/dashboard/index.html'), 'utf8');
function piece(a,b) {
    const start = source.indexOf(a);
    const end = source.indexOf(b, start+a.length);
    assert.ok(start >= 0 && end > start, 'exact source markers present');
    return source.slice(start,end);
}
let markup = piece('<!-- Resume Checker Content -->','<!-- Build Resume Section -->');
const active = 'id="section-upload-resume" class="dashboard-section"';
assert.equal(markup.split(active).length,2);
markup = markup.replace(active,'id="section-upload-resume" class="dashboard-section active"');
const inlineStyles = source.match(/<style[^>]*>[\s\S]*?<\/style>/g);
assert.equal(inlineStyles.length,2);
const styles = ['responsive.css','dashboard-styles.css'].map(name =>
    '<style>'+readFileSync(path.join(client,'src/styles',name),'utf8')+'</style>');
const script = [
    'let isProcessing=false, uploadedResumeFile=null, resumeInput, uploadLabel, loadingSection;',
    piece('window.handleFileSelect = function (e)','window.startAnalysis = async function (e)'),
    piece('window.startAnalysis = async function (e)','// HELPER FUNCTIONS'),
    piece('function showLoadingAnimation()','// Display results - Beautiful glassmorphism design with sub-scores'),
    piece('// Display results - Beautiful glassmorphism design with sub-scores','// Show error inside container'),
    piece('function escapeHtml(text) {','        })();')
].join('\n');
assert.ok(!script.includes('</script>'));
const pageHtml = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    styles.join('\n')+inlineStyles.join('\n')+'<style>.hidden{display:none!important}</style>'+
    markup+'<script>'+script+'</script>';
const origin='http://127.0.0.1:8765';
const endpoint='https://jobcluster-6.onrender.com/api/resume/ats';
const oldHistory='[{"id":"prior","analysisResult":{"score":42}}]';

(async()=>{
 const executablePath=await bundled.executablePath();
 for(const valid of [true,false]){
    // Bundled Chromium may use single-process mode: closing its last page can terminate it.
    // Give each case its own fresh browser and storage context, without reopening a closed one.
    const browser=await chromium.launch({executablePath,args:bundled.args.filter(a=>!a.startsWith('--disable-web-security'))});
    try {
        const page=await browser.newPage({viewport:{width:Number(process.env.WIDTH||390),height:844}});
        const posts=[],errors=[];
        page.on('pageerror',error=>errors.push(String(error)));
        const result={success:true,summary:'Fictional evidence only',skills:['Python'],strengths:[],weaknesses:[],suggestions:[]};
        if(valid)result.score=0;
        await page.route('**/*',async route=>{
            const request=route.request();
            if(request.url()===origin+'/score-fixture')return route.fulfill({contentType:'text/html',body:pageHtml});
            if(request.url()===endpoint && request.method()==='POST'){
                posts.push({contentType:request.headers()['content-type'],body:request.postData(),auth:request.headers().authorization});
                return route.fulfill({json:result,headers:{'access-control-allow-origin':origin}});
            }
            return route.abort();
        });
        await page.goto(origin+'/score-fixture');
        await page.evaluate(history=>{
            localStorage.setItem('resumeHistory',history);
            localStorage.setItem('currentResume','{"score":42}');
        },oldHistory);
        await page.waitForTimeout(750); // original delayed listener setup completes
        await page.locator('#resumeUpload').setInputFiles({name:'fictional.txt',mimeType:'text/plain',buffer:Buffer.from('Fictional evidence only; Python synthetic test.')});
        await page.locator('#startAnalysisBtn').click();
        const card=page.locator('#atsResultsCard');
        await card.waitFor({state:'visible'});
        assert.equal((await card.locator('.ats-score-number').textContent()).trim(),valid?'0':'—');
        assert.equal((await card.locator('.ats-score-badge').textContent()).trim(),valid?'Rule-based checklist':'Unavailable');
        assert.deepEqual(await card.locator('.ats-sub-score-value').allTextContents(),Array(4).fill('Not evaluated'));
        assert.equal(await card.locator('.ats-sub-score-bar[style="width: 0%"][aria-hidden="true"]').count(),4);
        assert.equal(await card.locator('.skill-chip').textContent(),'Python');
        assert.match(await card.textContent(),/Fictional evidence only/);
        assert.equal(await page.locator('#startAnalysisBtn span').textContent(),'Find Jobs');
        assert.equal(await page.locator('#startAnalysisBtn').isEnabled(),true);
        assert.equal(await page.locator('#uploadResumeBtn').isEnabled(),true);
        assert.equal(await page.evaluate(()=>isProcessing),false);
        assert.equal(posts.length,1);
        assert.match(posts[0].contentType,/^multipart\/form-data; boundary=/);
        assert.match(posts[0].body,/name="resume"; filename="fictional.txt"/);
        assert.equal(posts[0].auth,undefined);
        const storage=await page.evaluate(()=>({history:localStorage.getItem('resumeHistory'),current:localStorage.getItem('currentResume')}));
        if(valid){
            assert.equal(JSON.parse(storage.history)[0].analysisResult.score,0);
            assert.equal(JSON.parse(storage.history)[1].id,'prior');
            assert.equal(JSON.parse(storage.current).score,0);
        }else{
            assert.equal(storage.history,oldHistory);
            assert.equal(storage.current,null);
        }
        assert.deepEqual(errors,[]);
        console.log('PASS '+(valid?'valid zero':'unavailable score')+' upload/result/persistence case; width '+(process.env.WIDTH||390));
    } finally {await browser.close();}
 }
 console.log('PASS real synthetic file input/FormData, valid zero vs unavailable, truthful rows, retained sections and persistence; width '+(process.env.WIDTH||390));
})().catch(error=>{console.error(error);process.exitCode=1});
