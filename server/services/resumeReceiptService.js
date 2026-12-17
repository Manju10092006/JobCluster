'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { minimalResumeResult } = require('../utils/minimalResumeResult');

const hash = value => createHash('sha256').update(value, 'ascii').digest('hex');
const RECEIPT = /^[A-Za-z0-9_-]{43}$/;
const selectResult = '_id analysisScore skills savedAt';
function checkOwner(ownerId) {
    if (typeof ownerId !== 'string' || !ownerId || ownerId.length > 256) {
        throw new TypeError('Verified owner required');
    }
}

// Not a request handler. The caller must supply a verified owner and trusted scan output.
function createResumeReceiptService(model, canonicalLabels, { now = Date.now, ttlMs = 5 * 60 * 1000 } = {}) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 15 * 60 * 1000) {
        throw new TypeError('Invalid receipt lifetime');
    }
    const labels = new Set(canonicalLabels);

    async function issue(ownerId, analysis) {
        checkOwner(ownerId);
        const permitted = minimalResumeResult(analysis, labels);
        const receipt = randomBytes(32).toString('base64url');
        await model.create({
            ...permitted, ownerId, receiptHash: hash(receipt),
            expiresAt: new Date(now() + ttlMs)
        });
        return receipt;
    }

    async function save(ownerId, receipt) {
        checkOwner(ownerId);
        if (typeof receipt !== 'string' || !RECEIPT.test(receipt)) return null;
        const scope = { ownerId, receiptHash: hash(receipt) };
        const stamp = new Date(now());
        // Atomic state transition; promoted rows have no TTL date.
        const promoted = await model.findOneAndUpdate({
            ...scope, savedAt: { $exists: false }, expiresAt: { $gt: stamp }
        }, { $set: { savedAt: stamp }, $unset: { expiresAt: 1 } },
        { new: true, runValidators: true }).select(selectResult).lean();
        if (promoted) return promoted;
        // Same receipt + owner reuses the already persisted result.
        return model.findOne({ ...scope, savedAt: { $exists: true } })
            .select(selectResult).lean();
    }

    return { issue, save };
}

module.exports = { createResumeReceiptService };
