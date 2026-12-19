// Consume the legacy OAuth return token before other scripts on the entry page.
// The backend still uses a query parameter: keep this as defense in depth,
// not as a substitute for a code exchange or an HttpOnly server session.
(function () {
    'use strict';

    const url = new URL(window.location.href);
    const values = url.searchParams.getAll('token');
    if (!values.length) return;

    url.searchParams.delete('token');
    try {
        window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    } catch {
        return;
    }

    const [token] = values;
    if (values.length !== 1 || token.length > 8192 ||
        !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return;

    // Retain the existing keys used by different pages. Expected shape here
    // is not authentication; server-side verification remains mandatory.
    try {
        for (const key of ['jc_token', 'jwt', 'authToken', 'token']) {
            window.localStorage.setItem(key, token);
        }
    } catch {
        // Private/blocked storage must not prevent the page from loading.
    }
})();
