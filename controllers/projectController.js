const Project = require('../models/Project');
const Task = require('../models/Task');
const User = require('../models/User');
const ActivityLog = require('../models/ActivityLog');
const Notification = require('../models/Notification');
const { logActivity, createNotification } = require('../utils/activityHelper');

const isTodoStatus = (status) => status === 'To-Do' || status === 'To Do';
const isDoneStatus = (status) => status === 'Done' || status === 'Completed';

const computeProjectStats = (tasks) => {
  const now = new Date();
  const todoCount = tasks.filter((t) => isTodoStatus(t.status)).length;
  const inProgressCount = tasks.filter((t) => t.status === 'In Progress').length;
  const inReviewCount = tasks.filter((t) => t.status === 'In Review').length;
  const doneCount = tasks.filter((t) => isDoneStatus(t.status)).length;
  const totalTasks = tasks.length;
  const overdueCount = tasks.filter(
    (t) => !isDoneStatus(t.status) && t.dueDate && new Date(t.dueDate) < now
  ).length;
  const completionRate = totalTasks > 0 ? Math.round((doneCount / totalTasks) * 100) : 0;
  return {
    totalTasks,
    todoCount,
    inProgressCount,
    inReviewCount,
    doneCount,
    overdueCount,
    completionRate,
  };
};

const canAccessProject = (project, user) => {
  if (!project || !user) return false;
  if (user.role === 'admin') return true;
  const uid = String(user._id);
  const ownerId = String(project.owner?._id || project.owner);
  if (ownerId === uid) return true;
  if (project.manager && String(project.manager?._id || project.manager) === uid) return true;
  return (project.members || []).some((m) => String(m?._id || m) === uid);
};

// @desc    Get all projects accessible to current user (with task counts)
// @route   GET /api/projects
// @access  Private
const getProjects = async (req, res, next) => {
  try {
    const filter =
      req.user.role === 'admin'
        ? {}
        : { $or: [{ owner: req.user._id }, { manager: req.user._id }, { members: req.user._id }] };

    const projects = await Project.find(filter)
      .populate('owner', 'name email role avatarColor')
      .populate('manager', 'name email role avatarColor')
      .populate('members', 'name email role avatarColor')
      .sort({ createdAt: -1 })
      .lean();

    const projectIds = projects.map((p) => p._id);
    const tasks = await Task.find({ project: { $in: projectIds } })
      .select('project status dueDate')
      .lean();

    const enriched = projects.map((project) => {
      const pTasks = tasks.filter((t) => String(t.project) === String(project._id));
      return {
        ...project,
        stats: computeProjectStats(pTasks),
      };
    });

    return res.json({ projects: enriched });
  } catch (err) {
    return next(err);
  }
};

