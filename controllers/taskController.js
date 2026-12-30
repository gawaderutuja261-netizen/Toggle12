const Task = require('../models/Task');
const Project = require('../models/Project');
const User = require('../models/User');
const { canAccessProject } = require('./projectController');
const { logActivity, createNotification } = require('../utils/activityHelper');

const VALID_TASK_STATUSES = ['To-Do', 'To Do', 'In Progress', 'In Review', 'Done', 'Completed'];
const isDoneTaskStatus = (s) => s === 'Done' || s === 'Completed';

// @desc    Get tasks (optionally filtered by projectId)
// @route   GET /api/tasks
// @access  Private
const getTasks = async (req, res, next) => {
  try {
    const { projectId, status, priority } = req.query;

    let query = {};
    if (projectId) {
      const project = await Project.findById(projectId).lean();
      if (!project) {
        return res.status(404).json({ message: 'Project not found.' });
      }
      if (!canAccessProject(project, req.user)) {
        return res.status(403).json({ message: 'You do not have access to this project.' });
      }
      query.project = projectId;
    } else if (req.user.role !== 'admin') {
      const accessibleProjects = await Project.find({
        $or: [{ owner: req.user._id }, { manager: req.user._id }, { members: req.user._id }],
      })
        .select('_id')
        .lean();
      query.project = { $in: accessibleProjects.map((p) => p._id) };
    }

    if (status && VALID_TASK_STATUSES.includes(status)) {
      query.status = status;
    }
    if (priority && ['Low', 'Medium', 'High', 'Urgent'].includes(priority)) {
      query.priority = priority;
    }

    const tasks = await Task.find(query)
      .populate('assignee', 'name email role avatarColor')
      .populate('createdBy', 'name email role avatarColor')
      .populate('project', 'name status deadline')
      .sort({ position: 1, createdAt: 1 });

    return res.json({ tasks });
  } catch (err) {
    return next(err);
  }
};

// @desc    Create a new task inside a project (FR-04, FR-06, FR-07)
// @route   POST /api/tasks
// @access  Private
const createTask = async (req, res, next) => {
  try {
    const { title, description, status, priority, dueDate, projectId, assigneeId } = req.body;

    if (!title || !projectId) {
      return res.status(400).json({ message: 'Task title and projectId are required.' });
    }

    const project = await Project.findById(projectId);
    if (!project) {
      return res.status(404).json({ message: 'Project not found.' });
    }

    if (!canAccessProject(project, req.user)) {
      return res.status(403).json({ message: 'You do not have access to add tasks to this project.' });
    }

    const validStatus = VALID_TASK_STATUSES.includes(status) ? status : 'To-Do';
    const validPriority = ['Low', 'Medium', 'High', 'Urgent'].includes(priority) ? priority : 'Medium';

    let validAssignee = null;
    let assigneeUser = null;
    if (assigneeId) {
      if (!project.members.some((memberId) => String(memberId) === String(assigneeId)) && String(project.owner) !== String(assigneeId)) {
        return res.status(400).json({ message: 'Assignee must belong to the project team.' });
      }
      assigneeUser = await User.findById(assigneeId).select('_id name');
      if (!assigneeUser) {
        return res.status(400).json({ message: 'Selected assignee does not exist.' });
      }
      validAssignee = assigneeUser._id;
    }

    if (dueDate) {
      const parsedDue = new Date(dueDate);
      if (Number.isNaN(parsedDue.getTime())) {
        return res.status(400).json({ message: 'Please provide a valid due date.' });
      }
    }

    const lastInColumn = await Task.findOne({ project: project._id, status: validStatus })
      .sort({ position: -1 })
      .select('position')
      .lean();
    const nextPosition = lastInColumn ? lastInColumn.position + 1 : 0;

    const task = await Task.create({
      title: title.trim(),
      description: (description || '').trim(),
      status: validStatus,
      priority: validPriority,
      dueDate: dueDate ? new Date(dueDate) : null,
      position: nextPosition,
      project: project._id,
      assignee: validAssignee,
      createdBy: req.user._id,
    });

    await logActivity({
      project: project._id,
      task: task._id,
      actor: req.user._id,
      action: 'TASK_CREATED',
      details: `${req.user.name} created task "${task.title}" in ${task.status}`,
    });

    if (assigneeUser) {
      await logActivity({
        project: project._id,
        task: task._id,
        actor: req.user._id,
        action: 'TASK_ASSIGNED',
        details: `${req.user.name} assigned "${task.title}" to ${assigneeUser.name}`,
      });

      await createNotification({
        recipient: assigneeUser._id,
        actor: req.user._id,
        project: project._id,
        task: task._id,
        type: 'TASK_ASSIGNED',
        message: `${req.user.name} assigned you to "${task.title}" in ${project.name}`,
      });
    }

    const populated = await Task.findById(task._id)
      .populate('assignee', 'name email role avatarColor')
      .populate('createdBy', 'name email role avatarColor')
      .populate('project', 'name status deadline');

    return res.status(201).json({ task: populated });
  } catch (err) {
    return next(err);
  }
};

