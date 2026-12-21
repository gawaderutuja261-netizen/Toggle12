const ActivityLog = require('../models/ActivityLog');
const Project = require('../models/Project');
const { canAccessProject } = require('./projectController');

// @desc    Get activity log entries (FR-09 / AC-05)
// @route   GET /api/activity
// @access  Private
const getActivityLogs = async (req, res, next) => {
  try {
    const { projectId, limit = 50 } = req.query;
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);

    let filter = {};
    if (projectId) {
      const project = await Project.findById(projectId).lean();
      if (!project) {
        return res.status(404).json({ message: 'Project not found.' });
      }
      if (!canAccessProject(project, req.user)) {
        return res.status(403).json({ message: 'You do not have access to this project.' });
      }
      filter.project = projectId;
    } else if (req.user.role !== 'admin') {
      const accessibleProjects = await Project.find({
        $or: [{ owner: req.user._id }, { members: req.user._id }],
      })
        .select('_id')
        .lean();
      filter.project = { $in: accessibleProjects.map((p) => p._id) };
    }

    const logs = await ActivityLog.find(filter)
      .populate('actor', 'name email role avatarColor')
      .populate('project', 'name')
      .sort({ createdAt: -1 })
      .limit(safeLimit)
      .lean();

    return res.json({ logs });
  } catch (err) {
    return next(err);
  }
};

module.exports = { getActivityLogs };
