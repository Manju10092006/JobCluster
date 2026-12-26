/**
 * Resume History Routes
 * GET /api/resume/history - Get user's resume history (requires auth)
 * GET /api/resume/history/:id - Get a specific history item (requires auth)
 * DELETE /api/resume/history/:id - Delete a history item (requires auth)
 */

const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');

function preventCaching(req, res, next) {
    res.set('Cache-Control', 'no-store');
    next();
}
const {
    downloadResume,
    getResumeHistory,
    getResumeHistoryItem,
    deleteResumeHistory
} = require('../controllers/resumeHistoryController');

/**
 * GET /api/resume/history
 * Get all resume history for authenticated user
 */
router.get('/history', preventCaching, auth, getResumeHistory);

/**
 * GET /api/resume/history/:id
 * Get a specific resume history item with full details
 */
router.get('/history/:id', preventCaching, auth, getResumeHistoryItem);
router.get('/download/:id', preventCaching, auth, downloadResume);

/**
 * DELETE /api/resume/history/:id
 * Delete a resume history entry
 */
router.delete('/history/:id', auth, deleteResumeHistory);

module.exports = router;



