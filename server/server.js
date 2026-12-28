/**
 * JobCluster Jobs API Server
 * Jooble API, local ATS, Mongo-backed account data and optional Redis cache.
 */
'use strict';
require('dotenv').config({ path: __dirname + '/.env' });
const { logEnvStatus } = require('./utils/envValidator');
const connectDB = require('./utils/db');
const { isMongoConnected, pingMongo } = connectDB;
const { createMongoReadiness } = require('./utils/dependencyReadiness');
const { createJobClusterApp } = require('./app');
const redis = require('./utils/redisClient');

let routesLoaded = false;
// Missing required configuration is a fail-closed readiness state. Do not
// allow the legacy auth middleware's fallback signing key to become usable.
const configured = () => routesLoaded &&
    typeof process.env.MONGODB_URI === 'string' && Boolean(process.env.MONGODB_URI.trim()) &&
    typeof process.env.JWT_SECRET === 'string' && Boolean(process.env.JWT_SECRET.trim());
if (process.env.NODE_ENV !== 'production') {
    logEnvStatus(['PORT', 'NODE_ENV', 'MONGODB_URI', 'REDIS_URL', 'JOOBLE_API_KEY',
        'RABBITMQ_URL', 'JWT_SECRET']);
}
const readiness = createMongoReadiness({
    configured,
    connect: connectDB,
    connected: isMongoConnected,
    ping: pingMongo,
    optionalCache: () => Boolean(redis.isRedisConnected()),
});
const built = createJobClusterApp({
    readiness,
    mountRoutes(app) {
        app.use('/api/resume', require('./routes/atsRoutes'));
        app.use('/api/resume', require('./routes/resumeHistoryRoutes'));
        app.use('/api/saved-jobs', require('./routes/saved_jobs'));
        app.use('/api/dashboard', require('./routes/dashboardRoutes'));
        app.use('/api/profile', require('./routes/profileRoutes'));
        app.use('/api/jobs', require('./routes/jobRoutes'));
    },
});
const app = built.app;
routesLoaded = built.routesLoaded;

const PORT = process.env.PORT || 5000;
// Bind first so a dependency outage is externally diagnosable, but API
// readiness remains fail-closed until a successful required DB probe.
function startServer() {
    try {
        const server = app.listen(PORT, () => {
            console.log('HTTP listener bound; waiting for required database readiness');
            readiness.start();
            if (configured()) redis.getClient(); // optional cache, not a readiness gate
        });
        server.on('error', () => {
            readiness.stop();
            console.error('HTTP listener failed');
            process.exitCode = 1;
        });
        server.on('close', () => readiness.stop());
    } catch {
        readiness.stop();
        console.error('HTTP listener failed');
        process.exitCode = 1;
    }
}
startServer();
module.exports = app;