// @desc    Create a new project (FR-03 / AC-01)
// @route   POST /api/projects
// @access  Private
const createProject = async (req, res, next) => {
  try {
    const { name, description, startDate, deadline, status, priority, managerId, memberIds } =
      req.body || {};

    if (!name || !deadline) {
      return res.status(400).json({ message: 'Project name and deadline are required.' });
    }

    const parsedDeadline = new Date(deadline);
    if (Number.isNaN(parsedDeadline.getTime())) {
      return res.status(400).json({ message: 'Please provide a valid deadline date.' });
    }

    let parsedStartDate = new Date();
    if (startDate) {
      parsedStartDate = new Date(startDate);
      if (Number.isNaN(parsedStartDate.getTime())) {
        return res.status(400).json({ message: 'Please provide a valid start date.' });
      }
    }

    const requestedMemberIds = Array.isArray(memberIds) ? [...new Set(memberIds.map(String))] : [];
    const validMembers = await User.find({ _id: { $in: requestedMemberIds } }).select('_id').lean();
    if (validMembers.length !== requestedMemberIds.length) {
      return res.status(400).json({ message: 'One or more selected members do not exist.' });
    }

    let resolvedManagerId = req.user._id;
    if (managerId) {
      const managerUser = await User.findById(managerId).select('_id').lean();
      if (!managerUser) {
        return res.status(400).json({ message: 'Selected project manager does not exist.' });
      }
      resolvedManagerId = managerUser._id;
    }

    const uniqueMemberIds = new Set([
      String(req.user._id),
      String(resolvedManagerId),
      ...requestedMemberIds,
    ]);

    const project = await Project.create({
      name: name.trim(),
      description: (description || '').trim(),
      startDate: parsedStartDate,
      deadline: parsedDeadline,
      status: ['Active', 'On Hold', 'Completed'].includes(status) ? status : 'Active',
      priority: ['Low', 'Medium', 'High', 'Urgent'].includes(priority) ? priority : 'Medium',
      manager: resolvedManagerId,
      owner: req.user._id,
      members: Array.from(uniqueMemberIds),
    });

    await logActivity({
      project: project._id,
      actor: req.user._id,
      action: 'PROJECT_CREATED',
      details: `${req.user.name} created project "${project.name}"`,
    });

    for (const memberId of uniqueMemberIds) {
      await createNotification({
        recipient: memberId,
        actor: req.user._id,
        project: project._id,
        type: 'PROJECT_CREATED',
        message: `${req.user.name} created project "${project.name}" and added you to the team`,
      });
    }

    const populated = await Project.findById(project._id)
      .populate('owner', 'name email role avatarColor')
      .populate('manager', 'name email role avatarColor')
      .populate('members', 'name email role avatarColor')
      .lean();

    return res.status(201).json({
      project: {
        ...populated,
        stats: computeProjectStats([]),
      },
    });
  } catch (err) {
    return next(err);
  }
};

// @desc    Get single project by ID
// @route   GET /api/projects/:id
// @access  Private
const getProjectById = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id)
      .populate('owner', 'name email role avatarColor')
      .populate('manager', 'name email role avatarColor')
      .populate('members', 'name email role avatarColor')
      .lean();

    if (!project) {
      return res.status(404).json({ message: 'Project not found.' });
    }

    if (!canAccessProject(project, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this project.' });
    }

    const pTasks = await Task.find({ project: project._id }).select('status dueDate').lean();
    return res.json({
      project: {
        ...project,
        stats: computeProjectStats(pTasks),
      },
    });
  } catch (err) {
    return next(err);
  }
};

