'use strict';
/**
 * Vercel serverless entry point.
 *
 * - Exports the Express app (Vercel wraps it as the /api/* function).
 * - The serverless filesystem is read-only, so the SQLite DB lives in /tmp
 *   (see server/paths.js) and is created + seeded with clearly-labelled
 *   sample data the first time a function instance wakes up.
 *
 * Local development is unaffected: `npm start` still runs server/index.js
 * directly against ./data.
 */
require('dotenv').config();
const { getDb } = require('../server/db');
const { app } = require('../server/index');

// Run migrations; seed sample data if this instance has an empty database.
const db = getDb();
const seeded = db.prepare('SELECT id FROM companies WHERE slug = ?').get('aurora-demo');
if (!seeded) {
  console.log('[vercel] empty database on this instance - seeding sample data…');
  require('../server/seed'); // synchronous; writes labelled SAMPLE data + runs detection
}

module.exports = app;
