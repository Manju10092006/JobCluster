'use strict';

// Equivalences, not loosely related skills. Reviewed changes need fixture coverage.
const aliases = [
  [/\bsite reliability (?:engineering|engineer)\b/g, 'sre'],
  [/\bfront end\b/g, 'frontend'],
  [/\bback end\b/g, 'backend'],
  [/\bfull stack\b/g, 'fullstack'],
  [/\bquality assurance\b/g, 'qa'],
  [/\buser experience\b/g, 'ux'],
  [/\buser interface\b/g, 'ui'],
];
const broad = new Set(['job', 'jobs', 'role', 'roles', 'work', 'and', 'or', 'the', 'a', 'in', 'with', 'for', 'of']);

function words(text, cap, useAliases = true) {
  if (typeof text !== 'string') return [];
  let s = text.slice(0, cap).normalize('NFKC').toLowerCase()
    .replace(/<[^<>]*>/g, ' ')
    .replace(/[^\p{L}\p{N}+#]+/gu, ' ').trim();
  if (useAliases) for (const [pattern, target] of aliases) s = s.replace(pattern, target);
  return s ? s.split(/ +/).filter(w => !broad.has(w)) : [];
}

function rankJobSearch(query, jobs) {
  const sequence = words(query, 512);
  const wanted = [...new Set(sequence)].slice(0, 24);
  if (!jobs.length || !wanted.length) return jobs;
  const phrase = sequence.length > 1 && sequence.length <= 24 ? sequence.join(' ') : '';
  return jobs.map((job, order) => {
    const title = words(job.title, 512);
    const titleTerms = new Set(title);
    const snippet = new Set(words(job.snippet, 2048));
    const count = terms => wanted.reduce((n, word) => n + Number(terms.has(word)), 0);
    return { job, order, exact: Number(Boolean(phrase && (' ' + title.join(' ') + ' ').includes(' ' + phrase + ' '))),
      title: count(titleTerms), snippet: count(snippet) };
  }).sort((a, b) => b.exact - a.exact || b.title - a.title || b.snippet - a.snippet || a.order - b.order)
    .map(x => x.job);
}

module.exports = { rankJobSearch, words };
