/**
 * Saved Jobs Controller
 * Handles saving, unsaving, and fetching saved jobs for authenticated users.
 */

const { createHash } = require('node:crypto');
const SavedJob = require('../models/SavedJob');
const { redisGet, redisSet, redisDel } = require('../middleware/redisSafe');

const MAX_ID = 2048;
const MAX_URL = 2048;
const CONTROL = /[\u0000-\u001f\u007f]/;

function boundedText(value, max, required = false) {
    return typeof value === 'string' && value.length <= max && !CONTROL.test(value) &&
        (!required || value.trim().length > 0);
}

function ownerId(req) {
    const id = req.user?.id || req.user?.userId || req.userId;
    return boundedText(id, 256, true) ? id : null;
}

function validJobId(id) {
    return boundedText(id, MAX_ID, true);
}

function safeUrl(value) {
    // A missing or placeholder application link is valid, not a clickable URL.
    if (value === undefined || value === null || value === '' || value === '#') return '#';
    if (!boundedText(value, MAX_URL, true) || /\s|\\/.test(value) ||
        !/^https?:\/\//i.test(value)) return null;
    try {
        const parsed = new URL(value);
        if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname ||
            parsed.username || parsed.password) return null;
        // Preserve exact existing URL identifiers rather than canonicalizing
        // them and accidentally breaking duplicate detection/removal.
        return value;
    } catch {
        return null;
    }
}

function optionalText(value, max) {
    return value === undefined || value === null ? '' :
        boundedText(value, max) ? value : null;
}

function jobInput(job) {
    if (!job || typeof job !== 'object' || Array.isArray(job) ||
        !boundedText(job.title, 256, true) || !boundedText(job.company, 256, true)) return null;
    const location = optionalText(job.location, 256);
    // Numeric salary is a legitimate provider value; never coerce objects.
    const salary = typeof job.salary === 'number' && Number.isFinite(job.salary)
        ? String(job.salary) : optionalText(job.salary, 256);
    const jobType = optionalText(job.jobType || job.type, 128);
    const source = optionalText(job.source, 64);
    if ([location, salary, jobType, source].includes(null)) return null;
    if (job.jobId !== undefined && job.jobId !== null && job.jobId !== '' && !validJobId(job.jobId)) return null;
    for (const link of [job.url, job.applyLink, job.link]) {
        if (safeUrl(link) === null) return null;
    }
    const url = safeUrl(job.url || job.applyLink || job.link);
    if (url === null) return null;
    const jobId = url !== '#' ? url : (job.jobId || `${job.title}|${job.company}|${location}`);
    if (!validJobId(jobId)) return null;
    return { jobId, title: job.title, company: job.company, location, salary,
        jobType, applyLink: url, url, source: source || 'jooble' };
}

function cacheKey(userId) {
    // Derived owner-specific disposable cache namespace; no raw owner in keys
    // that shared Redis diagnostics might print. Mongo remains authoritative.
    return 'saved_jobs:v2:' + createHash('sha256').update(userId).digest('hex');
}

function unauthorized(res) {
    return res.status(401).json({ success: false, error: 'User ID not found in token' });
}

/** POST /api/saved-jobs */
const saveJob = async (req, res) => {
    try {
        const userId = ownerId(req);
        if (!userId) return unauthorized(res);
        const job = jobInput(req.body?.job);
        if (!job) return res.status(400).json({ success: false, error: 'Invalid job data' });

        // Neither selector accepts an object, array or query operator.
        const existing = await SavedJob.findOne({ userId, jobId: job.jobId });
        if (existing) {
            return res.json({ success: true, saved: true, jobId: existing.jobId,
                message: 'Job is already saved' });
        }
        const savedJob = new SavedJob({ userId, ...job, createdAt: new Date() });
        await savedJob.save();
        await redisDel(cacheKey(userId));
        return res.json({ success: true, saved: true, jobId: savedJob.jobId });
    } catch (error) {
        if (error?.code === 11000) {
            return res.json({ success: true, saved: true, message: 'Job is already saved' });
        }
        console.error('Saved job write failed');
        return res.status(500).json({ success: false, error: 'Failed to save job' });
    }
};

/** DELETE /api/saved-jobs */
const unsaveJob = async (req, res) => {
    try {
        const userId = ownerId(req);
        if (!userId) return unauthorized(res);
        const jobId = req.body?.jobId;
        if (!validJobId(jobId)) {
            return res.status(400).json({ success: false, error: 'Invalid jobId' });
        }
        const deleted = await SavedJob.findOneAndDelete({ userId, jobId });
        if (!deleted) {
            return res.status(404).json({ success: false, error: 'Saved job not found' });
        }
        await redisDel(cacheKey(userId));
        return res.json({ success: true, saved: false, message: 'Job removed from saved jobs' });
    } catch {
        console.error('Saved job removal failed');
        return res.status(500).json({ success: false, error: 'Failed to remove saved job' });
    }
};

/** GET /api/saved-jobs */
const getSavedJobs = async (req, res) => {
    try {
        const userId = ownerId(req);
        if (!userId) return unauthorized(res);
        const key = cacheKey(userId);
        const cachedData = await redisGet(key);
        if (cachedData) {
            try {
                const parsed = JSON.parse(cachedData);
                if (Array.isArray(parsed)) return res.json({ success: true, jobs: parsed });
            } catch {
                // The disposable cache is an optimization, not the owner store.
            }
        }
        const savedJobs = await SavedJob.find({ userId })
            .sort({ createdAt: -1 })
            .select('jobId title company location salary jobType url source createdAt');
        await redisSet(key, JSON.stringify(savedJobs), 86400);
        return res.json({ success: true, jobs: savedJobs });
    } catch {
        console.error('Saved job read failed');
        return res.status(500).json({ success: false, error: 'Failed to fetch saved jobs' });
    }
};

module.exports = { saveJob, unsaveJob, getSavedJobs };
