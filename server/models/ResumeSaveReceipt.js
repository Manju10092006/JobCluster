'use strict';

const mongoose = require('mongoose');

const schema = new mongoose.Schema({
    ownerId: { type: String, required: true },
    receiptHash: { type: String, required: true, unique: true, select: false },
    analysisScore: { type: Number, required: true, min: 0, max: 100 },
    skills: { type: [String], required: true },
    expiresAt: { type: Date, expires: 0 },
    savedAt: { type: Date }
}, { versionKey: false, strict: 'throw' });

schema.index({ ownerId: 1, savedAt: -1, _id: -1 });

module.exports = mongoose.model('ResumeSaveReceipt', schema);
