'use strict';

document.addEventListener('DOMContentLoaded', async () => {
    const loc = window.location;
    if (!(loc.hostname === '127.0.0.1' || loc.hostname === 'localhost') ||
        !loc.pathname.startsWith('/local-review/')) return;
    const panel = document.getElementById('local-opt-in-review');
    const file = document.getElementById('local-review-file');
    const status = document.getElementById('local-review-status');
    const save = document.getElementById('local-review-save');
    const scan = document.getElementById('local-review-scan');
    document.body.classList.add('local-resume-review-mode');
    panel.hidden = false;
    let receipt = null;
    const historyButton = document.getElementById('local-history-refresh');
    const historyList = document.getElementById('local-history-list');
    const historyStatus = document.getElementById('local-history-status');

    function notice(text) { status.textContent = text; }
    const cookieStage = loc.hostname === '127.0.0.1' &&
        loc.pathname === '/local-review/email-stage/client/src/pages/dashboard/index.html';
    let stageOwner = null;
    function session() { return cookieStage ? stageOwner : localStorage.getItem('jc_token'); }
    function sessionHeaders(identity) {
        return cookieStage ? { 'X-JobCluster-Test-Owner': identity } : { Authorization: 'Bearer ' + identity };
    }
    if (cookieStage) {
        try {
            const result = await fetch('/test/review-session', {
                redirect: 'error', cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(5000)
            });
            if (result.ok) {
                const { id } = await result.json();
                if (typeof id === 'string' && /^email-[0-9a-f-]{36}$/.test(id)) stageOwner = id;
            }
        } catch { /* Fail closed without the local gateway. */ }
        if (stageOwner) {
            const signOut = document.createElement('button');
            signOut.type = 'button';
            signOut.className = 'resume-review-submit';
            signOut.textContent = 'Sign out of local email session';
            signOut.addEventListener('click', async () => {
                signOut.disabled = true;
                try {
                    const result = await fetch('/test/review-session/signout', {
                        method: 'POST', headers: sessionHeaders(stageOwner), credentials: 'same-origin',
                        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000)
                    });
                    if (result.status !== 204) throw new Error();
                    stageOwner = receipt = null;
                    historyList.replaceChildren();
                    save.hidden = true;
                    loc.assign('/src/pages/signin.html');
                } catch {
                    notice('Could not sign out of this local session. Refresh and try again.');
                    signOut.disabled = false;
                }
            });
            panel.append(signOut);
        }
    }
    async function request(endpoint, body, isJSON = false) {
        const token = session();
        if (!token) throw new Error('Sign in to this local dashboard first.');
        const headers = sessionHeaders(token);
        if (isJSON) headers['Content-Type'] = 'application/json';
        const response = await fetch('/api/resume/review/' + endpoint, {
            method: 'POST', headers, body, redirect: 'error', cache: 'no-store',
            credentials: 'same-origin', signal: AbortSignal.timeout(15000)
        });
        if (response.status === 401) throw new Error('Your local session is missing or expired.');
        if (response.status === 404 && isJSON) throw new Error('This result can no longer be saved. Run the review again.');
        if (!response.ok) throw new Error(isJSON ? 'Could not save this result. Try again.' : 'Review failed. Choose one readable UTF-8 TXT file under 64 KiB.');
        return response.json();
    }
    async function removeReview(item, row, button, token) {
        if (session() !== token) {
            historyList.replaceChildren();
            historyStatus.textContent = 'Session changed. Refresh saved reviews.';
            return;
        }
        const when = new Date(item.savedAt).toLocaleString();
        if (!window.confirm('Remove the saved review from ' + when + ' (score ' + item.analysisScore + ')? This cannot be undone.')) return;
        button.disabled = true;
        historyStatus.textContent = 'Removing saved review...';
        try {
            const target = '/api/resume/review/history/' + encodeURIComponent(item.reviewId);
            const response = await fetch(target, {
                method: 'DELETE', headers: sessionHeaders(token),
                redirect: 'error', cache: 'no-store', credentials: 'same-origin',
                signal: AbortSignal.timeout(15000)
            });
            if (session() !== token) {
                historyList.replaceChildren();
                historyStatus.textContent = 'Session changed. Refresh saved reviews.';
                return;
            }
            if (response.status === 401) {
                historyList.replaceChildren();
                historyStatus.textContent = 'Your local session is missing or expired.';
            } else if (response.status === 404) {
                historyStatus.textContent = 'This saved review is no longer available. Refresh saved reviews.';
            } else if (response.status !== 204) {
                historyStatus.textContent = 'Could not remove this saved review. Try again.';
            } else {
                row.remove();
                historyStatus.textContent = historyList.children.length ?
                    'Saved review removed.' : 'Saved review removed. No saved reviews yet.';
                historyButton.focus();
            }
        } catch {
            historyStatus.textContent = 'Could not remove this saved review. Try again.';
        } finally {
            button.disabled = false;
        }
    }

    async function loadHistory() {
        const token = session();
        historyButton.disabled = true;
        historyList.replaceChildren();
        historyStatus.textContent = 'Loading saved reviews...';
        try {
            if (!token) throw new Error('Sign in to view your local saved reviews.');
            const response = await fetch('/api/resume/review/history', {
                headers: sessionHeaders(token), redirect: 'error', cache: 'no-store',
                credentials: 'same-origin', signal: AbortSignal.timeout(15000)
            });
            if (response.status === 401) throw new Error('Your local session is missing or expired.');
            if (!response.ok) throw new Error('Could not load saved reviews. Try again.');
            const payload = await response.json();
            if (session() !== token) {
                historyStatus.textContent = 'Session changed. Refresh saved reviews.';
                return;
            }
            for (const item of payload.results) {
                const row = document.createElement('li');
                const when = new Date(item.savedAt).toLocaleString();
                row.textContent = when + ' | Score: ' + item.analysisScore + ' | Skills: ' + (item.skills.join(', ') || 'none detected');
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'local-review-remove';
                button.textContent = 'Remove saved review';
                button.setAttribute('aria-label', 'Remove saved review from ' + when + ', score ' + item.analysisScore);
                button.addEventListener('click', () => removeReview(item, row, button, token));
                row.append(' ', button);
                historyList.append(row);
            }
            historyStatus.textContent = payload.results.length ? 'Showing up to 20 recent saved reviews.' : 'No saved reviews yet.';
        } catch (error) {
            historyStatus.textContent = error.name === 'TimeoutError' || error instanceof TypeError ?
                'Could not load saved reviews. Try again.' : error.message;
        } finally {
            historyButton.disabled = false;
        }
    }
    historyButton.addEventListener('click', loadHistory);
    window.addEventListener('storage', event => {
        if (event.key === 'jc_token' || event.key === null) {
            historyList.replaceChildren();
            historyStatus.textContent = 'Session changed. Refresh saved reviews.';
        }
    });

    scan.addEventListener('click', async () => {
        receipt = null;
        save.hidden = true;
        const picked = file.files[0];
        if (!picked || !picked.name.toLowerCase().endsWith('.txt') || picked.size > 65536) {
            notice('Choose one UTF-8 TXT file up to 64 KiB.');
            return;
        }
        file.disabled = true;
        scan.disabled = true;
        notice('Reviewing your file…');
        try {
            const data = new FormData();
            data.set('resume', picked);
            const payload = await request('scan', data);
            receipt = payload.receipt;
            const skills = payload.result.skills.join(', ') || 'none detected';
            notice('Review complete. Score: ' + payload.result.analysisScore + '. Skills: ' + skills + '. Not saved.');
            save.hidden = false;
        } catch (err) {
            notice(err.message);
        } finally {
            file.value = '';
            scan.disabled = false;
            file.disabled = false;
        }
    });
    file.addEventListener('change', () => {
        receipt = null;
        save.hidden = true;
        notice('');
    });
    save.addEventListener('click', async () => {
        if (!receipt) return;
        save.disabled = true;
        scan.disabled = true;
        file.disabled = true;
        try {
            await request('save', JSON.stringify({ receipt }), true);
            receipt = null;
            save.hidden = true;
            notice('Saved to your local account. Use Local saved review history to see it.');
        } catch (err) {
            notice(err.message);
        } finally {
            save.disabled = false;
            scan.disabled = false;
            file.disabled = false;
        }
    });
});
