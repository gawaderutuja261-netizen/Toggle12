const Project = require('../models/Project');
const Task = require('../models/Task');
const ActivityLog = require('../models/ActivityLog');

// @desc    Get dashboard analytics: project health, completion rates, pending work (FR-08)
// @route   GET /api/dashboard
// @access  Private
const getDashboardSummary = async (req, res, next) => {
  try {
    const projectFilter =
      req.user.role === 'admin'
        ? {}
        : { $or: [{ owner: req.user._id }, { members: req.user._id }] };

    const projects = await Project.find(projectFilter)
      .populate('owner', 'name')
      .sort({ deadline: 1 })
      .lean();

    const projectIds = projects.map((p) => p._id);

    const [tasks, recentActivity] = await Promise.all([
      Task.find({ project: { $in: projectIds } })
        .populate('assignee', 'name avatarColor')
        .populate('project', 'name')
        .lean(),
      ActivityLog.find({ project: { $in: projectIds } })
        .populate('actor', 'name avatarColor')
        .populate('project', 'name')
        .sort({ createdAt: -1 })
        .limit(8)
        .lean(),
    ]);

    const isTodoStatus = (s) => s === 'To-Do' || s === 'To Do';
    const isDoneStatus = (s) => s === 'Done' || s === 'Completed';

    const now = new Date();
    const todoCount = tasks.filter((t) => isTodoStatus(t.status)).length;
    const inProgressCount = tasks.filter((t) => t.status === 'In Progress').length;
    const inReviewCount = tasks.filter((t) => t.status === 'In Review').length;
    const doneCount = tasks.filter((t) => isDoneStatus(t.status)).length;
    const totalTasks = tasks.length;
    const pendingCount = todoCount + inProgressCount + inReviewCount;
    const overdueCount = tasks.filter(
      (t) => !isDoneStatus(t.status) && t.dueDate && new Date(t.dueDate) < now
    ).length;
    const completionRate = totalTasks > 0 ? Math.round((doneCount / totalTasks) * 100) : 0;

    const priorityBreakdown = {
      Urgent: tasks.filter((t) => t.priority === 'Urgent' && !isDoneStatus(t.status)).length,
      High: tasks.filter((t) => t.priority === 'High' && !isDoneStatus(t.status)).length,
      Medium: tasks.filter((t) => t.priority === 'Medium' && !isDoneStatus(t.status)).length,
      Low: tasks.filter((t) => t.priority === 'Low' && !isDoneStatus(t.status)).length,
    };

    const projectHealth = projects.map((project) => {
      const pTasks = tasks.filter((t) => String(t.project?._id || t.project) === String(project._id));
      const pTotal = pTasks.length;
      const pDone = pTasks.filter((t) => isDoneStatus(t.status)).length;
      const pOverdue = pTasks.filter(
        (t) => !isDoneStatus(t.status) && t.dueDate && new Date(t.dueDate) < now
      ).length;
      const pRate = pTotal > 0 ? Math.round((pDone / pTotal) * 100) : 0;
      const deadlinePassed = new Date(project.deadline) < now && pRate < 100;

      let health = 'On Track';
      if (project.status === 'Completed' || (pTotal > 0 && pRate === 100)) {
        health = 'Completed';
      } else if (deadlinePassed || pOverdue > 0) {
        health = 'At Risk';
      }

      return {
        _id: project._id,
        name: project.name,
        deadline: project.deadline,
        status: project.status,
        totalTasks: pTotal,
        doneTasks: pDone,
        pendingTasks: pTotal - pDone,
        overdueTasks: pOverdue,
        completionRate: pRate,
        health,
      };
    });

    const myPendingTasks = tasks
      .filter(
        (t) =>
          !isDoneStatus(t.status) &&
          t.assignee &&
          String(t.assignee._id || t.assignee) === String(req.user._id)
      )
      .slice(0, 6);

    return res.json({
      overview: {
        totalProjects: projects.length,
        activeProjects: projects.filter((p) => p.status === 'Active').length,
        completedProjects: projects.filter((p) => p.status === 'Completed').length,
        totalTasks,
        todoCount,
        inProgressCount,
        inReviewCount,
        doneCount,
        pendingCount,
        overdueCount,
        completionRate,
      },
      priorityBreakdown,
      projectHealth,
      myPendingTasks,
      recentActivity,
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = { getDashboardSummary };
