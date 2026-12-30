const User = require('../models/User');
const Project = require('../models/Project');
const Task = require('../models/Task');

// @desc    List workspace users for member selection & task assignment
// @route   GET /api/users
// @access  Private
const getWorkspaceUsers = async (req, res, next) => {
  try {
    const users = await User.find({})
      .select('_id name email role avatarColor createdAt')
      .sort({ name: 1 });
    return res.json({ users });
  } catch (err) {
    return next(err);
  }
};

// @desc    Admin-only user directory with workload stats (FR-02 / AC-06)
// @route   GET /api/users/admin/all
// @access  Private (Admin only)
const getAdminUsersDirectory = async (req, res, next) => {
  try {
    const users = await User.find({})
      .select('_id name email role avatarColor createdAt')
      .sort({ createdAt: -1 })
      .lean();

    const [projects, tasks] = await Promise.all([
      Project.find({}).select('owner members').lean(),
      Task.find({}).select('assignee status').lean(),
    ]);

    const enriched = users.map((u) => {
      const uid = String(u._id);
      const projectCount = projects.filter(
        (p) => String(p.owner) === uid || (p.members || []).some((m) => String(m) === uid)
      ).length;
      const assignedTasks = tasks.filter((t) => t.assignee && String(t.assignee) === uid);
      const completedTasks = assignedTasks.filter((t) => t.status === 'Done').length;

      return {
        ...u,
        projectCount,
        assignedTaskCount: assignedTasks.length,
        completedTaskCount: completedTasks,
      };
    });

    return res.json({ users: enriched });
  } catch (err) {
    return next(err);
  }
};

// @desc    Update a user's role (FR-02 / AC-06)
// @route   PATCH /api/users/:id/role
// @access  Private (Admin only)
const updateUserRole = async (req, res, next) => {
  try {
    const { role } = req.body;
    if (!['admin', 'member'].includes(role)) {
      return res.status(400).json({ message: 'Role must be either "admin" or "member".' });
    }

    if (String(req.params.id) === String(req.user._id) && role !== 'admin') {
      return res.status(400).json({ message: 'You cannot demote your own active admin account.' });
    }

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { role },
      { new: true, runValidators: true }
    ).select('_id name email role avatarColor createdAt');

    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    return res.json({ user });
  } catch (err) {
    return next(err);
  }
};

// @desc    Admin-only create a new team member account
// @route   POST /api/users
// @access  Private (Admin only)
const createTeamMember = async (req, res, next) => {
  try {
    const { name, email, password, role = 'member' } = req.body || {};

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
    if (!['admin', 'member'].includes(role)) {
      return res.status(400).json({ message: 'Role must be either "admin" or "member".' });
    }

    const existing = await User.findOne({ email: cleanEmail });
    if (existing) {
      return res.status(409).json({ message: 'An account with this email already exists.' });
    }

    const user = await User.create({
      name: cleanName,
      email: cleanEmail,
      password,
      role,
    });

    return res.status(201).json({
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        avatarColor: user.avatarColor,
        createdAt: user.createdAt,
        projectCount: 0,
        assignedTaskCount: 0,
        completedTaskCount: 0,
      },
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  getWorkspaceUsers,
  getAdminUsersDirectory,
  updateUserRole,
  createTeamMember,
};
