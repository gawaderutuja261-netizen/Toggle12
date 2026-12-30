const ActivityLog = require('../models/ActivityLog');
const Notification = require('../models/Notification');

const logActivity = async ({ project, task = null, actor, action, details }) => {
  try {
    await ActivityLog.create({ project, task, actor, action, details });
  } catch (err) {
    console.error('[ActivityLog] Failed to record activity:', err.message);
  }
};

const createNotification = async ({
  recipient,
  actor,
  project,
  task = null,
  type,
  message,
}) => {
  try {
    if (!recipient || String(recipient) === String(actor)) {
      return;
    }
    await Notification.create({
      recipient,
      actor,
      project,
      task,
      type,
      message,
    });
  } catch (err) {
    console.error('[Notification] Failed to create alert:', err.message);
  }
};

module.exports = {
  logActivity,
  createNotification,
};
