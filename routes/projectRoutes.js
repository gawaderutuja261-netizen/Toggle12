const express = require('express');
const {
  getProjects,
  createProject,
  getProjectById,
  updateProject,
  deleteProject,
} = require('../controllers/projectController');
const { protect, authorizeRoles } = require('../middleware/authMiddleware');

const router = express.Router();

router.use(protect);

router.route('/').get(getProjects).post(createProject);
router
  .route('/:id')
  .get(getProjectById)
  .put(updateProject)
  .delete(authorizeRoles('admin'), deleteProject);

module.exports = router;
