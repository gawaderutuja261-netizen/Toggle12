const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { isDbConnected } = require('../config/db');

const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32 || secret === 'replace_with_a_strong_random_secret') {
    throw new Error('JWT_SECRET must be set to a random value of at least 32 characters.');
  }
  return secret;
};

/**
 * Guard routes that require an active MongoDB connection.
 */
const requireDb = (req, res, next) => {
  if (!isDbConnected()) {
    return res.status(503).json({
      message:
        'Database is not connected. Paste a valid  in backend/.env or start local MongoDB.',
    });
  }
  return next();
};

/**
 * Verify JWT Bearer token and attach authenticated user to req.user.
 */
const protect = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Authentication required. Please log in.' });
    }

    const token = authHeader.split(' ')[1];
    if (!token) {
      return res.status(401).json({ message: 'Authentication token missing.' });
    }

    const decoded = jwt.verify(token, getJwtSecret());
    const user = await User.findById(decoded.id).select('-password');
    if (!user) {
      return res.status(401).json({ message: 'User account no longer exists.' });
    }

    req.user = user;
    return next();
  } catch (err) {
    return res.status(401).json({ message: 'Invalid or expired session token. Please log in again.' });
  }
};

/**
 * Enforce Role-Based Access Control (FR-02 / AC-06).
 */
const authorizeRoles = (...roles) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: 'Authentication required.' });
  }
  if (!roles.includes(req.user.role)) {
    return res.status(403).json({
      message: `Access refused: this administrative action requires ${roles.join(' or ')} privileges.`,
    });
  }
  return next();
};

module.exports = {
  getJwtSecret,
  requireDb,
  protect,
  authorizeRoles,
};
