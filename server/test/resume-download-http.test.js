'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { before, after, test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes, randomInt } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const secret = randomBytes(32).toString('hex');
const root = path.join(__dirname, '../uploads');
const basename = 'resume-' + Date.now() + '-' + randomInt(1, 1000000000) + '.txt';
const fixture = path.join(root, basename);
const sample = 'Synthetic résumé download fixture.';
const modelPath = require.resolve('../models/ResumeHistory');
const rows = [{ _id: 'entry-a', userId: 'synthetic-a', storedFilepath: basename },
    { _id: 'entry-cache', userId: 'synthetic-a', storedFilepath: '' }];
let server, origin, created=false, priorSecret;
before(async () => {
    priorSecret=process.env.JWT_SECRET;
    process.env.JWT_SECRET = secret;
    await fs.mkdir(root, { recursive:true });
    await fs.writeFile(fixture, sample, { flag:'wx', mode:0o600 });
    created=true;
    require.cache[modelPath] = { id:modelPath, filename:modelPath, loaded:true, exports:{
        findOne(query) { return { async lean() {
            return rows.find(row=>row.userId===query.userId && row._id===query._id);
        } }; }
    } };
    const app=express();
    app.use('/api/resume', require('../routes/resumeHistoryRoutes'));
    server=app.listen(0,'127.0.0.1');
    await once(server,'listening');
    origin='http://127.0.0.1:'+server.address().port+'/api/resume/download/';
});
after(async () => {
    if(server) await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
    if(created) await fs.unlink(fixture);
    delete require.cache[modelPath];
    if(priorSecret===undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET=priorSecret;
});
function read(id,user) {
    return fetch(origin+id,{headers:user?{Authorization:'Bearer '+jwt.sign({id:user},secret,{expiresIn:'2m'})}:{}});
}
test('owner can retrieve an original only as a private attachment',async()=>{
    const res=await read('entry-a','synthetic-a');
    assert.equal(res.status,200);
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.equal(res.headers.get('x-content-type-options'),'nosniff');
    assert.match(res.headers.get('content-disposition'),/attachment; filename="resume.txt"/);
    assert.equal(res.headers.get('access-control-expose-headers'),'Content-Disposition');
    assert.equal(res.headers.get('content-type'),'application/octet-stream');
    assert.equal(await res.text(),sample);
});
test('signed-out and other-owner download requests fail without returning the file',async()=>{
    for(const [user,status] of [[undefined,401],['synthetic-b',404]]) {
        const res=await read('entry-a',user);
        assert.equal(res.status,status);
        assert.equal(res.headers.get('cache-control'),'no-store');
        assert.equal((await res.json()).success,false);
    }
});
test('cached-only and absent originals stay unavailable',async()=>{
    for(const id of ['entry-cache','entry-absent']) {
        const res=await read(id,'synthetic-a');
        assert.equal(res.status,404);
        assert.equal(res.headers.get('cache-control'),'no-store');
    }
});
test('new download route fails closed when explicit JWT verification config is absent',async()=>{
    delete process.env.JWT_SECRET;
    try {
        const res=await read('entry-a','synthetic-a');
        assert.equal(res.status,503);
        assert.equal(res.headers.get('cache-control'),'no-store');
    } finally { process.env.JWT_SECRET=secret; }
});
test('private file reader rejects directories and empty files',async()=>{
    const dir=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'jc-private-test-'));
    try {
        await fs.mkdir(path.join(dir,'resume-123-456.txt'));
        await fs.writeFile(path.join(dir,'resume-123-457.txt'),'');
        const {readPrivateResume}=require('../utils/privateResumeDownload');
        assert.equal(await readPrivateResume(dir,'resume-123-456.txt'),null);
        assert.equal(await readPrivateResume(dir,'resume-123-457.txt'),null);
        assert.equal(await readPrivateResume(dir,'other.txt'),null);
    } finally { await fs.rm(dir,{recursive:true,force:true}); }
});
