'use strict';

const dashboard = '/src/pages/dashboard/index.html';
const catchAll = '/((?!assets|images|videos|fonts|.*\\..*).*)';

// Deliberately narrow offline model: literal sources, and the current client
// catch-all. Unknown routing features fail closed rather than guessing priority.
function assessGoogleReturn(target, config, fileExists) {
    const url = new URL(target);
    const blockers = [];
    if (url.search || url.hash) blockers.push('callback_url_contains_client_payload');
    if (config.outputDirectory !== '.' ||
        Object.keys(config).some(key => !['buildCommand', 'outputDirectory', 'rewrites'].includes(key)) ||
        !Array.isArray(config.rewrites) ||
        config.rewrites.some(rule => Object.keys(rule).some(key => !['source', 'destination'].includes(key)) ||
            typeof rule.destination !== 'string' || !/^\/[\w/.-]+$/.test(rule.destination) ||
            (rule.source !== catchAll && (typeof rule.source !== 'string' || !/^\/[\w/.-]+$/.test(rule.source))))) {
        return [...blockers, 'unsupported_rewrite_configuration'];
    }
    const match = config.rewrites.find(rule => rule.source === url.pathname ||
        (rule.source === catchAll && !url.pathname.includes('.') && !/^\/(assets|images|videos|fonts)/.test(url.pathname)));
    if ((match?.destination ?? url.pathname) !== dashboard) blockers.push('callback_does_not_resolve_to_dashboard');
    else if (!fileExists(dashboard)) blockers.push('dashboard_file_missing');
    return blockers;
}

module.exports = { assessGoogleReturn };
