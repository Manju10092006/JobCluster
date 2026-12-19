(() => {
    'use strict';
    const mode = document.currentScript.dataset.mode;
    const stageReviewPath = '/local-review/email-stage/client/src/pages/dashboard/index.html';
    if (!['signin', 'signup'].includes(mode) ||
        !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return;

    const header = document.querySelector('.signup-right .form-header');
    const unavailable = header?.querySelector('p');
    if (!unavailable) return;

    const request = (action, body) => fetch('/auth/email/' + action, {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });

    async function init() {
        const response = await fetch('/auth/email/status', { cache: 'no-store', redirect: 'error' });
        if (!response.ok || (await response.json()).enabled !== true) return;

        const form = document.createElement('form');
        form.className = 'signup-form';
        form.innerHTML = `
            <div class="form-group">
                <label for="email-auth-address">Email address</label>
                <input id="email-auth-address" type="email" autocomplete="email" maxlength="254" required>
            </div>
            <div class="form-group">
                <label for="email-auth-code">Email verification code</label>
                <input id="email-auth-code" type="text" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" minlength="32" maxlength="32" pattern="[A-Fa-f0-9]{32}" disabled>
            </div>
            <button class="submit-btn" type="submit">Send email code</button>
            <button class="submit-btn" type="button" hidden>Change email or request a new code</button>`;

        const email = form.querySelector('#email-auth-address');
        const code = form.querySelector('#email-auth-code');
        const [submit, reset] = form.querySelectorAll('button');
        const status = document.createElement('p');
        status.setAttribute('role', 'status');
        status.tabIndex = -1;
        unavailable.textContent = 'Use a one-time email code or continue with Google.';
        header.append(status);
        header.after(form);

        function setPhase(verify) {
            email.readOnly = verify;
            code.disabled = !verify;
            code.required = verify;
            code.parentElement.style.display = verify ? '' : 'none';
            reset.hidden = !verify;
            submit.textContent = verify ? (mode === 'signup' ? 'Verify and create account' : 'Verify and sign in') : 'Send email code';
        }
        setPhase(false);

        reset.addEventListener('click', () => {
            code.value = '';
            setPhase(false);
            status.textContent = '';
            email.focus();
        });

        form.addEventListener('submit', async event => {
            event.preventDefault();
            if (submit.disabled) return;
            const verify = !code.disabled;
            submit.disabled = reset.disabled = true;
            status.textContent = verify ? 'Verifying your code…' : 'Requesting an email code…';
            try {
                const address = email.value.trim();
                if (!verify) {
                    email.readOnly = true;
                    const sent = await request('start', { email: address, mode });
                    if (sent.status !== 202) throw new Error();
                    status.textContent = 'If your address is eligible, you can use the code sent to it.';
                    setPhase(true);
                    code.focus();
                    return;
                }
                const result = await request('finish', { email: address, mode, code: code.value.trim().toLowerCase() });
                code.value = '';
                if (result.status === 401) {
                    status.textContent = 'That code could not be verified. Try again or request a new code.';
                    code.focus();
                    return;
                }
                if (!result.ok) throw new Error();
                const { token, session } = await result.json();
                if (session === true && location.hostname === '127.0.0.1') {
                    const identity = await fetch('/test/review-session', {
                        cache: 'no-store', redirect: 'error', credentials: 'same-origin'
                    });
                    if (!identity.ok) throw new Error();
                    location.assign(stageReviewPath);
                    return;
                }
                if (typeof token !== 'string' || !token) throw new Error();
                // Stage credentials must not reach the existing dashboard's hosted APIs.
                const verified = await fetch('/auth/me', {
                    cache: 'no-store', redirect: 'error', headers: { Authorization: 'Bearer ' + token }
                });
                if (!verified.ok) throw new Error();
                form.remove();
                status.textContent = mode === 'signup'
                    ? 'Your email account was verified in this test environment.'
                    : 'You signed in with email in this test environment.';
                status.focus();
            } catch {
                status.textContent = 'Could not complete the request. Try again.';
                (verify ? code : email).focus();
                if (!verify) email.readOnly = false;
            } finally {
                submit.disabled = reset.disabled = false;
            }
        });
    }
    init().catch(() => { /* Keep the original Google-only view if staging is unavailable. */ });
})();
