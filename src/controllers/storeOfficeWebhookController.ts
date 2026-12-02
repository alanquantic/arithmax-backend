import express from 'express';
import { Controller } from './controller';
import {
  StoreOfficePurchaseService,
  StoreWebhookPayload,
  StoreWebhookError,
  normalizeEmail,
} from '../services/storeOfficePurchaseService';

import {
  consumeOfficePasswordLink,
  isOfficePasswordToken,
} from '../services/passwordResetLinks';
import { hasValidStoreSignature } from '../utils/storeWebhookSignature';

type RequestWithRawBody = express.Request & { rawBody?: Buffer };

const headerValue = (
  req: express.Request,
  name: string
): string | undefined => {
  const value = req.headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  const trimmed = first?.trim();
  return trimmed || undefined;
};

export const STORE_OFFICE_WEBHOOK_PATH = '/webhooks/store/office';

export class StoreOfficeWebhookController extends Controller {
  protected readonly path = STORE_OFFICE_WEBHOOK_PATH;
  private readonly purchaseWebhookService = new StoreOfficePurchaseService();

  protected doInitialize(): void {
    this.get('/password', (req, res) => this.password(req, res));
    this.post('/password', (req, res) => this.password(req, res));
    this.post('/purchase', (req, res) => this.handle(req, res, 'purchase'));
    this.post('/resend-access', (req, res) =>
      this.handle(req, res, 'resend-access')
    );
    this.post('/account-lookup', (req, res) =>
      this.handle(req, res, 'account-lookup')
    );
  }

  private async password(req: express.Request, res: express.Response) {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    const token = req.method === 'GET' ? req.query.token : req.body?.token;
    if (!isOfficePasswordToken(token))
      return res
        .status(400)
        .send(passwordPage(null, 'El enlace no es válido.'));
    if (req.method === 'GET') return res.send(passwordPage(token));
    const password = req.body?.password;
    if (
      typeof password !== 'string' ||
      password.length < 8 ||
      Buffer.byteLength(password, 'utf8') > 72
    ) {
      return res
        .status(400)
        .send(
          passwordPage(token, 'Usa al menos 8 caracteres y hasta 72 bytes.')
        );
    }
    try {
      if (!(await consumeOfficePasswordLink(token, password))) {
        return res
          .status(400)
          .send(
            passwordPage(
              null,
              'El enlace venció o ya se usó. Solicita un enlace nuevo.'
            )
          );
      }
      return res.send(passwordPage(null, 'Tu contraseña está lista.'));
    } catch (error) {
      console.error(
        'No se pudo guardar la contraseña de oficina',
        error instanceof Error ? error.name : undefined
      );
      return res
        .status(500)
        .send(
          passwordPage(
            token,
            'No se pudo guardar la contraseña. Inténtalo de nuevo.'
          )
        );
    }
  }

  private async handle(
    req: RequestWithRawBody,
    res: express.Response,
    endpoint: string
  ) {
    let status = 200;
    let result: object;
    let body:
      | (StoreWebhookPayload & {
          email?: string;
          requestId?: string;
          requestedBy?: Record<string, unknown>;
        })
      | undefined;
    try {
      if (!hasValidStoreSignature(req.rawBody, req.headers['x-signature']))
        throw new StoreWebhookError(
          401,
          'invalid_signature',
          'Firma inválida.'
        );
      body = req.body ?? {};
      const input = body ?? {};
      if (endpoint === 'purchase') {
        result = await this.purchaseWebhookService.process({
          ...input,
          event: input.event ?? headerValue(req, 'x-nume-event'),
          kind: input.kind ?? headerValue(req, 'x-nume-kind'),
          deliveryId: input.deliveryId ?? headerValue(req, 'x-nume-delivery'),
        });
      } else {
        const resend = endpoint === 'resend-access';
        if (
          input.kind !== 'license' ||
          input.event !== (resend ? 'access.resend' : 'access.lookup') ||
          typeof input.requestId !== 'string' ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
            input.requestId
          ) ||
          typeof input.sentAt !== 'string' ||
          !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(input.sentAt) ||
          Number.isNaN(Date.parse(input.sentAt)) ||
          (resend &&
            (typeof input.requestedBy?.id !== 'string' ||
              !input.requestedBy.id ||
              typeof input.requestedBy.email !== 'string' ||
              typeof input.requestedBy.name !== 'string'))
        ) {
          throw new StoreWebhookError(
            400,
            'invalid_payload',
            'Solicitud inválida.'
          );
        }
        const email = normalizeEmail(input.email);
        if (resend) {
          normalizeEmail(input.requestedBy?.email);
          const reply = await this.purchaseWebhookService.resend(
            email,
            input.requestId.toLowerCase()
          );
          status = reply.status;
          result = reply.response;
        } else {
          result = await this.purchaseWebhookService.lookup(email);
        }
      }
    } catch (error) {
      status = error instanceof StoreWebhookError ? error.status : 500;
      result =
        error instanceof StoreWebhookError
          ? { ok: false, error: error.code, message: error.message }
          : {
              ok: false,
              error: 'internal_error',
              message: 'No se pudo procesar la solicitud.',
            };
      if (status === 500)
        console.error(
          'Error procesando el webhook de tienda',
          error instanceof Error ? error.name : undefined
        );
    }
    console.info('[store-webhook]', {
      endpoint,
      kind: body?.kind ?? headerValue(req, 'x-nume-kind'),
      email: body?.customer?.email ?? body?.email,
      createdBy: body?.order?.createdBy,
      requestedBy: body?.requestedBy,
      status,
      result,
    });
    res.status(status).json(result);
  }
}

function passwordPage(token: string | null, message?: string) {
  const body = token
    ? `<form method="post" action="${STORE_OFFICE_WEBHOOK_PATH}/password">
      <input type="hidden" name="token" value="${token}">
      <label for="password">Nueva contraseña</label>
      <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" maxlength="72" required>
      <button>Guardar contraseña</button>
    </form>`
    : '<a href="https://arithmax.numerologia-cotidiana.com/login">Ir a Arithmax</a>';
  return `<!doctype html><html lang="es"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Contraseña de Arithmax</title>
    <style>body{background:#f7f0f6;font:1rem system-ui;color:#241724;margin:0;padding:24px}
    main{max-width:440px;margin:8vh auto;background:white;padding:24px;border-radius:12px}
    input,button{box-sizing:border-box;display:block;width:100%;padding:12px;margin-top:12px;font:inherit}
    button{background:#693061;color:white;border:0;border-radius:6px}a{color:#693061}</style>
    <main><h1>Contraseña de Arithmax</h1>${message ? `<p role="status">${message}</p>` : ''}${body}</main></html>`;
}
