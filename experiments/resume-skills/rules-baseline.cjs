/** Measure the real standalone ATS controller on synthetic TXT documents only. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyzeResume } = require('../../resume-server/controllers/atsController.js');

async function runBaseline(docs) {
    if (!Array.isArray(docs) || docs.length > 500 ||
        docs.some(x => typeof x !== 'string' || x.trim().length < 50 || x.length > 25000)) {
        throw new Error('Expected up to 500 synthetic TXT fixtures, 50–25,000 characters each');
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobcluster-baseline-'));
    const log = console.log;
    const measures = [];
    try {
        // The controller logs progress; the adapter emits only the result list.
        console.log = () => {};
        for (let i = 0; i < docs.length; i++) {
            const filename = path.join(dir, i + '.txt');
            fs.writeFileSync(filename, docs[i], { mode: 0o600 });
            let status = 200, result;
            await analyzeResume({file:{path:filename, originalname:'fixture.txt',
                                      size:Buffer.byteLength(docs[i])}},
                {status(code){status=code; return this;}, json(value){result=value;}});
            if (status !== 200 || !result?.success || !Array.isArray(result.skills)) {
                throw new Error('Baseline rejected synthetic document ' + i + ', status ' + status);
            }
            measures.push(result.skills);
        }
    } finally {
        console.log = log;
        fs.rmSync(dir, { recursive: true, force: true });
    }
    return measures;
}

if (require.main === module) {
    Promise.resolve().then(() => runBaseline(JSON.parse(fs.readFileSync(0, 'utf8'))))
        .then(result => process.stdout.write(JSON.stringify(result))).catch(error => {
            console.error(error.message);
            process.exitCode = 1;
        });
}
module.exports = { runBaseline };
