/* Choose the ATS endpoint without allowing an arbitrary upload destination. */
(function (root) {
    'use strict';

    const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
    const LOCAL_ENDPOINT = 'http://127.0.0.1:5001/api/resume/ats';
    const LIVE_ENDPOINT = 'https://jobcluster-6.onrender.com/api/resume/ats';

    function resumeRequestTarget(location) {
        if (LOCAL_HOSTS.has(location.hostname) &&
            (location.protocol === 'http:' || location.protocol === 'https:')) {
            return { endpoint: LOCAL_ENDPOINT, allowAuthorization: false };
        }
        if (location.protocol === 'https:') {
            return { endpoint: LIVE_ENDPOINT, allowAuthorization: true };
        }
        throw new Error('Serve the dashboard on localhost for development or use the HTTPS deployment.');
    }

    async function analyzeResume(location, file, getToken) {
        const target = resumeRequestTarget(location);
        const form = new FormData();
        form.set('resume', file);

        const headers = {};
        if (target.allowAuthorization) {
            const token = getToken();
            if (token) headers.Authorization = `Bearer ${token}`;
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 60000);
        try {
            const response = await fetch(target.endpoint, {
                method: 'POST',
                headers,
                body: form,
                signal: controller.signal,
                cache: 'no-store'
            });
            if (!response.ok) {
                throw new Error(`Resume analysis failed (HTTP ${response.status}).`);
            }
            return await response.json();
        } finally {
            clearTimeout(timeout);
        }
    }

    root.JobClusterResumeApi = Object.freeze({ resumeRequestTarget, analyzeResume });
})(globalThis);
