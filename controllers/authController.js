const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { getJwtSecret } = require('../middleware/authMiddleware');

// Lightweight in-memory rate limiter for failed login attempts
const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 60 * 1000;
const MAX_FAILED_LOGIN_ATTEMPTS = 5;

const getLoginKey = (req) => `${req.ip || 'unknown'}:${String(req.body?.email || '').toLowerCase().trim()}`;

const isLoginRateLimited = (key) => {
  const entry = loginAttempts.get(key);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    loginAttempts.delete(key);
    return false;
  }
  return entry.count >= MAX_FAILED_LOGIN_ATTEMPTS;
};

const recordFailedLogin = (key) => {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
};

const clearFailedLogins = (key) => {
  loginAttempts.delete(key);
};

const generateToken = (user) =>
  jwt.sign({ id: user._id, role: user.role }, getJwtSecret(), {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });

const sanitizeUser = (user) => ({
  _id: user._id,
  name: user.name,
  email: user.email,
  role: user.role,
  avatarColor: user.avatarColor,
  createdAt: user.createdAt,
});

// @desc    Register a new user (admin or member)
// @route   POST /api/auth/register
// @access  Public
const registerUser = async (req, res, next) => {
  try {
    const { name, email, password, role } = req.body || {};

    if (typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ message: 'Name, email, and password are required.' });
    }

    const cleanName = name.trim();
    const cleanEmail = email.toLowerCase().trim();

    if (cleanName.length < 2) {
      return res.status(400).json({ message: 'Name must be at least 2 characters.' });
    }
    if (!/^\S+@\S+\.\S+$/.test(cleanEmail)) {
      return res.status(400).json({ message: 'Please provide a valid email address.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters.' });
    }

    const existing = await User.findOne({ email: cleanEmail });
    if (existing) {
      return res.status(409).json({ message: 'An account with this email already exists.' });
    }

    const isBootstrapAdmin = role === 'admin' && process.env.ADMIN_BOOTSTRAP_KEY &&
      req.get('x-admin-bootstrap-key') === process.env.ADMIN_BOOTSTRAP_KEY;
    if (role === 'admin' && !isBootstrapAdmin) {
      return res.status(403).json({ message: 'Admin registration requires the configured bootstrap key.' });
    }
    const assignedRole = isBootstrapAdmin ? 'admin' : 'member';
    const user = await User.create({
      name: cleanName,
      email: cleanEmail,
      password,
      role: assignedRole,
    });

    return res.status(201).json({
      user: sanitizeUser(user),
      token: generateToken(user),
    });
  } catch (err) {
    return next(err);
  }
};

// @desc    Authenticate user & get JWT
// @route   POST /api/auth/login
// @access  Public
const loginUser = async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
      return res.status(400).json({ message: 'Email and password are required.' });
    }

    const rateKey = getLoginKey(req);
    if (isLoginRateLimited(rateKey)) {
      return res.status(429).json({
        message: 'Too many failed login attempts. Please wait a minute and try again.',
      });
    }
    // Count attempt synchronously before async DB lookup to block concurrent bursts
    recordFailedLogin(rateKey);

    const cleanEmail = email.toLowerCase().trim();
    const user = await User.findOne({ email: cleanEmail }).select('+password');
    if (!user) {
      return res.status(401).json({ message: 'Invalid email or password.' });
    }

    const isMatch = await user.matchPassword(password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid email or password.' });
    }

    clearFailedLogins(rateKey);
    return res.json({
      user: sanitizeUser(user),
      token: generateToken(user),
    });
  } catch (err) {
    return next(err);
  }
};

// @desc    Get current logged-in user
// @route   GET /api/auth/me
// @access  Private
const getCurrentUser = async (req, res) => {
  res.json({ user: sanitizeUser(req.user) });
};

module.exports = {
  registerUser,
  loginUser,
  getCurrentUser,
};
