/* Synthetic browser fixture only. No account token, storage or external API. */
async function stageSubmit(formData) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
        const response = await fetch('/stage/browser/analyze', {
            method: 'POST', body: formData, credentials: 'omit', redirect: 'error',
            cache: 'no-store', signal: controller.signal
        });
        const result = await response.json();
        if (![200, 422, 503].includes(response.status) ||
            result.protocol !== 'jobcluster-local-ats-http-stage-v1' ||
            result.scope !== 'synthetic_only_not_validated_for_real_resumes' ||
            result.artifact_sha256 !== 'fbc814123bbc3e66e26a1a109f536e5b7e03db368965a35e7162f2552d2a0571' ||
            result.universal_ats_score !== null) {
            throw new Error('Synthetic analysis unavailable. Try again.');
        }
        return result;
    } finally {
        clearTimeout(timer);
    }
}

function stageCard(data) {
    const report = data.report || {};
    const readability = report.readability || {};
    const match = report.job_match || {};
    const candidate = report.learned_candidates || {};
    const scoreValid = (v, max) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
    const reading = readability.status === 'observed_text_only' && scoreValid(readability.score, 100);
    const coverage = match.status === 'selected_skill_mention_coverage' && scoreValid(match.score, 100);
    const checks = [
        ['sufficient_clean_extracted_text', 'Sufficient clean extracted text', 40],
        ['multiple_nonempty_lines', 'Multiple nonempty lines', 30],
        ['recognized_header_with_content', 'Recognized heading with content', 30]
    ];
    const valueBar = (label, points, max, available) => {
        const shown = available && scoreValid(points, max);
        const pct = shown ? (100 * points / max) : 0;
        return `<div class="ats-sub-score-item">
            <div class="ats-sub-score-header">
                <span class="ats-sub-score-title">${escapeHtml(label)}</span>
                <span class="ats-sub-score-value">${shown ? points + '/' + max : 'Unavailable'}</span>
            </div>
            <div class="ats-sub-score-bar-container">
                <div class="ats-sub-score-bar ${shown ? (pct >= 70 ? 'excellent' : pct >= 50 ? 'good' : 'needs-work') : ''}" style="width: ${pct}%"></div>
            </div>
        </div>`;
    };
    const diagnostics = checks.map(([id, label, max]) => {
        const item = Array.isArray(readability.checks) && readability.checks.find(c => c.id === id && c.maximum === max);
        return valueBar(label, item && item.points, max, reading && Boolean(item));
    }).join('');
    const meanings = {
        corroborated_mention: 'Corroborated mention (not verified skill)',
        not_detected: 'No mention detected by this model',
        review: 'Ambiguous evidence — review required'
    };
    const requirements = Array.isArray(match.requirements) ? match.requirements : [];
    const evidence = requirements.length ? requirements.map(item =>
        `<li class="ats-list-item"><span>${escapeHtml(item.skill)}: ${escapeHtml(meanings[item.status] || 'Unavailable')}</span></li>`
    ).join('') : '<li class="ats-list-item">Selected requirement evidence unavailable.</li>';
    const labels = Array.isArray(candidate.spans) ? [...new Set(candidate.spans
        .map(span => span.canonical_skill).filter(x => typeof x === 'string' && x.length > 0))] : [];
    const hypotheses = labels.length ? labels.map(label => `<span class="skill-chip">${escapeHtml(label)}</span>`).join('')
        : 'No canonical hypotheses displayed. This is not a finding of no skill.';
    const extractionCopy = data.extraction === 'native_lines' ? 'Native extracted lines — PDF order is inferred.'
        : 'Native extraction unavailable. No score was generated.';
    const matchCopy = coverage ? 'Selected fictional requirements only; not hiring suitability.'
        : match.status === 'ambiguous_evidence_needs_review' ? 'Ambiguous evidence — coverage withheld.'
        : 'Selected mention coverage unavailable.';
    return `<div id="atsResultsCard" class="ats-results-card">
        <div class="ats-header">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px;">
                <h3 style="font-size: 22px; font-weight: 700; color: #1e293b; margin: 0;">Resume Analysis Results</h3>
                <button id="uploadAnotherBtn" class="text-sm text-blue-600 hover:text-blue-700 font-medium flex items-center gap-1" style="background: none; border: none; cursor: pointer; padding: 4px 8px;">
                    <i class="fa-solid fa-arrow-up"></i><span>Upload Another</span>
                </button>
            </div>
            <p class="ats-section-content">Observed text readability (experimental)</p>
            <div class="ats-score-container">
                <div><span class="ats-score-number">${reading ? readability.score : '—'}</span>
                    ${reading ? '<span class="ats-score-divider">/</span><span style="font-size: 40px; font-weight: 600; color: #64748b;">100</span>' : '<span>Unavailable</span>'}
                </div>
                <span class="ats-score-badge good">Synthetic only</span>
            </div>
            <div class="ats-sub-scores">${diagnostics}${valueBar('Selected mention coverage', match.score, 100, coverage)}</div>
        </div>
        <div class="ats-section">
            <div class="ats-section-title summary"><i class="fa-solid fa-file-lines"></i><span>Extraction and scope</span></div>
            <div class="ats-section-content">${escapeHtml(extractionCopy)} ${escapeHtml(matchCopy)} No universal ATS score.</div>
        </div>
        <div class="ats-section">
            <div class="ats-section-title experience"><i class="fa-solid fa-briefcase"></i><span>Fictional job requirements</span></div>
            <div class="ats-section-content">Python, PostgreSQL and Kubernetes required (fixed test description).</div>
            <ul class="ats-list">${evidence}</ul>
        </div>
        <div class="ats-section">
            <div class="ats-section-title"><i class="fa-solid fa-code"></i><span>Learned candidates (not verified skills)</span></div>
            <div class="ats-section-content">${hypotheses}</div>
        </div>
        <div class="ats-section">
            <div class="ats-section-title suggestions"><i class="fa-solid fa-lightbulb"></i><span>Not evaluated</span></div>
            <div class="ats-section-content">Tone, generic ATS score, résumé summary, experience and education extraction,
            strengths, weaknesses, suggestions, job eligibility and hiring probability are unavailable in this stage.</div>
        </div>
    </div>`;
}
