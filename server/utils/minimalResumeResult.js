'use strict';

// Accept only data from the trusted analysis handler; never from a request body.
function minimalResumeResult(analysis, canonicalLabels) {
    if (!analysis || !Number.isInteger(analysis.score) || analysis.score < 0 || analysis.score > 100 ||
        !Array.isArray(analysis.skills) || !(canonicalLabels instanceof Set)) {
        throw new TypeError('Invalid trusted resume analysis result');
    }
    const skills = new Set();
    for (const label of analysis.skills) {
        if (typeof label === 'string' && canonicalLabels.has(label)) skills.add(label);
        if (skills.size >= 20) break;
    }
    return { analysisScore: analysis.score, skills: [...skills] };
}

module.exports = { minimalResumeResult };
