'use strict';
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { runBaseline } = require('./rules-baseline.cjs');

async function main() {
    const texts = JSON.parse(fs.readFileSync(0, 'utf8'));
    const warmups = Number(process.argv[2]);
    const repeats = Number(process.argv[3]);
    const wall_ms = [], cpu_ms = [];
    let result;
    for (let i = 0; i < warmups + repeats; i++) {
        const start = process.hrtime.bigint();
        const cpu = process.cpuUsage();
        result = await runBaseline(texts);
        const spent = process.cpuUsage(cpu);
        if (i >= warmups) {
            wall_ms.push(Number(process.hrtime.bigint() - start) / 1e6);
            cpu_ms.push((spent.user + spent.system) / 1000);
        }
    }
    const result_sha256 = createHash('sha256').update(JSON.stringify(result)).digest('hex');
    console.log(JSON.stringify({ wall_ms, cpu_ms, result_sha256 }));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
