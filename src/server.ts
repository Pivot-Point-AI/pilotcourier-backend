import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';

import connectDB from './config/database';
import routes from './routes';
import { notFound, errorHandler } from './middleware/error.middleware';
import logger from './utils/logger';
import { assertRequiredEnv } from './config/env';
import { loadStripeKey } from './services/stripe-key.service';
import { startGuestMaintenance } from './services/guest-maintenance';

const app = express();

// The API runs behind nginx; trust that hop so rate limits count each visitor,
// not the proxy's single address. Set TRUST_PROXY_HOPS=0 when serving directly.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));


// ── Security ───────
// ─────────────────────────────────────────────────────────
app.use(helmet());
const allowedOrigins = [
  'http://localhost:3000',
  'https://pilotcourier.com',
  'https://www.pilotcourier.com',
  'https://pilot-courier.vercel.app',
  ...(process.env.FRONTEND_URL ? [process.env.FRONTEND_URL] : []),
  ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()) : []),
];



app.use(cors({
  origin: (origin, callback) => {
    // allow server-to-server / curl with no origin
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    // Not an error: the browser simply gets no CORS headers and blocks the call (no 500 page, no stack trace).
    callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
}));

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please try again later.' },
});
app.use('/api/', limiter);

// ── Stripe webhook needs raw body ───────────────────────────────────────────
app.post('/api/payments/stripe/webhook', express.raw({ type: 'application/json' }));

// ── Body Parsing ─────────────────────────────────────────────────────────────
// The 1 MB limit stays everywhere except the ticket document upload, which parses its own (larger) body after authentication.
const defaultJson = express.json({ limit: '1mb' });
const TICKET_UPLOAD_PATH = /^\/api\/auth\/tickets\/[a-f\d]{24}\/attachments\/?$/i;
app.use((req, res, next) => (req.method === 'POST' && TICKET_UPLOAD_PATH.test(req.path) ? next() : defaultJson(req, res, next)));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// ── Logging ──────────────────────────────────────────────────────────────────
if (process.env.NODE_ENV !== 'test') {
  app.use(morgan('combined', {
    stream: { write: (message: string) => logger.http(message.trim()) },
  }));
}

// ── Routes ───────────────────────────────────────────────────────────────────
app.use('/api', routes);

// ── 404 & Error Handlers ─────────────────────────────────────────────────────
app.use(notFound);
app.use(errorHandler);

// ── Bootstrap ────────────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT || '5000', 10);

const start = async () => {
  // Fail the deploy loudly if a required secret is missing instead of running on a public default.
  assertRequiredEnv();
  await connectDB();
  await loadStripeKey();
  startGuestMaintenance();
  app.listen(PORT, () => {
    logger.info(`🚀 Pilot Courier API running on port ${PORT} [${process.env.NODE_ENV || 'development'}]`);
  });
};

start().catch((err) => {
  logger.error('Failed to start server:', err);
  process.exit(1);
});

export default app;
