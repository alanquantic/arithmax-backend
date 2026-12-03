const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFile, readdir } = require('node:fs/promises');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');

const originalFetch = global.fetch;
const mail = [];
let pg, server, prisma, http, hashPassword;

before(async () => {
  pg = await PGlite.create();
  const migrations = join(__dirname, '../prisma/migrations');
  for (const entry of (await readdir(migrations, { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name))) {
    await pg.exec(
      await readFile(join(migrations, entry.name, 'migration.sql'), 'utf8')
    );
  }
  server = new PGLiteSocketServer({ db: pg, host: '127.0.0.1', port: 0 });
  await server.start();
  process.env.DATABASE_URL = `postgresql://postgres:postgres@${server.getServerConn()}/postgres?sslmode=disable&connection_limit=1`;
  process.env.AUTH_PROVIDER = 'local';
  process.env.JWT_SECRET = 'test-only-jwt-secret';
  process.env.MAIL_FROM = 'auth@example.test';
  process.env.RESEND_API_KEY = 'test-key';
  process.env.RESET_PASSWORD_URL = 'https://example.test/reset-password';
  global.fetch = async (_url, options) => {
    mail.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: 'test-mail' }), { status: 200 });
  };
  ({ prisma } = require('../dist/lib/prisma'));
  ({ hashPassword } = require('../dist/utils/passwords'));
  const { initializeRoutes } = require('../dist/routes/routes');
  const app = express();
  app.use(express.json());
  initializeRoutes(app);
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
});

after(async () => {
  global.fetch = originalFetch;
  if (http?.listening)
    await new Promise((resolve, reject) =>
      http.close(error => (error ? reject(error) : resolve()))
    );
  await prisma?.$disconnect();
  if (server) await server.stop().catch(() => {});
  await pg?.close();
});

async function call(method, path, body, token) {
  const response = await originalFetch(
    `http://127.0.0.1:${http.address().port}${path}`,
    {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }
  );
  return { status: response.status, body: await response.json() };
}

async function createUser(email, password) {
  await prisma.user.create({
    data: { email, passwordHash: await hashPassword(password) },
  });
}

async function login(email, password) {
  const result = await call('POST', '/auth/login', {
    username: email,
    password,
  });
  assert.equal(result.status, 200);
  return result.body.token;
}

// El `iat` del JWT va en segundos: hay que cruzar un segundo para que un token
// previo quede estrictamente antes del cambio de contraseña
const nextSecond = () => sleep(1100);

test('change-password sin contraseña actual cierra las otras sesiones', async () => {
  const email = 'change@example.test';
  await createUser(email, 'Original123');
  const current = await login(email, 'Original123');
  const other = await login(email, 'Original123');
  await nextSecond();

  const changed = await call(
    'PUT',
    '/auth/change-password',
    { newPassword: 'NuevaClave123' },
    current
  );
  assert.equal(changed.status, 200);
  assert.equal(typeof changed.body.token, 'string');

  assert.equal((await call('GET', '/auth/me', null, current)).status, 401);
  assert.equal((await call('GET', '/auth/me', null, other)).status, 401);
  assert.equal(
    (await call('GET', '/auth/me', null, changed.body.token)).status,
    200
  );

  const oldLogin = await call('POST', '/auth/login', {
    username: email,
    password: 'Original123',
  });
  assert.equal(oldLogin.status, 401);
  await login(email, 'NuevaClave123');
});

test('change-password valida la contraseña actual solo si se envia', async () => {
  const email = 'optional@example.test';
  await createUser(email, 'Original123');
  const token = await login(email, 'Original123');

  const wrong = await call(
    'PUT',
    '/auth/change-password',
    { currentPassword: 'incorrecta', newPassword: 'NuevaClave123' },
    token
  );
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error.message, 'La contraseña actual es incorrecta');

  const short = await call(
    'PUT',
    '/auth/change-password',
    { newPassword: 'corta' },
    token
  );
  assert.equal(short.status, 400);

  const anonymous = await call('PUT', '/auth/change-password', {
    newPassword: 'NuevaClave123',
  });
  assert.equal(anonymous.status, 401);

  const right = await call(
    'PUT',
    '/auth/change-password',
    { currentPassword: 'Original123', newPassword: 'NuevaClave123' },
    token
  );
  assert.equal(right.status, 200);
});

test('reset-password cierra sesiones y anula los demas enlaces', async () => {
  const email = 'reset@example.test';
  await createUser(email, 'Original123');
  const session = await login(email, 'Original123');

  mail.length = 0;
  await call('POST', '/auth/forgot-password', { email });
  await call('POST', '/auth/forgot-password', { email });
  const tokens = mail.map(
    message => /reset-password\?token=([a-f0-9]{64})/.exec(message.html)[1]
  );
  assert.equal(tokens.length, 2);
  await nextSecond();

  const reset = await call('POST', '/auth/reset-password', {
    token: tokens[0],
    password: 'NuevaClave123',
  });
  assert.equal(reset.status, 200);

  assert.equal((await call('GET', '/auth/me', null, session)).status, 401);
  for (const token of tokens) {
    const reused = await call('POST', '/auth/reset-password', {
      token,
      password: 'OtraClave1234',
    });
    assert.equal(reused.status, 401);
  }
  await login(email, 'NuevaClave123');
});
