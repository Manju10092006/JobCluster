'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const main = fs.readFileSync(path.join(__dirname, '../client/src/jobs/main.js'), 'utf8');
const save = fs.readFileSync(path.join(__dirname, '../client/src/jobs/js/jobs-save.js'), 'utf8');
const rows = [
  { title: 'Missing' }, { title: 'Blank', type: '' }, { title: 'Whitespace', type: ' ' },
  { title: 'Null', type: null }, { title: 'Number', type: 42 }, { title: 'Unrecognized', type: ' Contract - provider label ' },
  { title: 'Full', type: ' Full-time ' }, { title: 'Remote', type: ' remote ' },
  { title: 'Hybrid', type: 'Hybrid' }, { title: 'Internship', type: 'Internship' }, { title: 'On-site', type: 'On-site' }
];
const types = ['', '', '', '', '', 'Contract - provider label', 'Full-time', 'Remote', 'Hybrid', 'Internship', 'On-site'];
function sandboxJobs(providerRows) {
  const context = vm.createContext({
    window: {}, document: { addEventListener() {}, getElementById() { return {}; } },
    fetch: async () => ({ ok: true, json: async () => ({ success: true, jobs: providerRows }) }),
    fixture: providerRows,
  });
  vm.runInContext(main, context);
  // Run actual provider mapping and local filters while replacing only the
  // final DOM painting and presentation functions. Browser suite verifies DOM.
  vm.runInContext(`
    const originalRender = renderJobs;
    renderJobs = function(jobs) { if (jobs !== undefined) return originalRender(jobs); };
    renderActiveFilters = () => {};
    updateResultsCount = () => {};
    showLoadingState = () => {};
    hideLoadingState = () => {};
    updateLoadMoreButton = () => {};
  `, context);
  return context;
}
function read(ctx, expression) {
  return JSON.parse(vm.runInContext('JSON.stringify(' + expression + ')', ctx));
}
function checkFilters(ctx) {
  for (const [filter, wants] of [
    ['Full-time', ['Full']], ['Remote', ['Remote']], ['Hybrid', ['Hybrid']], ['Internship', ['Internship']],
    ['On-site', ['Full', 'Hybrid', 'Internship', 'On-site']],
  ]) {
    vm.runInContext(`activeFilters.jobType = [${JSON.stringify(filter)}]; applyLocalFilters()`, ctx);
    assert.deepEqual(read(ctx, 'filteredJobs.map(job => job.title)'), wants);
  }
  vm.runInContext('activeFilters.jobType = []; applyLocalFilters()', ctx);
  assert.deepEqual(read(ctx, 'filteredJobs.map(job => job.title)'), rows.map(job => job.title));
}
test('fresh search preserves provider type missingness and recognized filter semantics', () => {
  const ctx = sandboxJobs(rows);
  vm.runInContext('renderJobs(fixture)', ctx);
  assert.deepEqual(read(ctx, 'allJobs.map(job => job.jobType)'), types);
  assert.deepEqual(read(ctx, 'allJobs.filter(job => job.badges.includes("Remote")).map(job => job.title)'), ['Remote']);
  checkFilters(ctx);
});
test('legacy provider-fetch/append mapping uses the same type policy', async () => {
  const ctx = sandboxJobs(rows);
  await vm.runInContext('fetchJobsFromJooble("fixture", "", 1, false)', ctx);
  assert.deepEqual(read(ctx, 'allJobs.map(job => job.jobType)'), types);
  checkFilters(ctx);
  await vm.runInContext('fetchJobsFromJooble("fixture", "", 2, true)', ctx);
  assert.deepEqual(read(ctx, 'allJobs.map(job => job.jobType)'), [...types, ...types]);
});
test('actual delegated Save click posts blank instead of inventing Full-time', async () => {
  let click;
  const sent = [];
  const token = 'synthetic-test-token';
  const label = { nodeType: 3, textContent: ' Save' };
  const icon = { nextSibling: label };
  const button = {
    childNodes: [label], classList: { contains: () => false, add() {}, remove() {} },
    style: {}, querySelector: () => icon,
    getAttribute: () => JSON.stringify({ title: 'Missing', company: 'Fixture', jobType: '', url: 'https://example.test/job' }),
  };
  const ctx = vm.createContext({
    localStorage: { getItem: () => token },
    document: {
      readyState: 'complete',
      addEventListener: (name, listener) => { if (name === 'click') click = listener; },
      querySelectorAll: () => [],
    },
    Node: { TEXT_NODE: 3 }, setTimeout: () => {},
    console: { log() {}, warn() {}, error() {} }, alert: () => { throw new Error('Unexpected alert'); },
    fetch: async (url, options) => {
      assert.match(url, /\/saved-jobs$/);
      if (options.method === 'POST') sent.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => options.method === 'POST'
        ? { success: true, saved: true } : { success: true, jobs: [] } };
    },
  });
  vm.runInContext(save, ctx);
  assert.equal(typeof click, 'function');
  await click({ target: { closest: () => button }, preventDefault() {}, stopPropagation() {} });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].job.jobType, '');
  assert.equal(label.textContent, ' Saved');
});
