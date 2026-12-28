'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createRequire } = require('node:module');
const { setTimeout: sleep } = require('node:timers/promises');

async function waitFor(check, label, limit = 5000) {
  const until = Date.now() + limit;
  while (Date.now() < until) {
    if (check()) return;
    await sleep(25);
  }
  assert.ok(check(), label);
}
const text = 'Synthetic fixture. Skills: Python, SQL. Experience: fictional training work.';
const boundary = 'jc-synthetic-boundary';
const prefix = '--' + boundary +
  '\r\nContent-Disposition: form-data; name="resume"; filename="fixture.txt"\r\nContent-Type: text/plain\r\n\r\n';

for (const service of ['server', 'resume-server']) {
  test(service + ' malformed multipart, two files, partial socket abort and subsequent recovery', { timeout: 30000 }, async () => {
    const dir = path.resolve(__dirname, '..', service);
    const local = createRequire(path.join(dir, 'package.json'));
    assert.equal(local('multer/package.json').version, '2.5.0');
    if (service === 'server') {
      const redis = local.resolve('./middleware/redisSafe.js');
      require.cache[redis] = { exports: { redisGet: async () => null, redisSet: async () => true } };
    }
    const app = local('express')();
    app.use('/api/resume', local('./routes/atsRoutes.js'));
    const uploads = path.join(dir, 'uploads');
    const before = fs.readdirSync(uploads).sort();
    const empty = () => JSON.stringify(fs.readdirSync(uploads).sort()) === JSON.stringify(before);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise((resolve, reject) => server.listening ? resolve() :
        server.once('listening', resolve).once('error', reject));
      const url = 'http://127.0.0.1:' + server.address().port + '/api/resume/ats';
      const postRaw = async (body, mime) => fetch(url, { method: 'POST', body,
        headers: { 'Content-Type': mime }, signal: AbortSignal.timeout(10000) });
      let response = await postRaw('broken multipart body', 'multipart/form-data');
      assert.equal(response.status, 400);
      assert.equal((await response.json()).success, false);
      await waitFor(empty, 'missing boundary must leave no file');
      response = await postRaw(prefix + text, 'multipart/form-data; boundary=' + boundary);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).success, false);
      await waitFor(empty, 'truncated multipart must leave no file');

      const form = new FormData();
      form.append('resume', new Blob([text], { type:'text/plain' }), 'first.txt');
      form.append('resume', new Blob([text], { type:'text/plain' }), 'second.txt');
      response = await fetch(url, { method:'POST', body:form, signal:AbortSignal.timeout(10000) });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).success, false);
      await waitFor(empty, 'duplicate file field must remove partial/first file');

      // Send a valid opening part and enough body bytes to open a disk file,
      // then abort the transport before the declared body/boundary completes.
      const req = http.request(url, {method:'POST', agent:false, headers:{
        'Content-Type':'multipart/form-data; boundary=' + boundary,
        'Content-Length': 128 * 1024,
      }});
      req.on('error', () => {});
      const closed = new Promise(resolve => req.once('close', resolve));
      req.write(prefix);
      req.write(Buffer.alloc(32 * 1024, 65));
      try {
        await waitFor(() => !empty(), 'partial upload must actually reach disk before abort');
      } finally { req.destroy(); }
      await closed;
      await waitFor(empty, 'early socket disconnect must leave no temporary upload');

      const recovered = new FormData();
      recovered.append('resume',new Blob([text],{type:'text/plain'}),'recovery.txt');
      response = await fetch(url,{method:'POST',body:recovered,signal:AbortSignal.timeout(10000)});
      assert.equal(response.status,200);
      assert.equal((await response.json()).success,true);
      await waitFor(empty, 'subsequent normal upload must clean its file');
    } finally {
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
    }
  });
}
