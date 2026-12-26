'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Separate, high-entropy server secret; no default and no guest caching.
// Key lookup is owner + parser version + extension + file bytes, authenticated
// encryption binds the full response to that exact owner-scoped key.
function privateResumeCache(owner, filePath, originalName) {
    const secret = process.env.ATS_CACHE_SECRET;
    if (typeof owner !== 'string' || !owner || owner.length > 256 ||
        typeof secret !== 'string' || Buffer.byteLength(secret.trim()) < 32) return null;

    const derive = label => crypto.createHmac('sha256', secret).update(label).digest();
    const identifier = crypto.createHmac('sha256', derive('jobcluster/ats-cache/v4/lookup'))
        .update(JSON.stringify([owner, path.extname(originalName).toLowerCase()]))
        .update('\n').update(fs.readFileSync(filePath)).digest('hex');
    const key = 'resume:score:v4:' + identifier;
    const encryptionKey = derive('jobcluster/ats-cache/v4/encryption');

    return {
        key,
        seal(value) {
            const nonce = crypto.randomBytes(12);
            const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, nonce);
            cipher.setAAD(Buffer.from(key));
            const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
            return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64');
        },
        open(value) {
            if (typeof value !== 'string' || value.length > 400000) throw new Error('Invalid cache entry');
            const packed = Buffer.from(value, 'base64');
            if (packed.length < 29) throw new Error('Invalid cache entry');
            const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, packed.subarray(0, 12));
            decipher.setAAD(Buffer.from(key));
            decipher.setAuthTag(packed.subarray(12, 28));
            const plaintext = Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]);
            return JSON.parse(plaintext.toString('utf8'));
        }
    };
}

module.exports = { privateResumeCache };