// @desc    Update task details (title, description, status, priority, dueDate, assignee)
// @route   PUT /api/tasks/:id
// @access  Private
const updateTask = async (req, res, next) => {
  try {
    const task = await Task.findById(req.params.id);
    if (!task) {
      return res.status(404).json({ message: 'Task not found.' });
    }

    let project = await Project.findById(task.project);
    if (!project || !canAccessProject(project, req.user)) {
      return res.status(403).json({ message: 'You do not have access to update this task.' });
    }

    const previousStatus = task.status;
    const previousAssignee = task.assignee ? String(task.assignee) : null;

    const { title, description, status, priority, dueDate, assigneeId, position, projectId } = req.body;

    if (projectId && String(projectId) !== String(project._id)) {
      const targetProject = await Project.findById(projectId);
      if (!targetProject || !canAccessProject(targetProject, req.user)) {
        return res.status(403).json({ message: 'You do not have access to move this task to that project.' });
      }
      project = targetProject;
      task.project = targetProject._id;

      // Ensure existing assignee belongs to the destination project unless explicitly changed
      if (assigneeId === undefined && task.assignee) {
        const assigneeInTarget =
          targetProject.members.some((memberId) => String(memberId) === String(task.assignee)) ||
          String(targetProject.owner) === String(task.assignee);
        if (!assigneeInTarget) {
          return res.status(400).json({
            message: 'Current assignee is not a member of the target project. Reassign or unassign the task first.',
          });
        }
      }
    }

    if (title !== undefined) {
      if (typeof title !== 'string' || !title.trim()) {
        return res.status(400).json({ message: 'Task title cannot be empty.' });
      }
      task.title = title.trim();
    }
    if (description !== undefined && typeof description === 'string') {
      task.description = description.trim();
    }
    if (status && VALID_TASK_STATUSES.includes(status)) {
      task.status = status;
    }
    if (priority && ['Low', 'Medium', 'High', 'Urgent'].includes(priority)) {
      task.priority = priority;
    }
    if (dueDate !== undefined) {
      if (!dueDate) {
        task.dueDate = null;
      } else {
        const parsedDue = new Date(dueDate);
        if (Number.isNaN(parsedDue.getTime())) {
          return res.status(400).json({ message: 'Invalid due date.' });
        }
        task.dueDate = parsedDue;
      }
    }
    if (typeof position === 'number') {
      task.position = position;
    }

    let newAssigneeUser = null;
    if (assigneeId !== undefined) {
      if (!assigneeId) {
        task.assignee = null;
      } else {
        if (!project.members.some((memberId) => String(memberId) === String(assigneeId)) && String(project.owner) !== String(assigneeId)) {
          return res.status(400).json({ message: 'Assignee must belong to the project team.' });
        }
        newAssigneeUser = await User.findById(assigneeId).select('_id name');
        if (!newAssigneeUser) {
          return res.status(400).json({ message: 'Selected assignee does not exist.' });
        }
        task.assignee = newAssigneeUser._id;
      }
    }

    await task.save();

    // Activity logs & Notifications (FR-09, FR-10)
    if (previousStatus !== task.status) {
      await logActivity({
        project: project._id,
        task: task._id,
        actor: req.user._id,
        action: 'STATUS_CHANGED',
        details: `${req.user.name} moved "${task.title}" from ${previousStatus} to ${task.status}`,
      });

      if (isDoneTaskStatus(task.status)) {
        await logActivity({
          project: project._id,
          task: task._id,
          actor: req.user._id,
          action: 'TASK_COMPLETED',
          details: `${req.user.name} completed "${task.title}" in ${project.name}`,
        });
        const recipients = new Set([String(project.owner), String(task.createdBy)]);
        for (const recipientId of recipients) {
          await createNotification({
            recipient: recipientId,
            actor: req.user._id,
            project: project._id,
            task: task._id,
            type: 'TASK_COMPLETED',
            message: `${req.user.name} completed "${task.title}" in ${project.name}`,
          });
        }
      }
    }

    const currentAssignee = task.assignee ? String(task.assignee) : null;
    if (previousAssignee !== currentAssignee && newAssigneeUser) {
      await logActivity({
        project: project._id,
        task: task._id,
        actor: req.user._id,
        action: 'TASK_ASSIGNED',
        details: `${req.user.name} assigned "${task.title}" to ${newAssigneeUser.name}`,
      });

      await createNotification({
        recipient: newAssigneeUser._id,
        actor: req.user._id,
        project: project._id,
        task: task._id,
        type: 'TASK_ASSIGNED',
        message: `${req.user.name} assigned you to "${task.title}" in ${project.name}`,
      });
    }

    if (previousStatus === task.status && previousAssignee === currentAssignee) {
      await logActivity({
        project: project._id,
        task: task._id,
        actor: req.user._id,
        action: 'TASK_UPDATED',
        details: `${req.user.name} updated details for "${task.title}"`,
      });

      const updateRecipients = new Set([
        ...(task.assignee ? [String(task.assignee)] : []),
        String(project.owner),
      ]);
      for (const recipientId of updateRecipients) {
        await createNotification({
          recipient: recipientId,
          actor: req.user._id,
          project: project._id,
          task: task._id,
          type: 'TASK_UPDATED',
          message: `${req.user.name} updated task "${task.title}" in ${project.name}`,
        });
      }
    }

    const populated = await Task.findById(task._id)
      .populate('assignee', 'name email role avatarColor')
      .populate('createdBy', 'name email role avatarColor')
      .populate('project', 'name status deadline');

    return res.json({ task: populated });
  } catch (err) {
    return next(err);
  }
};

