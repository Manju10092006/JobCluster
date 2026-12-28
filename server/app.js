'use strict';
const express = require('express');
const cors = require('cors');
const path = require('node:path');

function createJobClusterApp({ readiness, mountRoutes, log = console,
    uploadsDir = path.join(__dirname, 'uploads') }) {
    const app = express();
    app.use(cors({
        origin: '*',
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization']
    }));
    let routesLoaded = false;
    const snapshot = () => {
        try {
            const status = readiness.snapshot();
            const ready = routesLoaded && status.ready === true;
            return { ready, database: ready ? 'ready' : 'unavailable',
                cache: status.cache === 'ready' ? 'ready' : 'unavailable' };
        } catch {
            return { ready: false, database: 'unavailable', cache: 'unavailable' };
        }
    };
    const noStore = res => res.set('Cache-Control', 'no-store');
    // Liveness says only that this HTTP process can answer requests.
    app.get('/live', (_req, res) => noStore(res).json({ status: 'alive' }));
    // Preserve the legacy healthy status/message and make actual readiness
    // explicit; do not return 200 for a bound but unavailable dependency.
    const health = (_req, res) => {
        const status = snapshot();
        noStore(res).status(status.ready ? 200 : 503).json({
            status: status.ready ? 'ok' : 'unavailable',
            message: status.ready ? 'JobCluster Jobs API Server is running' : 'Service temporarily unavailable',
            timestamp: new Date().toISOString(),
            ready: status.ready,
            dependencies: { database: status.database, cache: status.cache },
        });
    };
    app.get('/health', health);
    app.get('/ready', health);
    app.get('/', (_req, res) => {
        res.json({
            name: 'JobCluster Jobs API',
            version: '1.0.0',
            endpoints: {
                health: 'GET /health',
                searchJobs: 'POST /api/jobs/search',
                trendingJobs: 'GET /api/jobs',
                savedJobs: 'GET /api/saved-jobs'
            }
        });
    });

    // Gate before any request-body parser, static upload handler or API
    // routes. CORS preflight and metadata above do not perform app work.
    app.use((_req, res, next) => {
        if (snapshot().ready) return next();
        noStore(res).status(503).json({ success: false, error: 'Service temporarily unavailable' });
    });
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use('/uploads', express.static(uploadsDir));
    app.use((req, _res, next) => {
        if (req.path.startsWith('/api/jobs')) {
            log.log('Job API request');
        }
        next();
    });

    try {
        mountRoutes(app);
        routesLoaded = true;
    } catch {
        // A partial route registration must never be reported ready.
        log.error('Application route initialization failed');
    }

    app.use((_err, _req, res, _next) => {
        log.error('Request failed');
        res.status(500).json({ success: false, error: 'Internal server error' });
    });
    app.use((req, res) => {
        res.status(404).json({ success: false, error: 'Endpoint not found', path: req.originalUrl });
    });
    return { app, routesLoaded };
}
module.exports = { createJobClusterApp };
