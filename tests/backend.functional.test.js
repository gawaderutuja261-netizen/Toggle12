const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

const TEST_JWT_SECRET = 'togglenest_isolated_test_secret_32_chars_minimum';
const TEST_ADMIN_KEY = 'togglenest_isolated_admin_bootstrap_key';
const BACKEND_ROOT = path.resolve(__dirname, '..');
let mongo;
let child;
let baseUrl;
let sequence = 0;

const email = (prefix) => `${prefix}-${Date.now()}-${sequence++}@example.test`;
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
      MONGO_URI: mongo.getUri('togglenest_functional_test'),
      JWT_SECRET: TEST_JWT_SECRET,
      JWT_EXPIRES_IN: '1h',
      ADMIN_BOOTSTRAP_KEY: TEST_ADMIN_KEY,
      CLIENT_URL: 'http://localhost:5173',
    },
    stdio: 'ignore',
  });

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Backend child exited during startup (${child.exitCode}).`);
    try {
      const health = await api().get('/api/health').timeout({ response: 1000, deadline: 1500 });
      if (health.body.database?.connected) return;
    } catch {
      // The child may not have bound the port yet; retry until the startup deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Backend did not become database-ready against the isolated MongoDB instance.');
}

async function stopApi() {
  if (!child || child.exitCode !== null) return { code: child?.exitCode ?? null, signal: null };
  const current = child;
  const exited = new Promise((resolve) => current.once('exit', (code, signal) => resolve({ code, signal })));
  current.kill('SIGTERM');
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve({ code: null, signal: 'timeout' }), 5000);
    exited.then((result) => {
      clearTimeout(timeout);
      resolve(result);
    });
  });
}

async function register({ name = 'Test User', role, key } = {}) {
  let call = api().post('/api/auth/register').send({
    name,
    email: email(name.toLowerCase().replace(/\W/g, '')),
    password: 'correct-horse-battery-staple',
    ...(role ? { role } : {}),
  });
  if (key) call = call.set('x-admin-bootstrap-key', key);
  return call;
}

async function createProject(token, options = {}) {
  return api().post('/api/projects').set('Authorization', `Bearer ${token}`).send({
    name: options.name || `Project ${sequence}`,
    description: 'Isolated functional test project',
    deadline: '2030-01-15T00:00:00.000Z',
    memberIds: options.memberIds || [],
  });
}

async function createTask(token, projectId, options = {}) {
  return api().post('/api/tasks').set('Authorization', `Bearer ${token}`).send({
    title: options.title || `Task ${sequence}`,
    description: 'Isolated functional test task',
    projectId,
    status: options.status || 'To-Do',
    priority: options.priority || 'Medium',
    dueDate: options.dueDate || '2030-01-10T00:00:00.000Z',
    ...(options.assigneeId ? { assigneeId: options.assigneeId } : {}),
  });
}

describe('ToggleNest backend functional contract (isolated MongoDB)', () => {
  let member;
  let otherMember;
  let admin;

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

  test('public root and health expose API and connected database state', async () => {
    const root = await api().get('/');
    expect(root.status).toBe(200);
    expect(root.body.health).toBe('/api/health');

    const health = await api().get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body.database).toMatchObject({ connected: true, readyState: 1, name: 'togglenest_functional_test' });
  });

  test('registers a member, hashes credentials, rejects duplicate email, and logs in', async () => {
    const registration = await register({ name: 'Audit Member' });
    expect(registration.status).toBe(201);
    expect(registration.body.user.role).toBe('member');
    expect(registration.body.user.password).toBeUndefined();
    member = registration.body;

    const login = await api().post('/api/auth/login').send({
      email: registration.body.user.email,
      password: 'correct-horse-battery-staple',
    });
    expect(login.status).toBe(200);
    expect(login.body.token).toBeTruthy();
    member = login.body;
  });

  test('rejects invalid and duplicate account inputs without a 500', async () => {
    expect((await api().post('/api/auth/register').send({ name: 'x', email: 'bad', password: '123' })).status).toBe(400);
    expect((await api().post('/api/auth/login').send({ email: { $ne: null }, password: 'x' })).status).toBe(400);
    const duplicate = await api().post('/api/auth/register').send({
      name: 'Duplicate', email: member.user.email, password: 'correct-horse-battery-staple',
    });
    expect(duplicate.status).toBe(409);
  });

  test('limits repeated failed login attempts', async () => {
    const attempts = await Promise.all(Array.from({ length: 8 }, () => api().post('/api/auth/login').send({ email: 'unknown@example.test', password: 'wrong-password' })));
    expect(attempts.some((response) => response.status === 429)).toBe(true);
  });

  test('requires authentication and rejects malformed or expired JWTs', async () => {
    expect((await api().get('/api/projects')).status).toBe(401);
    expect((await api().get('/api/projects').set('Authorization', 'Bearer broken')).status).toBe(401);
    const expired = jwt.sign({ id: member.user._id, role: 'member' }, TEST_JWT_SECRET, { expiresIn: -1 });
    expect((await api().get('/api/projects').set('Authorization', `Bearer ${expired}`)).status).toBe(401);
    const me = await api().get('/api/auth/me').set('Authorization', `Bearer ${member.token}`);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(member.user.email);
  });

  test('bootstrap key gates admin registration and role routes are admin-only', async () => {
    expect((await register({ name: 'Unkeyed Admin', role: 'admin' })).status).toBe(403);
    const result = await register({ name: 'Audit Admin', role: 'admin', key: TEST_ADMIN_KEY });
    expect(result.status).toBe(201);
    admin = result.body;
    otherMember = (await register({ name: 'Other Member' })).body;

    expect((await api().get('/api/users/admin/all').set('Authorization', `Bearer ${member.token}`)).status).toBe(403);
    expect((await api().get('/api/users/admin/all').set('Authorization', `Bearer ${admin.token}`)).status).toBe(200);
    expect((await api().patch(`/api/users/${otherMember.user._id}/role`).set('Authorization', `Bearer ${member.token}`).send({ role: 'admin' })).status).toBe(403);
    const promotionTarget = (await register({ name: 'Promotion Target' })).body;
    const promoted = await api().patch(`/api/users/${promotionTarget.user._id}/role`).set('Authorization', `Bearer ${admin.token}`).send({ role: 'admin' });
    expect(promoted.status).toBe(200);
    expect(promoted.body.user.role).toBe('admin');
  });

  test('completes project create/read/update, member add/remove, and validation', async () => {
    const created = await createProject(member.token, { memberIds: [otherMember.user._id] });
    expect(created.status).toBe(201);
    const projectId = created.body.project._id;
    expect(created.body.project.members.map((u) => u._id)).toContain(otherMember.user._id);

    const listed = await api().get('/api/projects').set('Authorization', `Bearer ${member.token}`);
    expect(listed.status).toBe(200);
    expect(listed.body.projects.map((p) => p._id)).toContain(projectId);

    const read = await api().get(`/api/projects/${projectId}`).set('Authorization', `Bearer ${member.token}`);
    expect(read.status).toBe(200);
    const updated = await api().put(`/api/projects/${projectId}`).set('Authorization', `Bearer ${member.token}`).send({ name: 'Renamed Project', memberIds: [] });
    expect(updated.status).toBe(200);
    expect(updated.body.project.name).toBe('Renamed Project');
    expect(updated.body.project.members.map((u) => u._id)).not.toContain(otherMember.user._id);

    expect((await api().post('/api/projects').set('Authorization', `Bearer ${member.token}`).send({ name: 'Bad date', deadline: 'not-a-date' })).status).toBe(400);
    expect((await api().get('/api/projects/not-an-object-id').set('Authorization', `Bearer ${member.token}`)).status).toBe(400);
    expect((await api().get('/api/projects/65a000000000000000000000').set('Authorization', `Bearer ${member.token}`)).status).toBe(404);
  });

  test('prevents cross-project reads and writes by nonmembers', async () => {
    const project = await createProject(member.token);
    const task = await createTask(member.token, project.body.project._id);
    expect(task.status).toBe(201);
    expect((await api().get(`/api/projects/${project.body.project._id}`).set('Authorization', `Bearer ${otherMember.token}`)).status).toBe(403);
    expect((await api().put(`/api/tasks/${task.body.task._id}`).set('Authorization', `Bearer ${otherMember.token}`).send({ title: 'Unauthorized' })).status).toBe(403);
    expect((await api().patch(`/api/tasks/${task.body.task._id}/status`).set('Authorization', `Bearer ${otherMember.token}`).send({ status: 'Done' })).status).toBe(403);
  });

  test('does not leave a task assigned to a removed project member', async () => {
    const project = await createProject(member.token, { memberIds: [otherMember.user._id] });
    const task = await createTask(member.token, project.body.project._id, { assigneeId: otherMember.user._id });
    expect(task.status).toBe(201);
    const update = await api().put(`/api/projects/${project.body.project._id}`).set('Authorization', `Bearer ${member.token}`).send({ memberIds: [] });
    expect(update.status).toBe(200);
    const current = await api().get(`/api/tasks?projectId=${project.body.project._id}`).set('Authorization', `Bearer ${member.token}`);
    expect(current.status).toBe(200);
    const unchanged = current.body.tasks.find((item) => item._id === task.body.task._id);
    expect(unchanged).toBeDefined();
    expect(unchanged.assignee).toBeNull();
  });

  test('completes task create/read/update/status/delete and validates assignments', async () => {
    const project = await createProject(member.token, { memberIds: [otherMember.user._id] });
    const projectId = project.body.project._id;
    const invalidAssignment = await createTask(member.token, projectId, { assigneeId: admin.user._id });
    expect(invalidAssignment.status).toBe(400);

    const created = await createTask(member.token, projectId, { assigneeId: otherMember.user._id });
    expect(created.status).toBe(201);
    const id = created.body.task._id;
    expect(created.body.task.assignee._id).toBe(otherMember.user._id);
    expect((await api().get('/api/tasks').set('Authorization', `Bearer ${member.token}`)).body.tasks.map((t) => t._id)).toContain(id);

    const updated = await api().put(`/api/tasks/${id}`).set('Authorization', `Bearer ${member.token}`).send({ title: 'Updated title', priority: 'Urgent' });
    expect(updated.status).toBe(200);
    expect(updated.body.task.title).toBe('Updated title');
    expect(updated.body.task.priority).toBe('Urgent');

    const moved = await api().patch(`/api/tasks/${id}/status`).set('Authorization', `Bearer ${otherMember.token}`).send({ status: 'In Progress', position: 2 });
    expect(moved.status).toBe(200);
    expect(moved.body.task.status).toBe('In Progress');
    expect((await api().patch(`/api/tasks/${id}/status`).set('Authorization', `Bearer ${member.token}`).send({ status: 'invalid' })).status).toBe(400);

    expect((await api().delete(`/api/tasks/${id}`).set('Authorization', `Bearer ${member.token}`)).status).toBe(200);
    expect((await api().delete(`/api/tasks/${id}`).set('Authorization', `Bearer ${member.token}`)).status).toBe(404);
  });

  test('detects stale assignees when a task is moved to a project without that member', async () => {
    const source = await createProject(member.token, { memberIds: [otherMember.user._id] });
    const destination = await createProject(member.token);
    const task = await createTask(member.token, source.body.project._id, { assigneeId: otherMember.user._id });
    const moved = await api().put(`/api/tasks/${task.body.task._id}`).set('Authorization', `Bearer ${member.token}`).send({ projectId: destination.body.project._id });
    expect(moved.status).toBe(400);
  });

  test('creates activity and notifications; supports notification read operations and dashboard', async () => {
    const project = await createProject(member.token, { memberIds: [otherMember.user._id] });
    const task = await createTask(member.token, project.body.project._id, { assigneeId: otherMember.user._id });
    const notifications = await api().get('/api/notifications').set('Authorization', `Bearer ${otherMember.token}`);
    expect(notifications.status).toBe(200);
    expect(notifications.body.notifications.length).toBeGreaterThan(0);
    const notificationId = notifications.body.notifications[0]._id;
    expect((await api().patch(`/api/notifications/${notificationId}/read`).set('Authorization', `Bearer ${otherMember.token}`)).status).toBe(200);
    expect((await api().patch('/api/notifications/read-all').set('Authorization', `Bearer ${otherMember.token}`)).status).toBe(200);
    expect((await api().get('/api/activity').set('Authorization', `Bearer ${member.token}`)).body.logs.length).toBeGreaterThan(0);
    expect((await api().get('/api/dashboard').set('Authorization', `Bearer ${member.token}`)).status).toBe(200);
    expect(task.status).toBe(201);
  });

  test('project deletion is admin-only and removes dependent tasks, activity, and notifications', async () => {
    const project = await createProject(member.token, { memberIds: [otherMember.user._id] });
    await createTask(member.token, project.body.project._id, { assigneeId: otherMember.user._id });
    expect((await api().delete(`/api/projects/${project.body.project._id}`).set('Authorization', `Bearer ${member.token}`)).status).toBe(403);
    expect((await api().delete(`/api/projects/${project.body.project._id}`).set('Authorization', `Bearer ${admin.token}`)).status).toBe(200);
    expect((await api().get('/api/tasks').set('Authorization', `Bearer ${admin.token}`)).body.tasks.some((t) => t.project?._id === project.body.project._id)).toBe(false);
    expect((await api().get('/api/notifications').set('Authorization', `Bearer ${otherMember.token}`)).body.notifications.some((n) => n.project?._id === project.body.project._id)).toBe(false);
  });

  test('handles unknown routes and malformed JSON with client errors', async () => {
    expect((await api().get('/api/not-a-route')).status).toBe(404);
    const malformed = await api().post('/api/auth/login').set('Content-Type', 'application/json').send('{"email":');
    expect(malformed.status).toBe(400);
  });

  test('serves simultaneous independent project creates without request failures', async () => {
    const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => createProject(member.token, { name: `Concurrent ${Date.now()} ${i}` })));
    expect(responses.map((r) => r.status)).toEqual(Array(8).fill(201));
    expect(new Set(responses.map((r) => r.body.project._id)).size).toBe(8);
  });

  test('reports graceful SIGTERM shutdown and retains data after restart', async () => {
    const project = await createProject(member.token, { name: 'Restart persistence record' });
    const shutdown = await stopApi();
    const graceful = shutdown.code === 0 && shutdown.signal === null;
    await startApi();
    const persisted = await api().get(`/api/projects/${project.body.project._id}`).set('Authorization', `Bearer ${member.token}`);
    expect(persisted.status).toBe(200);
    expect(persisted.body.project.name).toBe('Restart persistence record');
    expect(graceful).toBe(true);
  });

  test('reports database readiness accurately and returns 503 on a temporary DB outage', async () => {
    await mongo.stop();
    let health;
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      health = (await api().get('/api/health')).body;
      if (!health.database.connected) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const disconnected = health.database.connected === false;
    const reportsReady = health.ok;
    const routeStatus = (await api().get('/api/projects').set('Authorization', `Bearer ${member.token}`)).status;

    await mongo.start();
    let recovered = false;
    const recoveryDeadline = Date.now() + 20000;
    while (Date.now() < recoveryDeadline) {
      const current = (await api().get('/api/health')).body;
      if (current.database.connected) {
        recovered = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    expect(disconnected).toBe(true);
    expect(reportsReady).toBe(false);
    expect(routeStatus).toBe(503);
    expect(recovered).toBe(true);
  });
});
