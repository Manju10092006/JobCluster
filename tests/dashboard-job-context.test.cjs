const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../client/src/jobs/main.js'), 'utf8');

function fixture(search = '', { stored = '[]', denyStorage = false } = {}) {
    const state = { reads: 0, visible: [], calls: [], replaced: [] };
    const nodes = Object.create(null);
    function node() {
        return { textContent: '', value: '', innerHTML: '', children: [], className: '',
            append(child) { this.children.push(child); },
            replaceChildren(...children) { this.children = children; },
            setAttribute(key, value) { this[key] = value; },
            addEventListener() {} };
    }
    for (const id of ['results-count','pagination','active-filters','location-input','search-input']) nodes[id] = node();
    const remote = {dataset:{filter:'jobType'},value:'Remote',checked:false};
    const location = { pathname: '/src/jobs/jobs.html', hash: '', search };
    const window = { location, scrollTo() {}, history: {
        replaceState(_state, _title, url) {
            state.replaced.push(url);
            const parsed = new URL(url, 'https://example.test');
            location.search = parsed.search;
        }
    }};
    const ctx = vm.createContext({
        document: { addEventListener() {}, querySelectorAll: selector => selector.includes('.filter-checkbox') ? [remote] : [],
            getElementById: id => nodes[id] || null, createElement: () => node() },
        window, URLSearchParams, AbortController,
        localStorage: { getItem(key) { state.reads++; assert.equal(key, 'resume_skills');
            if (denyStorage) throw new Error('Storage denied');
            return stored; } },
        state
    });
    vm.runInContext(source, ctx);
    // Exercise real filter, count, pagination and context state without emulating card markup.
    // Capture filteredJobs' visible slice at the real render call boundary.
    vm.runInContext(`
        renderJobs = () => {
            state.visible = filteredJobs.slice((currentPage - 1) * jobsPerPage, currentPage * jobsPerPage).map(j => j.title);
            renderPagination();
        };
        searchJobs = async (query, location) => { state.calls.push([query, location]); };
        parseURLParams();
    `, ctx);
    return { state, nodes, location, ctx, run: code => vm.runInContext(code,ctx),
        list: jobs => { ctx.fixtureJobs = jobs; vm.runInContext('allJobs = fixtureJobs; applyLocalFilters()',ctx); },
        titles: () => Array.from(state.visible),
        tags: () => nodes['active-filters'].children.map(n => n.textContent),
        count: () => nodes['results-count'].textContent };
}
const job = (title, location, description = '', jobType = 'Remote') => ({ title, location, description, jobType, company: 'Fixture', badges: [] });

test('direct jobs page cannot silently inherit stored resume/city context', () => {
    const f = fixture('?location=India', {stored:'["Python"]'});
    f.list([job('Java', 'Delhi'), job('Python','Pune')]);
    assert.equal(f.state.reads, 0);
    assert.equal(f.count(), '2 jobs found');
    assert.deepEqual(f.tags(), []);
});

test('explicit city matches before slicing even when the first six raw jobs miss', () => {
    const f = fixture('?location=India&search=developer&cityContext=Pune');
    f.list([...Array.from({length:6},(_,i)=>job('Delhi '+i,'Delhi')),
        ...Array.from({length:8},(_,i)=>job('Pune '+i,'Pune'))]);
    assert.equal(f.count(),'8 jobs found');
    assert.deepEqual(f.titles(),Array.from({length:6},(_,i)=>'Pune '+i));
    assert.deepEqual(f.tags(),['City: Pune']);
    f.run('handlePageChange(2)');
    assert.deepEqual(f.titles(),['Pune 6','Pune 7']);
    assert.equal(f.count(),'8 jobs found');
    assert.match(f.nodes.pagination.innerHTML,/handlePageChange\(2\)/);
});

test('explicit local resume context intersects city, Remote and category without exposing skill labels', () => {
    const f = fixture('?category=Software+Engineering&jobType=Remote&cityContext=Pune&resumeContext=1',
        {stored:'[" Python ", "PYTHON", 123, null]'});
    // Same categorySkills assignment as the existing jobs.html startup script.
    f.run('activeFilters.categorySkills = activeFilters.relatedSkills');
    f.list([job('Backend eligible','Pune','backend with Python'),
        job('Wrong city','Delhi','backend with Python'),
        job('Wrong type','Pune','backend with Python','Full-time'),
        job('Wrong skill','Pune','backend with Ruby'),
        job('Wrong category','Pune','Python only')]);
    assert.equal(f.count(),'1 job found');
    assert.deepEqual(f.titles(),['Backend eligible']);
    assert.ok(f.tags().includes('Resume skills'));
    assert.ok(!f.tags().some(s=>/python/i.test(s)));
    assert.ok(f.tags().includes('City: Pune'));
});

test('unsupported or malformed local storage is harmless; no matching jobs is not unavailable', () => {
    for (const opts of [{stored:'{'},{stored:'{}'},{stored:'[null,17,"", "   "]'},{denyStorage:true}]) {
        const f=fixture('?cityContext=Pune&resumeContext=1',opts);
        f.list([job('Delhi','Delhi')]);
        assert.equal(f.count(),'No jobs found');
        assert.ok(!f.tags().includes('Resume skills'));
        f.run('searchFailed = true; updateResultsCount()');
        assert.equal(f.count(),'Search unavailable');
        f.run('searchFailed = false; appendFailed = true; updateResultsCount()');
        assert.equal(f.count(),'Could not load more jobs. Please try again.');
    }
});

test('local context chips clear locally and remove only their own URL marker', () => {
    const f=fixture('?location=India&search=developer&cityContext=Pune&resumeContext=1',{stored:'["Python"]'});
    f.list([job('Python','Pune'),job('Ruby','Pune'),job('Python','Delhi')]);
    f.run('removeFilter("resumeContext", "")');
    assert.equal(f.count(),'2 jobs found');
    assert.ok(!f.location.search.includes('resumeContext'));
    assert.ok(f.location.search.includes('cityContext'));
    f.run('removeFilter("cityContext","")');
    assert.equal(f.count(),'3 jobs found');
    assert.ok(!f.location.search.includes('cityContext'));
    assert.ok(f.location.search.includes('search=developer'));
    assert.equal(f.state.calls.length,0);
});

test('location change releases city constraint but same-location keyword retains it; no skill text passes to search', async () => {
    const f=fixture('?location=India&search=developer&cityContext=Pune&resumeContext=1',{stored:'["Python"]'});
    await f.run('searchJobsOnce("backend", "India")');
    assert.equal(f.run('jobContext.city'),'Pune');
    await f.run('searchJobsOnce("backend", "Delhi")');
    assert.equal(f.run('jobContext.city'),'');
    assert.ok(!f.location.search.includes('cityContext'));
    assert.ok(f.location.search.includes('resumeContext'));
    assert.deepEqual(f.state.calls.map(row=>Array.from(row)), [['backend','India'],['backend','Delhi']]);
    assert.deepEqual(Array.from(f.run('jobContext.skills')),['python']);
});

test('clear all removes both context markers and selected values', () => {
    const f=fixture('?cityContext=Pune&resumeContext=1',{stored:'["Python"]'});
    // Existing clear-all delegates to the search wrapper; mock only global dispatch.
    f.ctx.applyFilters = () => {};
    f.run('clearAllFilters()');
    assert.equal(f.run('jobContext.city'),'');
    assert.equal(f.run('jobContext.skills.length'),0);
    assert.equal(f.location.search,'');
});
