const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createAtsObserver, markImageCapacity } = require('../utils/atsObserver');

function observation(code) {
    const events = [], headers = {};
    const res = new EventEmitter();
    res.statusCode = code;
    res.set = (key, value) => { headers[key] = value; };
    const request = new Proxy({}, { get() { throw new Error('Do not read input'); } });
    let continued = false;
    createAtsObserver(event => events.push(event))(request, res, () => { continued = true; });
    assert.equal(continued, true);
    assert.equal(headers['Cache-Control'], 'no-store');
    return { events, headers, res };
}

test('logs correlated metadata once, without touching the request', () => {
    const { events, res, headers } = observation(200);
    res.writableFinished = true;
    res.emit('finish'); res.emit('close');
    assert.equal(events.length, 1);
    const event = events[0];
    assert.deepEqual(Object.keys(event).sort(), ['durationMs', 'event', 'outcome', 'requestId', 'status', 'timestamp']);
    assert.equal(event.requestId, headers['X-Request-ID']);
    assert.equal(event.outcome, 'completed');
    assert.equal(event.status, 200);
    assert.ok(event.durationMs >= 0);
    assert.notEqual(observation(200).headers['X-Request-ID'], headers['X-Request-ID']);
});

test('classifies rejection and server error separately', () => {
    for (const [code, expected] of [[400,'rejected'], [500,'server_error']]) {
        const { events, res } = observation(code);
        res.emit('finish');
        assert.equal(events[0].outcome, expected);
        assert.equal(events[0].status, code);
    }
});

test('records an incomplete connection without claiming a successful response', () => {
    const { events, res } = observation(200);
    res.emit('close'); res.emit('finish');
    assert.equal(events.length, 1);
    assert.equal(events[0].status, null);
    assert.equal(events[0].outcome, 'disconnected');
});

test('distinguishes only explicitly marked OCR capacity responses', () => {
    for (const [status, marked, outcome] of [
        [503, true, 'ocr_busy'],
        [503, false, 'server_error'],
        [500, true, 'server_error'],
    ]) {
        const { events, res } = observation(status);
        if (marked) markImageCapacity(res);
        res.emit('finish');
        assert.equal(events[0].status, status);
        assert.equal(events[0].outcome, outcome);
    }
});
