const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '..', 'client/src/jobs/js/city-skill-filter.js'), 'utf8');

function fixture({city = '', skills = [], count = 'Search unavailable', cards = []} = {}) {
  const state = {cards, queries: 0, countWrites: 0, emptyWrites: 0, timers: [], domReady: null};
  const counter = {innerText: count};
  Object.defineProperty(counter, 'innerText', { get: () => count, set: v => { count = v; state.countWrites++; } });
  const empty = {classList: { add: () => state.emptyWrites++, remove: () => state.emptyWrites++ }};
  vm.runInNewContext(source, {
    localStorage: {getItem: key => key === 'selected_city' ? city : JSON.stringify(skills)},
    document: {
      readyState: 'loading',
      addEventListener: (event, fn) => {assert.equal(event, 'DOMContentLoaded'); state.domReady = fn;},
      querySelectorAll: selector => {assert.equal(selector, '.job-card'); state.queries++; return state.cards;},
      getElementById: id => id === 'results-count' ? counter : id === 'empty-state' ? empty : null
    },
    setTimeout: fn => state.timers.push(fn)
  });
  state.domReady();
  return {state, counter};
}
function job(location, desc) {
  return {innerText: desc, style: {}, querySelector: () => ({parentElement: {innerText: location}})};
}

test('no resume context never retries while main search has no cards', () => {
  const {state, counter} = fixture();
  assert.equal(state.queries, 0);
  assert.equal(state.timers.length, 0);
  assert.equal(counter.innerText, 'Search unavailable');
  assert.equal(state.emptyWrites, 0);
});
test('no resume context leaves main count and paginated cards alone', () => {
  const cards = [job('Pune', 'Python'), job('Delhi', 'Java')];
  const {state, counter} = fixture({cards, count: '8 jobs found'});
  assert.equal(counter.innerText, '8 jobs found');
  assert.equal(state.countWrites, 0);
  assert.equal(state.emptyWrites, 0);
  assert.equal(cards[0].style.display, undefined);
});
test('existing single job is not overwritten by the legacy count', () => {
  const {state, counter} = fixture({cards:[job('Pune', 'Python')], count:'1 job found'});
  assert.equal(counter.innerText, '1 job found');
  assert.equal(state.countWrites, 0);
});
test('selected city still retries and filters when actual context exists', () => {
  const {state, counter} = fixture({city: 'Pune'});
  assert.equal(state.timers.length, 1);
  const yes = job('Pune', 'Java'), no = job('Delhi', 'Java');
  state.cards = [yes, no];
  state.timers.shift()();
  assert.equal(yes.style.display, '');
  assert.equal(no.style.display, 'none');
  assert.equal(counter.innerText, '1 job found');
});
test('resume skill filtering still works without a selected city', () => {
  const yes = job('Pune', 'Python developer'), no = job('Pune', 'Java developer');
  const {state,counter} = fixture({skills: ['Python'], cards:[yes,no]});
  assert.equal(yes.style.display,'');
  assert.equal(no.style.display,'none');
  assert.equal(counter.innerText,'1 job found');
  assert.equal(state.countWrites,1);
});
