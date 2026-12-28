'use strict';
const mongoose = require('mongoose');

async function connectDB() {
    const mongoURI = process.env.MONGODB_URI;
    if (typeof mongoURI !== 'string' || !mongoURI.trim()) {
        throw Error('Database configuration unavailable');
    }
    // Let the readiness supervisor handle initial failures and retries.
    // No raw URI, host or driver error is logged here.
    return mongoose.connect(mongoURI, {
        serverSelectionTimeoutMS: 10000,
        connectTimeoutMS: 5000,
    });
}
function isMongoConnected() {
    return mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db);
}
async function pingMongo() {
    if (!isMongoConnected()) throw Error('Database unavailable');
    const result = await mongoose.connection.db.command({ ping: 1, maxTimeMS: 2000 },
        { readPreference: 'primary' });
    if (!result || result.ok !== 1) throw Error('Database unavailable');
}
module.exports = connectDB;
module.exports.isMongoConnected = isMongoConnected;
module.exports.pingMongo = pingMongo;