// @desc    Fast status & column order update for Kanban drag-and-drop (FR-05 / AC-03)
// @route   PATCH /api/tasks/:id/status
// @access  Private
const updateTaskStatus = async (req, res, next) => {
  try {
    const { status, position } = req.body;
    if (!VALID_TASK_STATUSES.includes(status)) {
      return res.status(400).json({
        message: 'Status must be "To-Do", "To Do", "In Progress", "In Review", "Done", or "Completed".',
      });
    }

    const task = await Task.findById(req.params.id);
    if (!task) {
      return res.status(404).json({ message: 'Task not found.' });
    }

    const project = await Project.findById(task.project);
    if (!project || !canAccessProject(project, req.user)) {
      return res.status(403).json({ message: 'You do not have access to move this task.' });
    }

    const previousStatus = task.status;
    task.status = status;
    if (typeof position === 'number') {
      task.position = position;
    }

    await task.save();

    if (previousStatus !== status) {
      await logActivity({
        project: project._id,
        task: task._id,
        actor: req.user._id,
        action: 'STATUS_CHANGED',
        details: `${req.user.name} moved "${task.title}" from ${previousStatus} to ${status}`,
      });

      if (isDoneTaskStatus(status)) {
        await logActivity({
          project: project._id,
          task: task._id,
          actor: req.user._id,
          action: 'TASK_COMPLETED',
          details: `${req.user.name} completed "${task.title}" in ${project.name}`,
        });
        const recipients = new Set([String(project.owner), String(task.createdBy)]);
        for (const recipientId of recipients) {
          await createNotification({
            recipient: recipientId,
            actor: req.user._id,
            project: project._id,
            task: task._id,
            type: 'TASK_COMPLETED',
            message: `${req.user.name} completed "${task.title}" in ${project.name}`,
          });
        }
      }
    }

    const populated = await Task.findById(task._id)
      .populate('assignee', 'name email role avatarColor')
      .populate('createdBy', 'name email role avatarColor')
      .populate('project', 'name status deadline');

    return res.json({ task: populated });
  } catch (err) {
    return next(err);
  }
};

// @desc    Delete a task
// @route   DELETE /api/tasks/:id
// @access  Private (Admin, Project Owner, or Task Creator)
const deleteTask = async (req, res, next) => {
  try {
    const task = await Task.findById(req.params.id);
    if (!task) {
      return res.status(404).json({ message: 'Task not found.' });
    }

    const project = await Project.findById(task.project);
    const isAdmin = req.user.role === 'admin';
    const isOwner = project && String(project.owner) === String(req.user._id);
    const isCreator = String(task.createdBy) === String(req.user._id);

    if (!isAdmin && !isOwner && !isCreator) {
      return res.status(403).json({
        message: 'Access refused: only an administrator, project owner, or task creator can delete this task.',
      });
    }

    const taskTitle = task.title;
    const projectId = task.project;
    await task.deleteOne();

    await logActivity({
      project: projectId,
      actor: req.user._id,
      action: 'TASK_DELETED',
      details: `${req.user.name} deleted task "${taskTitle}"`,
    });

    return res.json({ message: `Task "${taskTitle}" deleted.` });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  getTasks,
  createTask,
  updateTask,
  updateTaskStatus,
  deleteTask,
};
