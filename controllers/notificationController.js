const Notification = require('../models/Notification');
const Task = require('../models/Task');

// @desc    Get notifications/alerts for current user (FR-10)
// @route   GET /api/notifications
// @access  Private
const getNotifications = async (req, res, next) => {
  try {
    // Generate approaching-deadline alerts (within next 48 hours) if not already created
    const now = new Date();
    const soon = new Date(now.getTime() + 48 * 60 * 60 * 1000);
    const approachingTasks = await Task.find({
      assignee: req.user._id,
      status: { $nin: ['Done', 'Completed'] },
      dueDate: { $gte: now, $lte: soon },
    })
      .populate('project', 'name')
      .select('_id title project dueDate')
      .lean();

    if (approachingTasks.length > 0) {
      const existingAlerts = await Notification.find({
        recipient: req.user._id,
        type: 'DEADLINE_APPROACHING',
        task: { $in: approachingTasks.map((t) => t._id) },
      })
        .select('task')
        .lean();
      const alertedTaskIds = new Set(existingAlerts.map((a) => String(a.task)));

      for (const task of approachingTasks) {
        if (!alertedTaskIds.has(String(task._id))) {
          await Notification.create({
            recipient: req.user._id,
            actor: req.user._id,
            project: task.project?._id || task.project,
            task: task._id,
            type: 'DEADLINE_APPROACHING',
            message: `Deadline approaching for "${task.title}" in ${task.project?.name || 'your project'}`,
          });
        }
      }
    }

    const notifications = await Notification.find({ recipient: req.user._id })
      .populate('actor', 'name avatarColor')
      .populate('project', 'name')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    const unreadCount = notifications.filter((n) => !n.read).length;
    return res.json({ notifications, unreadCount });
  } catch (err) {
    return next(err);
  }
};

// @desc    Mark a single notification as read
// @route   PATCH /api/notifications/:id/read
// @access  Private
const markNotificationRead = async (req, res, next) => {
  try {
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.id, recipient: req.user._id },
      { read: true },
      { new: true }
    );

    if (!notification) {
      return res.status(404).json({ message: 'Notification not found.' });
    }

    return res.json({ notification });
  } catch (err) {
    return next(err);
  }
};

// @desc    Mark all notifications as read
// @route   PATCH /api/notifications/read-all
// @access  Private
const markAllNotificationsRead = async (req, res, next) => {
  try {
    await Notification.updateMany(
      { recipient: req.user._id, read: false },
      { read: true }
    );
    return res.json({ message: 'All alerts marked as read.' });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  getNotifications,
  markNotificationRead,
  markAllNotificationsRead,
};
