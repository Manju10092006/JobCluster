/**
 * ATS Routes - Local Resume Analysis
 * POST /api/resume/ats
 * 
 * 100% LOCAL - No external AI APIs
 */

const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('node:fs');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

const { createAtsObserver } = require('../utils/atsObserver');
const { analyzeResume } = require('../controllers/atsController');

// ============================================================
// STAGE UPLOADS OUTSIDE THE REPOSITORY AND WEB ROOT
// ============================================================
const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobcluster-ats-'));
process.once('exit', () => {
    try {
        fs.rmSync(uploadsDir, { recursive: true, force: true });
    } catch {
        console.error('Unable to remove temporary resume staging directory');
    }
});

const storage = multer.diskStorage({
    destination: uploadsDir,
    filename(req, file, cb) {
        cb(null, randomUUID() + path.extname(file.originalname).toLowerCase());
    }
});

const FORMAT_TYPES = new Map([
    ['.pdf', new Set(['application/pdf'])],
    ['.doc', new Set(['application/msword'])],
    ['.docx', new Set(['application/vnd.openxmlformats-officedocument.wordprocessingml.document'])],
    ['.txt', new Set(['text/plain'])],
    ['.jpg', new Set(['image/jpeg', 'image/jpg'])],
    ['.jpeg', new Set(['image/jpeg', 'image/jpg'])],
    ['.png', new Set(['image/png'])]
]);
const ALLOWED_EXTENSIONS = [...FORMAT_TYPES.keys()];

function fileFilter(req, file, cb) {
    const allowed = FORMAT_TYPES.get(path.extname(file.originalname).toLowerCase());
    if (!allowed?.has(file.mimetype)) {
        return cb(new Error('Upload a supported file with a matching format: PDF, DOC, DOCX, TXT, JPG or PNG.'));
    }
    return cb(null, true);
}

// ============================================================
// MULTER UPLOAD INSTANCE
// ============================================================
const upload = multer({
    storage: storage,
    fileFilter: fileFilter,
    limits: {
        fileSize: 5 * 1024 * 1024,
        files: 1,
        fields: 0
    }
});

// ============================================================
// ERROR HANDLING MIDDLEWARE FOR MULTER
// ============================================================
const handleMulterError = (err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({
                success: false,
                error: 'File size must be less than 5MB'
            });
        }
        return res.status(400).json({
            success: false,
            error: `Upload error: ${err.message}`
        });
    } else if (err) {
        return res.status(400).json({
            success: false,
            error: err.message || 'Invalid file upload'
        });
    }
    next();
};

// ============================================================
// ROUTES
// ============================================================

/**
 * POST /api/resume/ats
 * Upload and analyze resume locally (no AI APIs)
 */
router.post('/ats', createAtsObserver(), upload.single('resume'), handleMulterError, analyzeResume);

/**
 * GET /api/resume/ats/health
 * Health check for ATS endpoint
 */
router.get('/ats/health', (req, res) => {
    res.json({
        success: true,
        message: 'Local ATS Analyzer is ready',
        mode: '100% LOCAL - No external AI',
        supportedFormats: ALLOWED_EXTENSIONS
    });
});

module.exports = router;

