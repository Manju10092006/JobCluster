'use strict';

const express = require('express');
const path = require('node:path');
const { createResumeReviewRouter } = require('./resumeReviewRoutes');

function mountLocalResumeReview(app, options) {
    app.use('/api/resume/review', createResumeReviewRouter(options));
    app.use('/local-review/client/src', (req, res, next) => {
        res.set('Content-Security-Policy', "script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'self'; object-src 'none'; frame-src 'none'");
        res.set('Cache-Control', 'no-store');
        next();
    }, express.static(path.resolve(__dirname, '../../client/src')));
}

module.exports = { mountLocalResumeReview };
