const dns = require('dns');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

const ensureSrvDnsServers = (uri) => {
  if (!/^mongodb\+srv:\/\//i.test(uri || '')) return;
  try {
    const servers = dns.getServers();
    const onlyLoopback =
      servers.length === 0 ||
      servers.every((s) => s === '127.0.0.1' || s === '::1' || s.startsWith('127.'));
    if (onlyLoopback) {
      dns.setServers(['8.8.8.8', '1.1.1.1']);
      console.log('[DB] Using public DNS servers (8.8.8.8, 1.1.1.1) for MongoDB Atlas SRV lookup.');
    }
  } catch {
    // Ignore DNS inspection errors
  }
};

let retryTimer = null;
let lastConnectionError = null;
let localMongodProcess = null;
let isConnecting = false;
let hasConnectedOnce = false;
let authFailed = false;

const isLocalDefaultUri = (uri) =>
  /^mongodb:\/\/(127\.0\.0\.1|localhost)(:27017)?(\/|$|\?)/i.test(uri || '');

const isAuthError = (err) => {
  const msg = err?.message || '';
  return (
    err?.code === 18 ||
    err?.code === 8000 ||
    /bad auth|authentication failed|auth failed/i.test(msg)
  );
};

const hasPlaceholderCredentials = (uri) =>
  !uri ||
  uri.includes('<username>') ||
  uri.includes('<password>') ||
  uri.includes('<db_password>') ||
  uri.includes('<app-user>');

const findBundledMongod = () => {
  const binDir = path.resolve(__dirname, '..', '.mongodb-binaries');
  if (!fs.existsSync(binDir)) return null;
  const entries = fs.readdirSync(binDir);
  const exe = entries.find((name) => /^mongod.*\.(exe)?$/i.test(name) && !name.endsWith('.md'));
  return exe ? path.join(binDir, exe) : null;
};

const isPortOpen = (port = 27017, host = '127.0.0.1') =>
  new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(600);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, host);
  });

const ensureLocalMongodRunning = async () => {
  if (process.env.NODE_ENV === 'test') return false;

  if (await isPortOpen(27017, '127.0.0.1')) {
    return true;
  }

  const mongodPath = findBundledMongod();
  if (!mongodPath) {
    console.warn('[DB] No bundled local MongoDB binary found and port 27017 is not listening.');
    return false;
  }

  const dataDir = path.resolve(__dirname, '..', '.mongodb-data');
  fs.mkdirSync(dataDir, { recursive: true });

  if (!localMongodProcess || localMongodProcess.exitCode !== null) {
    console.log('[DB] Port 27017 is free. Starting bundled local MongoDB...');
    localMongodProcess = spawn(
      mongodPath,
      ['--dbpath', dataDir, '--bind_ip', '127.0.0.1', '--port', '27017'],
      { stdio: 'ignore', windowsHide: true }
    );

    localMongodProcess.on('error', (err) => {
      console.error(`[DB] Failed to start bundled MongoDB: ${err.message}`);
    });

    const stopLocalMongod = () => {
      if (localMongodProcess && localMongodProcess.exitCode === null) {
        try {
          localMongodProcess.kill('SIGTERM');
        } catch {
          // Ignore cleanup errors
        }
      }
    };
    process.once('exit', stopLocalMongod);
  }

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (localMongodProcess && localMongodProcess.exitCode !== null) {
      console.error(
        `[DB] Bundled MongoDB exited with code ${localMongodProcess.exitCode}. Check if .mongodb-data is locked by another process.`
      );
      return false;
    }
    if (await isPortOpen(27017, '127.0.0.1')) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
};

/**
 * Connect to MongoDB safely without crashing the Express/nodemon process.
 * - Does NOT fall back to local MongoDB when Atlas returns an authentication error.
 * - Prevents duplicate connection attempts and infinite retry loops on bad credentials.
 */
