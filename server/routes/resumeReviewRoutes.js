'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { extname } = require('node:path');
const { TextDecoder } = require('node:util');
const { analyzeResumeText, canonicalResumeLabels } = require('../services/resumeTextAnalysis');
const { minimalResumeResult } = require('../utils/minimalResumeResult');
const { createResumeReceiptService } = require('../services/resumeReceiptService');

function createResumeReviewRouter({ model, jwtSecret }) {
    if (typeof jwtSecret !== 'string' || jwtSecret.length < 32) throw new Error('Strong session secret required for resume review');
    const router = express.Router();
    const labels = canonicalResumeLabels();
    const receipts = createResumeReceiptService(model, labels);
    const upload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 65536, files: 1, fields: 0, parts: 2 },
        fileFilter(req, file, cb) {
            if (file.mimetype !== 'text/plain' || extname(file.originalname).toLowerCase() !== '.txt') return cb(new Error('TXT required'));
            cb(null, true);
        }
    }).single('resume');

    router.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        const bearer = /^Bearer ([^ ]+)$/.exec(req.get('Authorization') || '');
        try {
            if (!bearer) throw new Error();
            const decoded = jwt.verify(bearer[1], jwtSecret, { algorithms: ['HS256'] });
            if (typeof decoded?.id !== 'string' || !decoded.id || decoded.id.length > 256 || !Number.isFinite(decoded.exp)) throw new Error();
            req.resumeOwnerId = decoded.id;
            return next();
        } catch {
            return res.status(401).json({ error: 'Sign-in required' });
        }
    });

    router.post('/scan', (req, res) => {
        upload(req, res, async error => {
            const data = req.file?.buffer;
            try {
                if (error || !data) return res.status(400).json({ error: 'Upload one UTF-8 TXT file, up to 64 KiB' });
                let text;
                try { text = new TextDecoder('utf-8', { fatal: true }).decode(data).trim(); }
                catch { return res.status(400).json({ error: 'Upload one UTF-8 TXT file' }); }
                if (text.length < 50 || text.includes(String.fromCharCode(0))) {
                    return res.status(400).json({ error: 'The TXT file does not contain enough readable resume text' });
                }
                const analysis = analyzeResumeText(text);
                const receipt = await receipts.issue(req.resumeOwnerId, analysis);
                return res.status(201).json({ result: minimalResumeResult(analysis, labels), receipt });
            } catch {
                return res.status(503).json({ error: 'Resume review is unavailable' });
            } finally {
                if (data) data.fill(0);
            }
        });
    });

    router.get('/history', async (req, res) => {
        try {
            const results = await model.find({ ownerId: req.resumeOwnerId, savedAt: { $type: 'date' } })
                .select('analysisScore skills savedAt -_id').sort({ savedAt: -1, _id: -1 }).limit(20).lean();
            return res.json({ results });
        } catch {
            return res.status(503).json({ error: 'Saved reviews are unavailable' });
        }
    });

    router.post('/save', express.json({ limit: '1kb' }), async (req, res) => {
        if (!req.body || Object.keys(req.body).length !== 1 || typeof req.body.receipt !== 'string') {
            return res.status(400).json({ error: 'Provide only a save receipt' });
        }
        try {
            const result = await receipts.save(req.resumeOwnerId, req.body.receipt);
            if (!result) return res.status(404).json({ error: 'Save receipt not available' });
            return res.json({ result });
        } catch {
            return res.status(503).json({ error: 'Resume save is unavailable' });
        }
    });
    router.use((error, req, res, next) => res.status(400).json({ error: 'Invalid resume review request' }));
    return router;
}

module.exports = { createResumeReviewRouter };
