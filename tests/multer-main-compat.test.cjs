'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

for (const service of ['server', 'resume-server']) {
  test(service + ' actual main ATS router accepts ordinary multipart with Multer 2.5.0', {timeout: 30000}, async () => {
    const dir = path.resolve(__dirname, '..', service);
    const local = createRequire(path.join(dir, 'package.json'));
    assert.equal(local('multer/package.json').version, '2.5.0');
    if (service === 'server') {
      // No live Redis: guest requests still exercise the real controller/auth route.
      const redis = local.resolve('./middleware/redisSafe.js');
      require.cache[redis] = { exports: { redisGet: async () => null, redisSet: async () => true } };
    }
    const app = local('express')();
    app.use('/api/resume', local('./routes/atsRoutes.js'));
    const uploads = path.join(dir, 'uploads');
    const before = fs.readdirSync(uploads).sort();
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise((resolve, reject) => server.listening ? resolve() : server.once('listening', resolve).once('error', reject));
      const url = 'http://127.0.0.1:' + server.address().port + '/api/resume/ats';
      const valid = 'Synthetic Fixture\nSkills: Python, JavaScript, SQL\nExperience: built example applications and tests for a fictional training project.\n';
      const post = async (files) => {
        const form = new FormData();
        for (const [field, bytes, type, name] of files) form.append(field, new Blob([bytes], {type}), name);
        return fetch(url, {method:'POST',body:form,signal:AbortSignal.timeout(10000)});
      };
      let r = await fetch(url + '/health');
      assert.equal(r.status, 200);
      assert.equal((await r.json()).success, true);
      r = await post([['resume',valid,'text/plain','fixture.txt']]);
      assert.equal(r.status, 200);
      assert.equal((await r.json()).success,true);
      assert.deepEqual(fs.readdirSync(uploads).sort(), before, 'guest valid file cleaned');
      r = await post([['resume',Buffer.alloc(5 * 1024 * 1024 + 1, 65),'text/plain','size-fixture.txt']]);
      assert.equal(r.status,400);
      assert.equal((await r.json()).error, 'File size must be less than 5MB');
      assert.deepEqual(fs.readdirSync(uploads).sort(), before,'oversized file cleaned');
      r = await post([['document',valid,'text/plain','wrong-field.txt']]);
      assert.equal(r.status,400);
      assert.equal((await r.json()).success,false);
      assert.deepEqual(fs.readdirSync(uploads).sort(), before,'wrong field cleaned');
      r = await post([['resume',valid,'application/octet-stream','fixture.bin']]);
      assert.equal(r.status,400);
      assert.equal((await r.json()).success,false);
      assert.deepEqual(fs.readdirSync(uploads).sort(), before,'unsupported file cleaned');
    } finally {
      await new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
    }
  });
}