const connectDB = async () => {
  if (isConnecting) return false;
  isConnecting = true;
  authFailed = false;

  try {
    const mongoUri = process.env.MONGO_URI && process.env.MONGO_URI.trim();

    if (hasPlaceholderCredentials(mongoUri)) {
      lastConnectionError =
        'MONGO_URI is missing or still contains placeholder credentials in backend/backend/.env';
      console.warn(`[DB] ${lastConnectionError}`);
      console.warn(
        '[DB] Update MONGO_URI in backend/backend/.env with valid Atlas credentials or mongodb://127.0.0.1:27017/togglenest.'
      );
      return false;
    }

    try {
      if (isLocalDefaultUri(mongoUri)) {
        const ready = await ensureLocalMongodRunning();
        if (!ready) {
          throw new Error('Local MongoDB is not running on 127.0.0.1:27017.');
        }
      } else {
        ensureSrvDnsServers(mongoUri);
      }

      await mongoose.connect(mongoUri, {
        serverSelectionTimeoutMS: 5000,
      });

      lastConnectionError = null;
      hasConnectedOnce = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      console.log(`[DB] MongoDB connected: ${mongoose.connection.host}/${mongoose.connection.name}`);
      return true;
    } catch (err) {
      lastConnectionError = err.message;
      console.error(`[DB] MongoDB connection failed: ${err.message}`);

      // Never mask authentication failures with a local fallback or an infinite retry loop
      if (isAuthError(err)) {
        authFailed = true;
        console.error(
          '[DB] Authentication failed. Fix the username/password in MONGO_URI in backend/backend/.env (URL-encode special characters in the password), or switch MONGO_URI to mongodb://127.0.0.1:27017/togglenest.'
        );
        return false;
      }

      // Only fall back to bundled local MongoDB on network/DNS unreachability in non-test mode
      if (process.env.NODE_ENV !== 'test' && !isLocalDefaultUri(mongoUri)) {
        console.warn('[DB] Remote MongoDB unreachable. Checking bundled local MongoDB fallback...');
        const started = await ensureLocalMongodRunning();
        if (started) {
          try {
            if (mongoose.connection.readyState !== 0) {
              await mongoose.disconnect().catch(() => {});
            }
            await mongoose.connect('mongodb://127.0.0.1:27017/togglenest', {
              serverSelectionTimeoutMS: 5000,
            });
            lastConnectionError = null;
            hasConnectedOnce = true;
            if (retryTimer) {
              clearTimeout(retryTimer);
              retryTimer = null;
            }
            console.log(
              `[DB] Fallback local MongoDB connected: ${mongoose.connection.host}/${mongoose.connection.name}`
            );
            return true;
          } catch (fallbackErr) {
            lastConnectionError = fallbackErr.message;
            console.error(`[DB] Local fallback failed: ${fallbackErr.message}`);
          }
        }
      }

      console.warn('[DB] Server remains running. Verify MONGO_URI in backend/backend/.env.');
      scheduleRetry();
      return false;
    }
  } finally {
    isConnecting = false;
  }
};

const scheduleRetry = () => {
  if (retryTimer || authFailed || isConnecting) return;
  const delayMs = process.env.NODE_ENV === 'test' ? 1000 : 10000;
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    if (!authFailed && mongoose.connection.readyState === 0) {
      console.log('[DB] Retrying MongoDB connection...');
      await connectDB();
    }
  }, delayMs);
  if (typeof retryTimer.unref === 'function') {
    retryTimer.unref();
  }
};

mongoose.connection.on('error', (err) => {
  lastConnectionError = err.message;
  if (isAuthError(err)) {
    authFailed = true;
  }
  console.error(`[DB] Mongoose connection error: ${err.message}`);
});

mongoose.connection.on('disconnected', () => {
  if (hasConnectedOnce && !isConnecting && !authFailed) {
    console.warn('[DB] MongoDB disconnected. Scheduling reconnect...');
    scheduleRetry();
  }
});

mongoose.connection.on('connected', () => {
  lastConnectionError = null;
  hasConnectedOnce = true;
  authFailed = false;
});

const isDbConnected = () => mongoose.connection.readyState === 1;

const getDbStatus = () => ({
  connected: isDbConnected(),
  readyState: mongoose.connection.readyState,
  host: isDbConnected() ? mongoose.connection.host : null,
  name: isDbConnected() ? mongoose.connection.name : null,
  error: lastConnectionError,
});

module.exports = {
  connectDB,
  isDbConnected,
  getDbStatus,
};
