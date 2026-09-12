import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';

// Load .env
import dotenv from 'dotenv';
dotenv.config();

import authRoute from './routes/auth.js';
import userRoute from './routes/users.js';
import mainRoute from './routes/main.js';
import chatRoute from './routes/chat.js';
import diaryRoute from './routes/diary.js';
import reasonRoute from './routes/reason.js';
import healthRoute from './routes/health.js';
import adminRoute from './routes/admin.js';
import staffAuthRoute from './routes/staffAuth.js';
import staffApplicationsRoute from './routes/staffApplications.js';
// import analysisRoute from './routes/analysis.js';
import { errorHandler } from './middleware/errorHandler.js';
import requestId from './middleware/requestId.js';
import { renderMetrics, metricsContentType } from './middleware/metrics.js';
import path from 'path';

const app = express();

app.set('trust proxy', 1); // Trust first proxy for secure headers

// Correlation id: assign/adopt X-Request-Id before anything else so every
// downstream log line, error body, and outbound inference call can carry it.
app.use(requestId);

// Security middleware
/*
    - Helmet helps you secure your Express apps by setting various HTTP headers.
    - ex. some useful protection options:
    - X-Frame-Options: DENY, prevents the page from clickjacking attacks.
    - X-XSS-Protection: 1; mode=block, enables the XSS filter in browsers.
    - Strict-Transport-Security: max-age=31536000; includeSubDomains, enforces HTTPS.
*/
app.use(helmet());
/*
    - CORS (Cross-Origin Resource Sharing) allows your server to specify who can access its resources.
    - In development, allowing all origins is fine.
    - In production, you should set options for example:
    - origins: ["https://frontenddomain.com", ..."]
    - methods: ["GET", "POST", "PUT", "DELETE"]
    - credentials: true, if you need to allow cookies or HTTP authentication.
    - allowHeaders: ["Content-Type", "Authorization", ...], for common headers.
*/
app.use(
    cors({
        origin:
            process.env.NODE_ENV === 'development'
                ? '*'
                : process.env.CORS_ORIGIN,
    })
);

// Logging
/*
    - Morgan is a logging middleware for Node.js HTTP servers.
    - We append the request correlation id (assigned by the requestId
      middleware above) so access-log lines can be tied back to the same
      submission traced through errors, metrics, and the inference service
      (spec 1.4: request-id appears in access logs). `combined` alone omits it.
*/
morgan.token('request-id', (req) => req.requestId || '-');
app.use(
    morgan(
        ':remote-addr - :remote-user [:date[clf]] ":method :url HTTP/:http-version"' +
            ' :status :res[content-length] ":referrer" ":user-agent" req_id=:request-id',
    ),
);

// Body parsing middleware
/*
    - express.json() parses incoming requests with JSON payloads.
    - express.urlencoded() parses incoming requests with URL-encoded payloads.
    - limit: '10mb' allows larger payloads, useful for file uploads.
*/
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Routes
app.use('/api/auth', authRoute);
app.use('/api/staff-auth', staffAuthRoute);
app.use('/api/staff', staffApplicationsRoute);
app.use('/api/user', userRoute);
app.use('/api/main', mainRoute);
app.use('/api/chat', chatRoute);
app.use('/api/diaries', diaryRoute);
app.use('/api/reason', reasonRoute);
app.use('/api/health', healthRoute);
app.use('/api/admin', adminRoute);
// app.use('/api/analysis', analysisRoute);

// Test api
app.get('/api/alive', (req, res) => {
    console.log('alive');
    res.json({ message: `Server is alive in ${process.env.NODE_ENV} mode.` });
});

// Test api intentional error for alert testing
app.get('/api/_debug/boom', (req, res, next) => {
    next(new Error('intentional boom for alert test'));
});

// Internal-only Prometheus metrics endpoint. Deliberately mounted OUTSIDE
// the `/api/` path so the public nginx `/api/` location cannot proxy to it
// (spec: "Metrics endpoint is not publicly routable"). Scrape topology is an
// ops follow-up; this route only guarantees the surface exists internally.
app.get('/metrics', async (req, res) => {
    try {
        res.set('Content-Type', metricsContentType);
        res.end(await renderMetrics());
    } catch (err) {
        res.status(500).end(String(err?.message || err));
    }
});

// Error handling middleware (logs + Discord alert for 5xx via src/utils/alert.js)
app.use(errorHandler);

export default app;
