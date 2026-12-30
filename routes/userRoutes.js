const express = require('express');
const {
  getWorkspaceUsers,
  getAdminUsersDirectory,
  updateUserRole,
  createTeamMember,
} = require('../controllers/userController');
const { protect, authorizeRoles } = require('../middleware/authMiddleware');

const router = express.Router();

router.use(protect);

router.get('/', getWorkspaceUsers);
router.post('/', authorizeRoles('admin'), createTeamMember);
router.get('/admin/all', authorizeRoles('admin'), getAdminUsersDirectory);
router.patch('/:id/role', authorizeRoles('admin'), updateUserRole);

module.exports = router;