// @desc    Update project details or team members
// @route   PUT /api/projects/:id
// @access  Private (Admin or Project Owner)
const updateProject = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) {
      return res.status(404).json({ message: 'Project not found.' });
    }

    const isOwner = String(project.owner) === String(req.user._id);
    const isManager = project.manager && String(project.manager) === String(req.user._id);
    if (req.user.role !== 'admin' && !isOwner && !isManager) {
      return res.status(403).json({
        message: 'Access refused: only an administrator, project owner, or project manager can update this project.',
      });
    }

    const { name, description, startDate, deadline, status, priority, managerId, memberIds } =
      req.body || {};

    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ message: 'Project name cannot be empty.' });
      }
      project.name = name.trim();
    }
    if (description !== undefined && typeof description === 'string') {
      project.description = description.trim();
    }
    if (startDate !== undefined) {
      if (startDate) {
        const parsedStart = new Date(startDate);
        if (Number.isNaN(parsedStart.getTime())) {
          return res.status(400).json({ message: 'Invalid start date.' });
        }
        project.startDate = parsedStart;
      }
    }
    if (deadline !== undefined) {
      const parsed = new Date(deadline);
      if (Number.isNaN(parsed.getTime())) {
        return res.status(400).json({ message: 'Invalid deadline date.' });
      }
      project.deadline = parsed;
    }
    if (status && ['Active', 'On Hold', 'Completed'].includes(status)) {
      project.status = status;
    }
    if (priority && ['Low', 'Medium', 'High', 'Urgent'].includes(priority)) {
      project.priority = priority;
    }
    if (managerId !== undefined) {
      if (!managerId) {
        project.manager = project.owner;
      } else {
        const managerUser = await User.findById(managerId).select('_id').lean();
        if (!managerUser) {
          return res.status(400).json({ message: 'Selected project manager does not exist.' });
        }
        project.manager = managerUser._id;
        if (!project.members.some((m) => String(m) === String(managerUser._id))) {
          project.members.push(managerUser._id);
        }
      }
    }

    let addedMemberIds = [];
    let removedMemberIds = [];
    if (Array.isArray(memberIds)) {
      const previousMembers = new Set((project.members || []).map(String));
      const requestedMemberIds = [...new Set(memberIds.map(String))];
      const validMembers = await User.find({ _id: { $in: requestedMemberIds } }).select('_id name').lean();
      if (validMembers.length !== requestedMemberIds.length) {
        return res.status(400).json({ message: 'One or more selected members do not exist.' });
      }
      const merged = new Set([
        String(project.owner),
        ...(project.manager ? [String(project.manager)] : []),
        ...requestedMemberIds,
      ]);
      addedMemberIds = [...merged].filter((id) => !previousMembers.has(id));
      removedMemberIds = [...previousMembers].filter((id) => !merged.has(id));
      project.members = Array.from(merged);

      // Unassign tasks belonging to removed members so no stale assignees remain
      if (removedMemberIds.length > 0) {
        await Task.updateMany(
          { project: project._id, assignee: { $in: removedMemberIds } },
          { $set: { assignee: null } }
        );
      }
    }

    await project.save();

    if (addedMemberIds.length > 0 || removedMemberIds.length > 0) {
      const changedUsers = await User.find({
        _id: { $in: [...addedMemberIds, ...removedMemberIds] },
      })
        .select('_id name')
        .lean();
      const nameById = new Map(changedUsers.map((u) => [String(u._id), u.name]));

      for (const id of addedMemberIds) {
        await logActivity({
          project: project._id,
          actor: req.user._id,
          action: 'MEMBER_ADDED',
          details: `${req.user.name} added ${nameById.get(id) || 'a member'} to "${project.name}"`,
        });
        await createNotification({
          recipient: id,
          actor: req.user._id,
          project: project._id,
          type: 'MEMBER_ADDED',
          message: `${req.user.name} added you to project "${project.name}"`,
        });
      }
      for (const id of removedMemberIds) {
        await logActivity({
          project: project._id,
          actor: req.user._id,
          action: 'MEMBER_REMOVED',
          details: `${req.user.name} removed ${nameById.get(id) || 'a member'} from "${project.name}"`,
        });
      }
    } else {
      await logActivity({
        project: project._id,
        actor: req.user._id,
        action: 'PROJECT_UPDATED',
        details: `${req.user.name} updated project "${project.name}"`,
      });
      for (const memberId of project.members || []) {
        await createNotification({
          recipient: memberId,
          actor: req.user._id,
          project: project._id,
          type: 'PROJECT_UPDATED',
          message: `${req.user.name} updated project "${project.name}"`,
        });
      }
    }

    const [populated, pTasks] = await Promise.all([
      Project.findById(project._id)
        .populate('owner', 'name email role avatarColor')
        .populate('manager', 'name email role avatarColor')
        .populate('members', 'name email role avatarColor')
        .lean(),
      Task.find({ project: project._id }).select('status dueDate').lean(),
    ]);

    return res.json({
      project: {
        ...populated,
        stats: computeProjectStats(pTasks),
      },
    });
  } catch (err) {
    return next(err);
  }
};

// @desc    Delete a project and all its tasks/logs (Admin-only action for FR-02 / AC-06)
// @route   DELETE /api/projects/:id
// @access  Private (Admin only)
const deleteProject = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) {
      return res.status(404).json({ message: 'Project not found.' });
    }

    await Promise.all([
      Task.deleteMany({ project: project._id }),
      ActivityLog.deleteMany({ project: project._id }),
      Notification.deleteMany({ project: project._id }),
      project.deleteOne(),
    ]);

    return res.json({ message: `Project "${project.name}" deleted successfully.` });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  canAccessProject,
  getProjects,
  createProject,
  getProjectById,
  updateProject,
  deleteProject,
};
