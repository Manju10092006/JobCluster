'use strict';

const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

// Only the controller's explicit image-capacity branch can mark a response.
const imageCapacityResponses = new WeakSet();
function markImageCapacity(res) {
    imageCapacityResponses.add(res);
}

function createAtsObserver(write = event => console.log(JSON.stringify(event))) {
    return (_req, res, next) => {
        const requestId = randomUUID();
        const started = performance.now();
        res.set('X-Request-ID', requestId);
        res.set('Cache-Control', 'no-store');
        let recorded = false;

        function record(outcome, status) {
            if (recorded) return;
            recorded = true;
            // This explicit allowlist must not include request data or result fields.
            write({
                event: 'ats_upload',
                timestamp: new Date().toISOString(),
                requestId,
                outcome,
                status,
                durationMs: Math.round(performance.now() - started)
            });
        }

        res.once('finish', () => {
            const status = res.statusCode;
            const outcome = status === 503 && imageCapacityResponses.has(res) ? 'ocr_busy' :
                status >= 500 ? 'server_error' :
                status >= 400 ? 'rejected' : status >= 300 ? 'redirected' : 'completed';
            record(outcome, status);
        });
        res.once('close', () => {
            if (!res.writableFinished) record('disconnected', null);
        });
        next();
    };
}

module.exports = { createAtsObserver, markImageCapacity };
