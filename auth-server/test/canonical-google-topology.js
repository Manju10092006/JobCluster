'use strict';

const authPaths = ['/auth/google', '/auth/google/callback', '/auth/google/failure', '/auth/me', '/auth/logout'];
const catchAll = '/((?!assets|images|videos|fonts|.*\\..*).*)';

function isHttpsOrigin(value) {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && value === url.origin;
    } catch { return false; }
}

// Narrow, offline topology contract, not a Vercel routing emulator. Only
// current literal paths/catch-all and exact HTTPS auth rewrites are modeled.
function assessCanonicalGoogleTopology({ config, pages, canonicalOrigin, upstreamOrigin, callbackURL, sessionOptions }) {
    const blockers = [];
    const originsValid = isHttpsOrigin(canonicalOrigin) && isHttpsOrigin(upstreamOrigin) && canonicalOrigin !== upstreamOrigin;
    if (!originsValid) blockers.push('canonical_or_upstream_origin_invalid');
    if (!originsValid || callbackURL !== canonicalOrigin + '/auth/google/callback') {
        blockers.push('provider_callback_not_canonical');
    }

    for (const page of ['signin', 'signup']) {
        // Known repository HTML contract: exactly one Google control, relative
        // href, with literal quoted attributes. Unrecognized markup fails closed.
        const anchors = (pages?.[page]?.match(/<a\b[^>]*>/gi) || []).filter(tag =>
            /\sclass\s*=\s*["'][^"']*\bsocial-btn\s+google\b[^"']*["']/i.test(tag));
        const href = anchors.length === 1 ? anchors[0].match(/\shref\s*=\s*["']([^"']*)["']/i)?.[1] : undefined;
        if (href !== '/auth/google') blockers.push(page + '_google_control_not_same_origin');
    }

    const rewrites = config?.rewrites;
    const supported = originsValid && config?.outputDirectory === '.' &&
        Object.keys(config).every(key => ['buildCommand', 'outputDirectory', 'rewrites'].includes(key)) &&
        Array.isArray(rewrites) && rewrites.every(rule => rule && Object.keys(rule).length === 2 &&
            Object.keys(rule).every(key => ['source', 'destination'].includes(key)) &&
            typeof rule.source === 'string' && typeof rule.destination === 'string' &&
            (rule.source === catchAll || /^\/[\w/.-]+$/.test(rule.source)) &&
            (/^\/[\w/.-]+$/.test(rule.destination) ||
                (authPaths.includes(rule.source) && rule.destination === upstreamOrigin + rule.source)));
    if (!supported) blockers.push('unsupported_canonical_rewrite_configuration');
    else for (const path of authPaths) {
        const match = rewrites.find(rule => rule.source === path || rule.source === catchAll);
        if (match?.destination !== upstreamOrigin + path) blockers.push('canonical_auth_route_missing:' + path);
    }

    const cookie = sessionOptions?.cookie;
    if (!cookie || cookie.secure !== true || cookie.httpOnly !== true ||
        cookie.sameSite !== 'lax' || cookie.domain !== undefined ||
        (cookie.path !== undefined && cookie.path !== '/')) {
        blockers.push('session_cookie_not_secure_host_only');
    }
    const store = sessionOptions?.store;
    if (!store || typeof store !== 'object' || store.constructor?.name === 'MemoryStore' ||
        !['get', 'set', 'destroy'].every(method => typeof store[method] === 'function')) {
        blockers.push('explicit_non_memory_session_store_required');
    }
    return blockers;
}

module.exports = { assessCanonicalGoogleTopology };
