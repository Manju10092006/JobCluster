'use strict';
// Loopback only, fixed synthetic fixture and no configurable destination.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance, monitorEventLoopDelay } = require('node:perf_hooks');
const express = require('express');

const clients = 100;
const bursts = 3;
const fixture = 'Synthetic test candidate. Skills: Python, Java, PostgreSQL and Docker. Projects: built automated tests for a scheduling tool.';
const round = n => Math.round(n * 100) / 100;
const percentile = (sorted, p) => round(sorted[Math.ceil(sorted.length * p) - 1]);

async function main() {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'jobcluster-ats-load-'));
    const keys = ['TMPDIR', 'TEMP', 'TMP'];
    const prev = keys.map(key => process.env[key]);
    const log = console.log;
    const delay = monitorEventLoopDelay({ resolution: 10 });
    let server, active = 0, peak = 0;
    try {
        const app = express();
        app.use((req, res, next) => {
            active++;
            peak = Math.max(peak, active);
            res.once('close', () => { active--; });
            next();
        });
        keys.forEach(key => { process.env[key] = sandbox; });
        try {
            app.use('/api/resume', require('../routes/atsRoutes'));
        } finally {
            keys.forEach((key, i) => {
                if (prev[i] === undefined) delete process.env[key];
                else process.env[key] = prev[i];
            });
        }
        const dirs = fs.readdirSync(sandbox);
        assert.equal(dirs.length, 1);
        const stage = path.join(sandbox, dirs[0]);
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const url = 'http://127.0.0.1:' + server.address().port + '/api/resume/ats';
        console.log = () => {}; // The existing controller emits per-request progress.
        const send = async () => {
            const start = performance.now();
            try {
                const form = new FormData();
                form.set('resume', new Blob([fixture], {type: 'text/plain'}), 'fixture.txt');
                const r = await fetch(url, {method:'POST', body:form, signal:AbortSignal.timeout(15000)});
                const data = await r.json();
                const good = r.status === 200 && r.headers.get('cache-control') === 'no-store' &&
                    data.success === true && data.skills?.includes('Python') &&
                    Number.isInteger(data.score) && data.score >= 0 && data.score <= 100;
                return {outcome: good ? 'ok' : 'unexpected_response_' + r.status, ms: performance.now() - start};
            } catch (e) {
                return {outcome: e.name === 'TimeoutError' ? 'timeout' : 'transport_or_body_error', ms: performance.now() - start};
            }
        };
        assert.equal((await send()).outcome, 'ok', 'Warm-up must pass');
        const summaries = [];
        for (let i = 0; i < bursts; i++) {
            peak = 0;
            delay.reset();
            delay.enable();
            const start = performance.now();
            const results = await Promise.all(Array.from({length: clients}, send));
            const wall = performance.now() - start;
            delay.disable();
            const durations = results.map(r => r.ms).sort((a,b) => a-b);
            const counts = Object.create(null);
            for (const r of results) counts[r.outcome] = (counts[r.outcome] || 0) + 1;
            summaries.push({burst:i+1, issued:clients, peakServerInFlight:peak, responses:counts,
                latencyMs:{p50:percentile(durations,0.50), p95:percentile(durations,0.95), max:round(durations.at(-1))},
                wallMs:round(wall), responsesPerSecond:round(clients * 1000 / wall),
                eventLoopDelayP95Ms: delay.count ? round(delay.percentile(95) / 1e6) : null,
                abandonedStagingFiles:fs.readdirSync(stage).length});
        }
        const report = {scope:'standalone ATS route, one process, loopback, synthetic TXT, 1 warm-up',
            platform:process.platform, node:process.version, summaries};
        if (summaries.some(s => s.responses.ok !== clients || s.abandonedStagingFiles !== 0)) process.exitCode = 1;
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } finally {
        console.log = log;
        delay.disable();
        if (server?.listening) {
            await new Promise((resolve, reject) => {
                server.close(error => error ? reject(error) : resolve());
                server.closeAllConnections();
            });
        }
        fs.rmSync(sandbox, {recursive:true, force:true});
    }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
