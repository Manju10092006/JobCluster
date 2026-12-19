'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { minimalResumeResult } = require('../utils/minimalResumeResult');

test('projects only the score and unique canonical skill labels', () => {
    const result = minimalResumeResult({
        score: 86, skills: ['Python', 'fixture-private-text', 'Python', 'SQL', {}],
        userId: 'fixture-owner', originalFilename: 'fixture.txt', storedFilepath: 'fixture',
        summary: 'fixture private summary', fullJson: { private: 'fixture' }, raw: Buffer.from('fixture')
    }, new Set(['Python', 'SQL']));
    assert.deepEqual(result, { analysisScore: 86, skills: ['Python', 'SQL'] });
});

test('rejects invalid trusted analysis and caps structured fields', () => {
    const labels = Array.from({ length: 21 }, (_, index) => 'fixture-label-' + index);
    for (const score of [-1, 101, 8.6, '86', NaN]) {
        assert.throws(() => minimalResumeResult({ score, skills: labels }, new Set(labels)), TypeError);
    }
    const result = minimalResumeResult({ score: 0, skills: labels }, new Set(labels));
    assert.equal(result.skills.length, 20);
});
