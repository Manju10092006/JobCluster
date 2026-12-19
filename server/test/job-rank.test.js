'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cases = require('./fixtures/job-rank-synthetic.json');
const { rankJobSearch, words } = require('../utils/rankJobSearch');

function fixture(rows) {
  return rows.map(([title, snippet, grade]) => ({ title, snippet, grade }));
}

function metrics(rank) {
  let mrr = 0, ndcg = 0, judged = 0;
  const dcg = xs => xs.slice(0, 5).reduce((acc, x, n) => acc + (2 ** x.grade - 1) / Math.log2(n + 2), 0);
  for (const { query, candidates } of cases) {
    const jobs = fixture(candidates);
    const ideal = dcg([...jobs].sort((a, b) => b.grade - a.grade));
    if (!ideal) continue;
    const ranked = rank(query, jobs);
    const top = ranked.findIndex(x => x.grade === 3);
    mrr += top < 0 ? 0 : 1 / (top + 1);
    ndcg += dcg(ranked) / ideal;
    judged++;
  }
  return { mrr: mrr / judged, ndcg5: ndcg / judged, judged };
}

function rawTokenRank(query, jobs) {
  const wanted = new Set(words(query, 512, false));
  const score = job => [...new Set(words(job.title + ' ' + job.snippet, 2560, false))]
    .filter(word => wanted.has(word)).length;
  return [...jobs].sort((a, b) => score(b) - score(a));
}

test('synthetic relevance checks against provider and raw-token orders', () => {
  const provider = metrics((_, jobs) => jobs);
  const rawToken = metrics(rawTokenRank);
  const aliasAware = metrics(rankJobSearch);
  console.log(JSON.stringify({ provider, rawToken, aliasAware }));
  assert.equal(aliasAware.judged, 9);
  for (const base of [provider, rawToken]) {
    assert.ok(aliasAware.mrr > base.mrr);
    assert.ok(aliasAware.ndcg5 > base.ndcg5);
  }
});

test('no matching evidence and ties preserve order, never mutating objects', () => {
  const jobs = fixture(cases[8].candidates);
  Object.freeze(jobs);
  assert.deepEqual(rankJobSearch('unknown specialty', jobs), jobs);
  assert.deepEqual(rankJobSearch('the jobs', jobs), jobs);
  assert.deepEqual(rankJobSearch('C++', []), []);
  const tie = fixture(cases[9].candidates);
  assert.equal(rankJobSearch('Python', tie)[0], tie[0]);
  assert.equal(rankJobSearch('Python', tie)[1], tie[1]);
  assert.equal(rankJobSearch('java', [{ title: 'JavaScript Developer' }, { title: 'Java Developer' }])[0].title, 'Java Developer');
});
