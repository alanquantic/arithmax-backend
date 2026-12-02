const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createHmac, randomUUID } = require('node:crypto');
const { readFile, readdir } = require('node:fs/promises');
const { join } = require('node:path');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');

const secret = 'test-only-store-secret';
const originalFetch = global.fetch;
const mail = [];
let pg, server, prisma, http, auth;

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
  process.env.STORE_WEBHOOK_SECRET = secret;
  process.env.MAIL_FROM = 'webhook@example.test';
  process.env.RESEND_API_KEY = 'test-key';
  process.env.STORE_OFFICE_RESET_URL =
    'https://example.test/webhooks/store/office/password';
  global.fetch = async (url, options) => {
    assert.equal(url, 'https://api.resend.com/emails');
    mail.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: 'test-mail' }), { status: 200 });
  };
  ({ prisma } = require('../dist/lib/prisma'));
  const { initializeRoutes } = require('../dist/routes/routes');
  const { AuthService } = require('../dist/services/authService');
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use(
    express.json({
      verify: (req, _res, raw) => {
        req.rawBody = raw;
      },
    })
  );
  initializeRoutes(app);
  http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  auth = new AuthService();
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

async function post(endpoint, body, sig, office = true) {
  const rawBody = Buffer.from(JSON.stringify(body));
  const prefix = office ? '/webhooks/store/office' : '/webhooks/store';
  const response = await originalFetch(
    `http://127.0.0.1:${http.address().port}${prefix}/${endpoint}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature':
          sig ?? createHmac('sha256', secret).update(rawBody).digest('hex'),
      },
      body: rawBody,
    }
  );
  const contentType = response.headers.get('content-type');
  return {
    status: response.status,
    body: contentType?.includes('application/json')
      ? await response.json()
      : await response.text(),
  };
}

function purchase(email) {
  const item = {
    id: randomUUID(),
    slug: 'licencia-software-arithmax-1-ano',
    access: {
      planCode: 'arithmax-1-ano',
      duration: { value: 1, unit: 'year' },
    },
  };
  return {
    event: 'purchase.completed',
    kind: 'license',
    deliveryId: randomUUID(),
    triggeredBy: [item],
    customer: { email, firstName: 'Ana', lastName: 'López' },
    order: {
      id: randomUUID(),
      status: 'paid',
      origin: 'office',
      createdBy: { id: '1', email: 'admin@example.test', name: 'Admin' },
    },
  };
}

function request(event, email) {
  return {
    event,
    email,
    kind: 'license',
    requestId: randomUUID(),
    sentAt: new Date().toISOString(),
    requestedBy: { id: '1', email: 'admin@example.test', name: 'Admin' },
  };
}

const accessMails = email =>
  mail.filter(
    entry =>
      entry.to.includes(email) &&
      entry.html.includes('/webhooks/store/office/password?token=')
  );
const token = email =>
  accessMails(email)
    .at(-1)
    .html.match(/[?&]token=([a-f0-9]{64})/)[1];

test('la compra en línea conserva su URL y su respuesta original', async () => {
  const input = purchase('online@example.test');
  input.order.origin = 'online';
  input.triggeredBy[0].access.durationMonths = 12;
  const response = await post('purchase', input, undefined, false);
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'processed');
  assert.equal(response.body.action, 'user_created');
  assert.equal(response.body.results, undefined);
  assert.equal(
    (await post('purchase/resend-access', {}, undefined, false)).status,
    404
  );
  assert.equal(
    (await post('purchase/account-lookup', {}, undefined, false)).status,
    404
  );
});

test('firma inválida en las tres rutas', async () => {
  for (const endpoint of ['purchase', 'resend-access', 'account-lookup']) {
    const response = await post(endpoint, {}, '0'.repeat(64));
    assert.equal(response.status, 401);
    assert.equal(response.body.error, 'invalid_signature');
  }
});

test('compra crea, extiende desde el vencimiento e impide compras y correos duplicados', async () => {
  const email = 'compra@example.test';
  const input = purchase(email);
  const first = await post('purchase', input);
  assert.equal(first.status, 200);
  const [created] = first.body.results;
  assert.equal(created.action, 'created');
  assert.equal(created.itemId, input.triggeredBy[0].id);
  assert.equal(created.accessEmailSent, true);
  const row = await prisma.storeOfficePasswordLink.findUniqueOrThrow({
    where: { userId: Number(created.accountId) },
  });
  assert.ok(row.expiresAt.getTime() >= Date.now() + 71.9 * 3600000);
  assert.notEqual(row.tokenHash, token(email));
  assert.equal(
    await prisma.passwordResetToken.count({
      where: { userId: Number(created.accountId) },
    }),
    0
  );
  assert.equal(
    await prisma.purchaseEvent.count({
      where: { userId: Number(created.accountId) },
    }),
    0
  );
  assert.equal(accessMails(email).length, 1);

  assert.deepEqual(await post('purchase', input), first);
  const duplicate = { ...input, deliveryId: randomUUID() };
  assert.deepEqual((await post('purchase', duplicate)).body.results, [
    { ...created, action: 'already_applied' },
  ]);
  assert.equal(accessMails(email).length, 1);

  const stored = await prisma.user.findUniqueOrThrow({ where: { email } });
  const [renewed] = (await post('purchase', purchase(email))).body.results;
  assert.equal(renewed.action, 'renewed');
  const expiry = new Date(created.expiresAt);
  expiry.setFullYear(expiry.getFullYear() + 1);
  assert.equal(renewed.expiresAt, expiry.toISOString());
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { email } })).passwordHash,
    stored.passwordHash
  );
});

test('consulta, reenvío, idempotencia, cuenta inexistente y rate limit', async () => {
  const email = 'resend@example.test';
  const lookup = () => post('account-lookup', request('access.lookup', email));
  assert.deepEqual((await lookup()).body, { ok: true, exists: false });
  assert.equal(
    (await post('resend-access', request('access.resend', email))).status,
    404
  );
  const [created] = (await post('purchase', purchase(email))).body.results;
  const welcome = token(email);
  const stored = await prisma.user.findUniqueOrThrow({ where: { email } });
  assert.deepEqual((await lookup()).body, {
    ok: true,
    exists: true,
    accountId: created.accountId,
    email,
    name: 'Ana López',
    planCode: 'arithmax-1-ano',
    expiresAt: created.expiresAt,
    status: 'active',
  });

  const resend = request('access.resend', email.toUpperCase());
  const sent = await post('resend-access', resend);
  assert.equal(sent.status, 200);
  assert.deepEqual(await post('resend-access', resend), sent);
  assert.equal(
    (await prisma.user.findUniqueOrThrow({ where: { email } })).passwordHash,
    stored.passwordHash
  );
  const fresh = token(email);
  const passwordPath = `http://127.0.0.1:${http.address().port}/webhooks/store/office/password`;
  const page = await originalFetch(`${passwordPath}?token=${fresh}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Guardar contraseña/);
  const reset = async token =>
    (
      await originalFetch(passwordPath, {
        method: 'POST',
        body: new URLSearchParams({ token, password: 'contrasena-nueva' }),
      })
    ).status;
  assert.equal(await reset(welcome), 400);
  await assert.rejects(
    auth.resetPassword(fresh, 'contrasena-nueva'),
    /Token invalido o expirado/
  );
  assert.equal(await reset(fresh), 200);
  assert.equal(await reset(fresh), 400);
  assert.notEqual(
    (await prisma.user.findUniqueOrThrow({ where: { email } })).passwordHash,
    stored.passwordHash
  );

  for (let n = 0; n < 4; n++) {
    assert.equal(
      (await post('resend-access', request('access.resend', email))).status,
      200
    );
  }
  assert.equal(
    (await post('resend-access', request('access.resend', email))).status,
    429
  );
  assert.equal(accessMails(email).length, 6);
});
