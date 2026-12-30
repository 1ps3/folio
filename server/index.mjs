// Entry point: build the app, listen, and shut down cleanly.
// The routes live in app.mjs so the tests can drive them without a socket.

import { whenQueueIdle } from './acquire.mjs';
import { buildApp } from './app.mjs';
import { DATA_DIR, closeDb } from './db.mjs';

const HOST = process.env.HOST || '0.0.0.0';
// FOLIO_PORT is the name in .env. Docker Compose turns it into the published
// port and always sets PORT itself; without Docker it is the port to listen on.
const PORT_SETTING = process.env.PORT || process.env.FOLIO_PORT || '3000';
const PORT = Number(PORT_SETTING);
const SHUTDOWN_GRACE_MS = 8000;

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`The port must be a number between 1 and 65535 (got "${PORT_SETTING}").`);
  process.exit(1);
}

let app;
try {
  app = await buildApp();
} catch (err) {
  // A setting that cannot be used is explained in one line; anything else keeps its trace.
  console.error(err?.code === 'FOLIO_CONFIG' ? err.message : err);
  closeDb();
  process.exit(1);
}

// One stray rejection should be logged, not take the library offline.
process.on('unhandledRejection', (reason) => {
  console.error('[folio] unhandled rejection:', reason);
});

try {
  await app.listen({ port: PORT, host: HOST });
} catch (err) {
  if (err?.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Stop the other Folio first, or start this one on another port (PORT=3001).`);
  } else {
    console.error('Folio could not start:', err);
  }
  closeDb();
  process.exit(1);
}

const shownHost = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST;
console.log(`folio server listening at http://${shownHost}:${PORT} (mode: ${app.mode}, data: ${DATA_DIR})`);
if (app.clubsEnabled) {
  const enabledProviders = Object.entries(app.clubAuthProviders || {})
    .filter(([, enabled]) => Boolean(enabled))
    .map(([name]) => name);
  console.log(`Book Clubs enabled (auth providers: ${enabledProviders.join(', ') || 'none'}).`);
} else {
  console.log('Book Clubs disabled (FOLIO_CLUBS_ENABLED=false).');
}
if (app.mode === 'all') {
  if (app.authEnabled) {
    console.log('Sign-in is on (FOLIO_PASSWORD is set).');
  } else if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {
    console.log('Sign-in is off: anyone who can reach this address can use Folio. Set FOLIO_PASSWORD to require one.');
  }
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) process.exit(1); // a second Ctrl+C means "now"
  stopping = true;
  console.log(`${signal} received, shutting down.`);
  const giveUp = setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS + 5000);
  giveUp.unref();
  try {
    await app.close();
    // Let downloads that are nearly done finish. Anything still running after
    // the grace period is marked as interrupted on the next start.
    if (app.mode === 'all') {
      await Promise.race([whenQueueIdle(), new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS).unref())]);
    }
  } catch (err) {
    console.error('[folio] error while shutting down:', err);
  } finally {
    closeDb();
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
