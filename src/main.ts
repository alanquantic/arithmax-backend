/* eslint-disable no-console */
import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import { STORE_OFFICE_WEBHOOK_PATH } from './controllers/storeOfficeWebhookController';
import { prisma } from './lib/prisma';
import { initializeRoutes } from './routes/routes';

dotenv.config();

const app = express();

// Railway/proxies: necesario para que rate-limit vea la IP real del cliente
app.set('trust proxy', 1);

const port = process.env.PORT ?? 3000;

app.use(express.urlencoded({ extended: true }));
app.use(
  express.json({
    // El body crudo se necesita para validar la firma HMAC de los webhooks
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
    },
  })
);
const storePaths = ['purchase', 'resend-access', 'account-lookup'].map(
  (endpoint) => `${STORE_OFFICE_WEBHOOK_PATH}/${endpoint}`
);
const handleStoreParserError: express.ErrorRequestHandler = (error, req, res, next) => {
  const endpoint = req.path.replace(/\/$/, '');
  if (!storePaths.includes(endpoint) || ![400, 413].includes(error.status)) {
    next(error);
    return;
  }
  const result = error.status === 400
    ? { ok: false, error: 'invalid_payload', message: 'JSON inválido.' }
    : { ok: false, error: 'payload_too_large', message: 'El cuerpo supera el límite.' };
  console.info('[store-webhook]', { endpoint, kind: req.headers['x-nume-kind'], status: error.status, result });
  res.status(error.status).json(result);
};
app.use(handleStoreParserError);

app.use(cors());

app.get('/', (req, res) =>
  res.status(200).json({
    message: 'API running',
  })
);

initializeRoutes(app);

async function start() {
  try {
    await prisma.$connect();
    console.log('Conexión a la base de datos establecida');

    app.listen(port, () => {
      console.log(`Servidor escuchando en http://localhost:${port}`);
    });
  } catch (error) {
    console.error('Error al iniciar la aplicación:', error);
    process.exit(1);
  }
}

start();
