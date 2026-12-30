const fs = require('fs');
const net = require('net');
const path = require('path');
const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');

// Load environment variables from backend/.env
dotenv.config({ path: path.join(__dirname, '.env') });

const { connectDB, getDbStatus } = require('./config/db');
const { requireDb } = require('./middleware/authMiddleware');
const { notFound, errorHandler } = require('./middleware/errorMiddleware');

const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const projectRoutes = require('./routes/projectRoutes');
const taskRoutes = require('./routes/taskRoutes');
const activityRoutes = require('./routes/activityRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const dashboardRoutes = require('./routes/dashboardRoutes');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 5000;

const allowedOrigins = [
  process.env.CLIENT_URL,
  'http://localhost:5173',
  'http://127.0.0.1:5173',
].filter(Boolean);

const isLocalDevOrigin = (origin) => {
  if (!origin) return false;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
};

app.use(
  cors({
    origin(origin, callback) {
      // Allow requests with no origin (Postman, curl, Vite proxy), configured CLIENT_URL,
      // or local dev origins on any port when not in production.
      if (
        !origin ||
        allowedOrigins.includes(origin) ||
        (process.env.NODE_ENV !== 'production' && isLocalDevOrigin(origin))
      ) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-bootstrap-key'],
  })
);

app.use(express.json({ limit: '1mb' }));

<<<<<<< HEAD
if (process.env.NODE_ENV !== 'test') {
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      console.log(`[API] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - start}ms)`);
    });
    next();
  });
}

=======
>>>>>>> 783462539d8e64b8972919290c2f7d50aa0df8e8
// Health check endpoint (always responds even while MongoDB is reconnecting)
app.get('/api/health', (req, res) => {
  const database = getDbStatus();
  res.json({
    ok: database.connected,
    service: 'ToggleNest API',
    version: '1.2.0',
    database,
    timestamp: new Date().toISOString(),
  });
});

app.get('/', (req, res) => {
  res.json({
    message: 'ToggleNest API is running',
    health: '/api/health',
  });
});

// DB-backed REST API routes (NFR-03: guarded by requireDb + JWT protect middleware)
app.use('/api/auth', requireDb, authRoutes);
app.use('/api/users', requireDb, userRoutes);
app.use('/api/projects', requireDb, projectRoutes);
app.use('/api/tasks', requireDb, taskRoutes);
app.use('/api/activity', requireDb, activityRoutes);
app.use('/api/notifications', requireDb, notificationRoutes);
app.use('/api/dashboard', requireDb, dashboardRoutes);

// 404 & global error middleware
app.use(notFound);
app.use(errorHandler);

// Single-instance lock to prevent multiple backend server instances running simultaneously
const LOCK_FILE = path.join(__dirname, '.server.lock');
const useInstanceLock = process.env.NODE_ENV !== 'test';
let ownsLock = false;

const isProcessAlive = (pid) => {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

const isPortListening = (port, host = '127.0.0.1') =>
  new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(300);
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

const acquireInstanceLock = async () => {
  if (!useInstanceLock) return true;
  if (fs.existsSync(LOCK_FILE)) {
    try {
      const existing = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
      const existingPid = existing?.pid;
      const existingPort = existing?.port || PORT;
      if (existingPid && existingPid !== process.pid && isProcessAlive(existingPid)) {
        const portActive = await isPortListening(existingPort);
        if (portActive) {
          console.error(
            `[Server] Another ToggleNest backend instance is already running (PID ${existingPid}, port ${existingPort}).`
          );
          console.error('[Server] Stop the existing backend instance before starting a new one.');
          return false;
        }
        console.warn(
          `[Server] Cleaning up stale lock file for PID ${existingPid} (port ${existingPort} is not listening).`
        );
      }
      fs.unlinkSync(LOCK_FILE);
    } catch {
      // Corrupted or stale lock file; safe to remove/overwrite
      try {
        fs.unlinkSync(LOCK_FILE);
      } catch {
        // Ignore
      }
    }
  }
  try {
    fs.writeFileSync(
      LOCK_FILE,
      JSON.stringify({ pid: process.pid, port: PORT, startedAt: new Date().toISOString() }),
      'utf8'
    );
    ownsLock = true;
  } catch (err) {
    console.warn(`[Server] Could not write instance lock file: ${err.message}`);
  }
  return true;
};

const releaseInstanceLock = () => {
  if (!ownsLock) return;
  ownsLock = false;
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const current = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
      if (current?.pid === process.pid) {
        fs.unlinkSync(LOCK_FILE);
      }
    }
  } catch {
    // Ignore cleanup errors on exit
  }
};

let server = null;

// Graceful shutdown (ensures port is released immediately on nodemon restart or Ctrl+C)
let shuttingDown = false;
const gracefulShutdown = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] ${signal} received, shutting down gracefully...`);
  releaseInstanceLock();
  const mongoose = require('mongoose');
  if (server) {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(async () => {
      try {
        await mongoose.connection.close();
      } catch {
        // Ignore close errors during shutdown
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  } else {
    process.exit(0);
  }
};

process.on('exit', releaseInstanceLock);
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGUSR2', () => gracefulShutdown('SIGUSR2'));

(async () => {
  const locked = await acquireInstanceLock();
  if (!locked) {
    process.exit(1);
  }

  // Start HTTP server immediately and connect MongoDB in parallel (prevents crash loops)
  server = app.listen(PORT, () => {
    console.log(`[Server] ToggleNest API listening on http://localhost:${PORT}`);
    connectDB();
  });

  server.on('error', (err) => {
    releaseInstanceLock();
    if (err.code === 'EADDRINUSE') {
      console.error(
        `[Server] Port ${PORT} is already in use by another process. Stop the other process or change PORT in backend/.env.`
      );
      process.exit(1);
    } else {
      console.error('[Server] HTTP server error:', err.message);
    }
  });
})();

// Keep nodemon process stable against unexpected async rejections
process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled Rejection:', reason instanceof Error ? reason.message : reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err.message);
});

module.exports = app;
