const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

const TEST_JWT_SECRET = 'togglenest_api_test_secret_minimum_32_characters_long';
const TEST_ADMIN_KEY = 'togglenest_api_test_admin_bootstrap_key';
const BACKEND_ROOT = path.resolve(__dirname, '..');
const TEST_DB_NAME = 'togglenest_test';

let mongo;
let child;
let baseUrl;

const api = () => request(baseUrl);

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startApi() {
  const port = await findFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.js'], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      MONGO_URI: mongo.getUri(TEST_DB_NAME),
      JWT_SECRET: TEST_JWT_SECRET,
      JWT_EXPIRES_IN: '1h',
      ADMIN_BOOTSTRAP_KEY: TEST_ADMIN_KEY,
      CLIENT_URL: 'http://localhost:5173',
    },
    stdio: 'ignore',
  });

  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Backend child exited prematurely with code ${child.exitCode}`);
    }
    try {
      const health = await api().get('/api/health').timeout({ response: 1000, deadline: 1500 });
      if (health.body?.database?.connected) return;
    } catch {
      // Retry until server binds port and connects to MongoMemoryServer
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Backend failed to become ready against togglenest_test');
}

async function stopApi() {
  if (!child || child.exitCode !== null) return;
  const current = child;
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    const timer = setTimeout(() => {
      try { current.kill('SIGKILL'); } catch {}
      done();
    }, 3000);
    current.once('exit', () => {
      clearTimeout(timer);
      done();
    });
    current.kill('SIGTERM');
  });
}

describe('ToggleNest Backend API Automated Suite (togglenest_test)', () => {
  let adminData;
  let member1Data;
  let member2Data;
  let collegeProject;
  let designTask;
  let devTask;
  let dbTask;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create({
      binary: { downloadDir: path.join(BACKEND_ROOT, '.mongodb-binaries') },
    });
    await startApi();
  });

  afterAll(async () => {
    await stopApi();
    if (mongo) await mongo.stop();
  });

  test('[TC-001] Register a new administrator with bootstrap key and verify login', async () => {
    const unkeyed = await api().post('/api/auth/register').send({
      name: 'Unkeyed Admin',
      email: 'unkeyed@test.com',
      password: 'Test@12345',
      role: 'admin',
    });
    expect(unkeyed.status).toBe(403);

    const res = await api()
      .post('/api/auth/register')
      .set('x-admin-bootstrap-key', TEST_ADMIN_KEY)
      .send({
        name: 'Admin One',
        email: 'admin@test.com',
        password: 'Test@12345',
        role: 'admin',
      });
    expect(res.status).toBe(201);
    expect(res.body.user.email).toBe('admin@test.com');
    expect(res.body.user.role).toBe('admin');
    expect(res.body.user.password).toBeUndefined();
    expect(res.body.token).toBeTruthy();
    adminData = res.body;
  });

  test('[TC-002] Register new team members (member1@test.com and member2@test.com)', async () => {
    const res1 = await api().post('/api/auth/register').send({
      name: 'Member One',
      email: 'member1@test.com',
      password: 'Test@12345',
    });
    expect(res1.status).toBe(201);
    expect(res1.body.user.email).toBe('member1@test.com');
    expect(res1.body.user.role).toBe('member');
    expect(res1.body.user.password).toBeUndefined();
    member1Data = res1.body;

    const res2 = await api().post('/api/auth/register').send({
      name: 'Member Two',
      email: 'member2@test.com',
      password: 'Test@12345',
    });
    expect(res2.status).toBe(201);
    expect(res2.body.user.role).toBe('member');
    member2Data = res2.body;
  });

  test('[TC-003] Reject registration using an already registered email (admin@test.com)', async () => {
    const dup = await api().post('/api/auth/register').send({
      name: 'Admin Two',
      email: 'admin@test.com',
      password: 'Other@12345',
    });
    expect(dup.status).toBe(409);

    const me = await api().get('/api/auth/me').set('Authorization', `Bearer ${adminData.token}`);
    expect(me.status).toBe(200);
    expect(me.body.user.name).toBe('Admin One');
  });

  test('[TC-004] Log in with valid administrator credentials', async () => {
    const login = await api().post('/api/auth/login').send({
      email: 'admin@test.com',
      password: 'Test@12345',
    });
    expect(login.status).toBe(200);
    expect(login.body.token).toBeTruthy();
    expect(login.body.user.email).toBe('admin@test.com');
    expect(login.body.user.role).toBe('admin');
  });

  test('[TC-005] Reject login with an incorrect password', async () => {
    const res = await api().post('/api/auth/login').send({
      email: 'admin@test.com',
      password: 'Wrong@123',
    });
    expect(res.status).toBe(401);
    expect(res.body.token).toBeUndefined();
  });

  test('[TC-006] Reject login using an unregistered email', async () => {
    const res = await api().post('/api/auth/login').send({
      email: 'unknown@test.com',
      password: 'Test@12345',
    });
    expect(res.status).toBe(401);
    expect(res.body.token).toBeUndefined();
  });

  test('[TC-011][NTC-003] Reject unauthenticated, malformed, and expired JWT requests on protected endpoints', async () => {
    expect((await api().get('/api/projects')).status).toBe(401);
    expect((await api().get('/api/dashboard')).status).toBe(401);
    expect((await api().get('/api/projects').set('Authorization', 'Bearer malformed.jwt.token')).status).toBe(401);

    const expired = jwt.sign({ id: member1Data.user._id, role: 'member' }, TEST_JWT_SECRET, { expiresIn: -5 });
    expect((await api().get('/api/projects').set('Authorization', `Bearer ${expired}`)).status).toBe(401);
  });

  test('[TC-012][ATC-001] Create project College Management System with description and deadline', async () => {
    const res = await api()
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminData.token}`)
      .send({
        name: 'College Management System',
        description: 'Development of a college management application',
        deadline: '2026-12-30T00:00:00.000Z',
        memberIds: [member1Data.user._id, member2Data.user._id],
      });
    expect(res.status).toBe(201);
    expect(res.body.project.name).toBe('College Management System');
    expect(res.body.project.description).toBe('Development of a college management application');
    expect(res.body.project.deadline.startsWith('2026-12-30')).toBe(true);
    expect(res.body.project.owner._id).toBe(adminData.user._id);
    collegeProject = res.body.project;

    const list = await api().get('/api/projects').set('Authorization', `Bearer ${adminData.token}`);
    expect(list.status).toBe(200);
    expect(list.body.projects.some((p) => p._id === collegeProject._id)).toBe(true);
  });

  test('[TC-013] Create multiple projects and verify both appear separately', async () => {
    const second = await api()
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminData.token}`)
      .send({
        name: 'Library Management System',
        description: 'Library cataloging and borrowing portal',
        deadline: '2027-01-20T00:00:00.000Z',
      });
    expect(second.status).toBe(201);

    const list = await api().get('/api/projects').set('Authorization', `Bearer ${adminData.token}`);
    expect(list.status).toBe(200);
    const names = list.body.projects.map((p) => p.name);
    expect(names).toContain('College Management System');
    expect(names).toContain('Library Management System');
  });

  test('[TC-014][TC-015][TC-016] Verify project description, deadline, and workspace details persist on retrieval', async () => {
    const res = await api()
      .get(`/api/projects/${collegeProject._id}`)
      .set('Authorization', `Bearer ${member1Data.token}`);
    expect(res.status).toBe(200);
    expect(res.body.project.name).toBe('College Management System');
    expect(res.body.project.description).toBe('Development of a college management application');
    expect(res.body.project.deadline.startsWith('2026-12-30')).toBe(true);
    expect(res.body.project.members.map((m) => m._id)).toContain(member1Data.user._id);
  });

  test('[TC-008][TC-009][TC-010][ATC-006] Enforce admin RBAC and reject team member administrative calls', async () => {
    const tempProject = await api()
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminData.token}`)
      .send({
        name: 'Admin Protected Temp Project',
        description: 'Temp project for RBAC test',
        deadline: '2026-12-31T00:00:00.000Z',
      });
    expect(tempProject.status).toBe(201);
    const tempId = tempProject.body.project._id;

    // TC-009 / TC-010 / ATC-006: Team member rejected on admin routes
    const memberDelete = await api()
      .delete(`/api/projects/${tempId}`)
      .set('Authorization', `Bearer ${member1Data.token}`);
    expect(memberDelete.status).toBe(403);

    const memberAdminDir = await api()
      .get('/api/users/admin/all')
      .set('Authorization', `Bearer ${member1Data.token}`);
    expect(memberAdminDir.status).toBe(403);

    const memberPromote = await api()
      .patch(`/api/users/${member2Data.user._id}/role`)
      .set('Authorization', `Bearer ${member1Data.token}`)
      .send({ role: 'admin' });
    expect(memberPromote.status).toBe(403);

    // Verify project was NOT deleted by member
    expect((await api().get(`/api/projects/${tempId}`).set('Authorization', `Bearer ${adminData.token}`)).status).toBe(200);

    // TC-008: Admin succeeds on administrative actions
    const adminDir = await api()
      .get('/api/users/admin/all')
      .set('Authorization', `Bearer ${adminData.token}`);
    expect(adminDir.status).toBe(200);
    expect(adminDir.body.users.length).toBeGreaterThanOrEqual(3);

    const adminDelete = await api()
      .delete(`/api/projects/${tempId}`)
      .set('Authorization', `Bearer ${adminData.token}`);
    expect(adminDelete.status).toBe(200);
    expect((await api().get(`/api/projects/${tempId}`).set('Authorization', `Bearer ${adminData.token}`)).status).toBe(404);
  });

  test('[TC-018][TC-019][TC-020][TC-021] Create To-Do, In Progress, and Done tasks and verify status storage', async () => {
    const t1 = await api().post('/api/tasks').set('Authorization', `Bearer ${adminData.token}`).send({
      title: 'Design Login Page',
      projectId: collegeProject._id,
      status: 'To-Do',
      priority: 'Medium',
    });
    expect(t1.status).toBe(201);
    expect(t1.body.task.status).toBe('To-Do');
    designTask = t1.body.task;

    const t2 = await api().post('/api/tasks').set('Authorization', `Bearer ${adminData.token}`).send({
      title: 'Develop Login API',
      projectId: collegeProject._id,
      status: 'In Progress',
      priority: 'Medium',
    });
    expect(t2.status).toBe(201);
    expect(t2.body.task.status).toBe('In Progress');
    devTask = t2.body.task;

    const t3 = await api().post('/api/tasks').set('Authorization', `Bearer ${adminData.token}`).send({
      title: 'Database Design',
      projectId: collegeProject._id,
      status: 'Done',
      priority: 'High',
    });
    expect(t3.status).toBe(201);
    expect(t3.body.task.status).toBe('Done');
    dbTask = t3.body.task;

    const todoList = await api()
      .get(`/api/tasks?projectId=${collegeProject._id}&status=To-Do`)
      .set('Authorization', `Bearer ${adminData.token}`);
    expect(todoList.status).toBe(200);
    expect(todoList.body.tasks.map((t) => t.title)).toContain('Design Login Page');
  });

  test('[TC-022][TC-023][TC-024][TC-025][TC-026][ATC-003] Transition task statuses via PATCH and verify persistence without duplicates', async () => {
    // To-Do -> In Progress
    const move1 = await api()
      .patch(`/api/tasks/${designTask._id}/status`)
      .set('Authorization', `Bearer ${member1Data.token}`)
      .send({ status: 'In Progress' });
    expect(move1.status).toBe(200);
    expect(move1.body.task.status).toBe('In Progress');

    // In Progress -> Done
    const move2 = await api()
      .patch(`/api/tasks/${devTask._id}/status`)
      .set('Authorization', `Bearer ${member1Data.token}`)
      .send({ status: 'Done' });
    expect(move2.status).toBe(200);
    expect(move2.body.task.status).toBe('Done');

    // Done -> To-Do
    const move3 = await api()
      .patch(`/api/tasks/${dbTask._id}/status`)
      .set('Authorization', `Bearer ${member1Data.token}`)
      .send({ status: 'To-Do' });
    expect(move3.status).toBe(200);
    expect(move3.body.task.status).toBe('To-Do');

    // Verify persistence and zero duplicate task records
    const all = await api()
      .get(`/api/tasks?projectId=${collegeProject._id}`)
      .set('Authorization', `Bearer ${adminData.token}`);
    expect(all.status).toBe(200);
    const matchingDesign = all.body.tasks.filter((t) => t._id === designTask._id);
    expect(matchingDesign).toHaveLength(1);
    expect(matchingDesign[0].status).toBe('In Progress');
  });

  test('[TC-027][TC-028][TC-029][TC-030][ATC-004] Assign tasks to team members, persist, and reassign', async () => {
    // Assign Design Login Page to Member One
    const assign1 = await api()
      .put(`/api/tasks/${designTask._id}`)
      .set('Authorization', `Bearer ${adminData.token}`)
      .send({ assigneeId: member1Data.user._id });
    expect(assign1.status).toBe(200);
    expect(assign1.body.task.assignee.email).toBe('member1@test.com');

    // Assign Develop Login API to Member Two
    const assign2 = await api()
      .put(`/api/tasks/${devTask._id}`)
      .set('Authorization', `Bearer ${adminData.token}`)
      .send({ assigneeId: member2Data.user._id });
    expect(assign2.status).toBe(200);
    expect(assign2.body.task.assignee.email).toBe('member2@test.com');

    // Re-read to confirm persistence
    const readBack = await api()
      .get(`/api/tasks?projectId=${collegeProject._id}`)
      .set('Authorization', `Bearer ${adminData.token}`);
    const savedDesign = readBack.body.tasks.find((t) => t._id === designTask._id);
    expect(savedDesign.assignee.email).toBe('member1@test.com');

    // Change assignment from Member One to Member Two
    const reassign = await api()
      .put(`/api/tasks/${designTask._id}`)
      .set('Authorization', `Bearer ${adminData.token}`)
      .send({ assigneeId: member2Data.user._id });
    expect(reassign.status).toBe(200);
    expect(reassign.body.task.assignee.email).toBe('member2@test.com');
  });

  test('[TC-031][TC-032][TC-033][TC-034] Update task priority and due date and verify persistence', async () => {
    const updatePriority = await api()
      .put(`/api/tasks/${designTask._id}`)
      .set('Authorization', `Bearer ${adminData.token}`)
      .send({ priority: 'High' });
    expect(updatePriority.status).toBe(200);
    expect(updatePriority.body.task.priority).toBe('High');

    const updateBoth = await api()
      .put(`/api/tasks/${designTask._id}`)
      .set('Authorization', `Bearer ${adminData.token}`)
      .send({ priority: 'High', dueDate: '2026-12-25T00:00:00.000Z' });
    expect(updateBoth.status).toBe(200);
    expect(updateBoth.body.task.priority).toBe('High');
    expect(updateBoth.body.task.dueDate.startsWith('2026-12-25')).toBe(true);

    const readBack = await api()
      .get(`/api/tasks?projectId=${collegeProject._id}`)
      .set('Authorization', `Bearer ${adminData.token}`);
    const item = readBack.body.tasks.find((t) => t._id === designTask._id);
    expect(item.priority).toBe('High');
    expect(item.dueDate.startsWith('2026-12-25')).toBe(true);
  });

  test('[TC-035][TC-036][TC-037] Dashboard displays project health, 25% completion rate, and pending counts', async () => {
    // Create an isolated project with exactly 4 tasks: 2 To-Do, 1 In Progress, 1 Done
    const dashUser = (await api().post('/api/auth/register').send({
      name: 'Dashboard Tester',
      email: 'dashtester@test.com',
      password: 'Test@12345',
    })).body;

    const proj = (await api().post('/api/projects').set('Authorization', `Bearer ${dashUser.token}`).send({
      name: 'Dashboard Health Project',
      description: 'Health & completion test',
      deadline: '2027-12-30T00:00:00.000Z',
    })).body.project;

    const statuses = ['To-Do', 'To-Do', 'In Progress', 'Done'];
    for (let i = 0; i < statuses.length; i += 1) {
      const t = await api().post('/api/tasks').set('Authorization', `Bearer ${dashUser.token}`).send({
        title: `Dash Task ${i + 1}`,
        projectId: proj._id,
        status: statuses[i],
      });
      expect(t.status).toBe(201);
    }

    const dash = await api().get('/api/dashboard').set('Authorization', `Bearer ${dashUser.token}`);
    expect(dash.status).toBe(200);
    expect(dash.body.overview.totalTasks).toBe(4);
    expect(dash.body.overview.todoCount).toBe(2);
    expect(dash.body.overview.inProgressCount).toBe(1);
    expect(dash.body.overview.doneCount).toBe(1);
    expect(dash.body.overview.pendingCount).toBe(3);
    expect(dash.body.overview.completionRate).toBe(25);
    expect(dash.body.projectHealth).toHaveLength(1);
    expect(dash.body.projectHealth[0].health).toBe('On Track');
    expect(dash.body.projectHealth[0].completionRate).toBe(25);
  });

  test('[TC-038][TC-039][TC-040][ATC-005] Activity log records task creation, assignment, status change, and priority update', async () => {
    const logRes = await api()
      .get(`/api/activity?projectId=${collegeProject._id}`)
      .set('Authorization', `Bearer ${adminData.token}`);
    expect(logRes.status).toBe(200);
    const actions = logRes.body.logs.map((l) => l.action);
    expect(actions).toContain('TASK_CREATED');
    expect(actions).toContain('TASK_ASSIGNED');
    expect(actions).toContain('STATUS_CHANGED');
    expect(actions).toContain('TASK_UPDATED');

    const statusLog = logRes.body.logs.find(
      (l) => l.action === 'STATUS_CHANGED' && l.details.includes('Design Login Page')
    );
    expect(statusLog).toBeDefined();
    expect(statusLog.details).toContain('To-Do to In Progress');
  });

  test('[TC-041][TC-042] Notifications issued for task assignment and task completion by team member', async () => {
    // Member 2 was assigned Design Login Page by Admin One
    const m2Notifs = await api()
      .get('/api/notifications')
      .set('Authorization', `Bearer ${member2Data.token}`);
    expect(m2Notifs.status).toBe(200);
    expect(m2Notifs.body.notifications.some((n) => n.type === 'TASK_ASSIGNED')).toBe(true);

    // Admin One (project owner/creator) receives TASK_COMPLETED when Member 1 marks Develop Login API as Done
    const adminNotifs = await api()
      .get('/api/notifications')
      .set('Authorization', `Bearer ${adminData.token}`);
    expect(adminNotifs.status).toBe(200);
    expect(
      adminNotifs.body.notifications.some(
        (n) => n.type === 'TASK_COMPLETED' && n.message.includes('Develop Login API')
      )
    ).toBe(true);
  });

  test('[TC-027-TEAM] Workspace team users endpoint excludes passwords and exposes member list', async () => {
    const teamRes = await api().get('/api/users').set('Authorization', `Bearer ${member1Data.token}`);
    expect(teamRes.status).toBe(200);
    expect(teamRes.body.users.length).toBeGreaterThanOrEqual(3);
    for (const u of teamRes.body.users) {
      expect(u.password).toBeUndefined();
    }
  });

  test('[TC-CASCADE] Admin project deletion cascades to tasks, activity logs, and notifications', async () => {
    const cascadeProj = (await api()
      .post('/api/projects')
      .set('Authorization', `Bearer ${member1Data.token}`)
      .send({
        name: 'Cascade Delete Target',
        description: 'Cascade test',
        deadline: '2027-02-01T00:00:00.000Z',
        memberIds: [member2Data.user._id],
      })).body.project;

    const t = await api().post('/api/tasks').set('Authorization', `Bearer ${member1Data.token}`).send({
      title: 'Cascade Task',
      projectId: cascadeProj._id,
      assigneeId: member2Data.user._id,
    });
    expect(t.status).toBe(201);

    const del = await api()
      .delete(`/api/projects/${cascadeProj._id}`)
      .set('Authorization', `Bearer ${adminData.token}`);
    expect(del.status).toBe(200);

    const tasks = await api().get('/api/tasks').set('Authorization', `Bearer ${adminData.token}`);
    expect(tasks.body.tasks.some((item) => item.project?._id === cascadeProj._id)).toBe(false);

    const logs = await api().get('/api/activity').set('Authorization', `Bearer ${adminData.token}`);
    expect(logs.body.logs.some((item) => item.project?._id === cascadeProj._id)).toBe(false);
  });

  test('[NTC-001][NTC-002] API actions complete within latency budget under bulk task load', async () => {
    const startDash = Date.now();
    const dash = await api().get('/api/dashboard').set('Authorization', `Bearer ${adminData.token}`);
    expect(dash.status).toBe(200);
    expect(Date.now() - startDash).toBeLessThan(2000);

    const bulk = await Promise.all(
      Array.from({ length: 15 }, (_, idx) =>
        api().post('/api/tasks').set('Authorization', `Bearer ${adminData.token}`).send({
          title: `Bulk Task ${idx + 1}`,
          projectId: collegeProject._id,
          status: idx % 3 === 0 ? 'Done' : idx % 2 === 0 ? 'In Progress' : 'To-Do',
        })
      )
    );
    expect(bulk.every((r) => r.status === 201)).toBe(true);

    const startRead = Date.now();
    const list = await api()
      .get(`/api/tasks?projectId=${collegeProject._id}`)
      .set('Authorization', `Bearer ${adminData.token}`);
    expect(list.status).toBe(200);
    expect(list.body.tasks.length).toBeGreaterThanOrEqual(18);
    expect(Date.now() - startRead).toBeLessThan(2000);
  });

  test('[NTC-004] Source files and configuration examples contain no hardcoded secrets and .gitignore ignores .env', () => {
    const gitignore = fs.readFileSync(path.join(BACKEND_ROOT, '.gitignore'), 'utf8');
    expect(gitignore).toMatch(/^\.env$/m);

    const envExample = fs.readFileSync(path.join(BACKEND_ROOT, '.env.example'), 'utf8');
    expect(envExample).toContain('<app-user>:<password>');
    expect(envExample).toContain('replace_with_a_strong_random_secret');

    const sourceFiles = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', '.mongodb-binaries', 'tests'].includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(js|jsx|json|md)$/i.test(entry.name)) sourceFiles.push(full);
      }
    };
    walk(BACKEND_ROOT);

    const findings = [];
    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, 'utf8');
      if (/mongodb\+srv:\/\/(?!<)[^:\s]+:[^@\s]+@/i.test(content)) {
        findings.push(`Hardcoded MongoDB URI in ${path.relative(BACKEND_ROOT, file)}`);
      }
    }
    expect(findings).toEqual([]);
  });
});
