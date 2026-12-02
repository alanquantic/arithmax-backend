# Webhooks de ventas de oficina para licencias Arithmax

| Operación | URL de producción |
| --- | --- |
| Compra | `https://arithmax-backend-production.up.railway.app/webhooks/store/office/purchase` |
| Reenvío | `https://arithmax-backend-production.up.railway.app/webhooks/store/office/resend-access` |
| Consulta | `https://arithmax-backend-production.up.railway.app/webhooks/store/office/account-lookup` |

Envía `kind: "license"` a estas rutas de oficina. Las compras en línea siguen usando `LICENSE_WEBHOOK_URL` con `/webhooks/store/purchase`. Los correos de oficina dirigen al formulario propio `/webhooks/store/office/password`. Configura `STORE_OFFICE_RESET_URL` para cambiar la URL de ese formulario en otros entornos.

## Firma

Envía `Content-Type: application/json` y `X-Signature` con el HMAC-SHA256 en hex del cuerpo JSON crudo, usando `STORE_WEBHOOK_SECRET`. Genera el HMAC sobre la misma secuencia de bytes enviada. En compras se aceptan los headers de la tienda `X-Nume-Event`, `X-Nume-Kind` y `X-Nume-Delivery`. Incluye `event`, `kind` y `deliveryId` en el cuerpo firmado. Las operaciones de cuenta usan los valores del cuerpo firmado.

## Compra completada

`POST` a la ruta de compra. Envía el `ExternalPurchasePayload` de la tienda.

```json
{
  "event": "purchase.completed",
  "kind": "license",
  "sentAt": "2026-12-02T18:00:00Z",
  "deliveryId": "pedido-123:license",
  "customer": {
    "email": "ana@example.com",
    "firstName": "Ana",
    "lastName": "López",
    "fullName": "Ana López",
    "phone": null,
    "birthDate": null
  },
  "order": {
    "id": "pedido-123",
    "number": "123",
    "status": "paid",
    "currency": "MXN",
    "paidAt": "2026-12-02T18:00:00Z",
    "subtotalAmount": "100.00",
    "totalAmount": "100.00",
    "origin": "office",
    "createdBy": {
      "id": "admin-123",
      "email": "admin@example.com",
      "name": "Administración"
    },
    "items": [
      {
        "id": "723fd581-71f7-4c2f-98e1-3c806299d9d6",
        "slug": "licencia-software-arithmax-1-ano",
        "name": "Licencia Arithmax de 1 año",
        "quantity": 1,
        "unitAmount": "100.00",
        "totalAmount": "100.00",
        "access": {
          "planCode": "arithmax-1-ano",
          "duration": {
            "value": 12,
            "unit": "month"
          },
          "durationMonths": 12,
          "billingCycle": "annual",
          "startsAt": "2026-12-02T18:00:00Z",
          "expiresAt": "2027-12-02T18:00:00Z"
        }
      }
    ]
  },
  "triggeredBy": [
    {
      "id": "723fd581-71f7-4c2f-98e1-3c806299d9d6",
      "slug": "licencia-software-arithmax-1-ano",
      "name": "Licencia Arithmax de 1 año",
      "quantity": 1,
      "unitAmount": "100.00",
      "totalAmount": "100.00",
      "access": {
        "planCode": "arithmax-1-ano",
        "duration": {
          "value": 12,
          "unit": "month"
        },
        "durationMonths": 12,
        "billingCycle": "annual",
        "startsAt": "2026-12-02T18:00:00Z",
        "expiresAt": "2027-12-02T18:00:00Z"
      }
    }
  ]
}
```

`order.items` contiene el pedido completo y `triggeredBy` contiene las líneas que dispararon el aviso. `order.origin` es opcional y admite `online` u `office`. `order.createdBy` es opcional. La compra de oficina usa las mismas reglas de activación que la compra en línea. Conserva `deliveryId` en los reintentos y usa el ID real de `order_items` en cada línea.

### Respuesta HTTP 200

```json
{
  "ok": true,
  "results": [
    {
      "itemId": "723fd581-71f7-4c2f-98e1-3c806299d9d6",
      "action": "created",
      "accountId": "<id del receptor>",
      "email": "ana@example.com",
      "planCode": "arithmax-1-ano",
      "expiresAt": "2027-12-02T18:00:00.000Z",
      "accessEmailSent": true
    }
  ]
}
```

- `created` envía un correo de bienvenida con el usuario, el plan, la vigencia y un enlace de contraseña válido durante 72 horas y de un solo uso.
- `renewed` confirma el plan y su nuevo vencimiento. La contraseña se conserva.
- El mismo `deliveryId` devuelve el resultado guardado. Un aviso nuevo que repita una línea aplicada devuelve esa línea con `already_applied`. En ambos casos se evita otro envío de correo.
- `results: []` indica que el aviso no aplicó un acceso. Los registros históricos que no guardaban un resultado completo pueden devolver el acceso reconstruido con `accessEmailSent: false`.
- `accessEmailSent` confirma la aceptación por el proveedor. Si el proveedor falla o el proceso se interrumpe tras guardar la compra, la compra sigue aplicada. El reintento de compra conserva la idempotencia y el operador puede usar reenvío de accesos.

## Reenviar accesos

`POST` a `/webhooks/store/office/resend-access`.

```json
{
  "event": "access.resend",
  "requestId": "560b4b71-c921-4a51-bcbd-881343b21852",
  "sentAt": "2026-12-02T18:00:00Z",
  "kind": "license",
  "email": "ana@example.com",
  "requestedBy": { "id": "admin-123", "email": "admin@example.com", "name": "Administración" }
}
```

### Respuesta HTTP 200

```json
{
  "ok": true,
  "status": "sent",
  "email": "ana@example.com",
  "accountId": "<id del receptor>",
  "planCode": "arithmax-1-ano",
  "expiresAt": "2027-12-02T18:00:00.000Z"
}
```

El enlace nuevo invalida el enlace previo de oficina y conserva la contraseña actual hasta que el cliente lo usa. El mismo `requestId` devuelve el resultado guardado, sin generar otro enlace. Se admiten cinco intentos de envío por correo normalizado en una ventana móvil de una hora. Un intento reservado cuenta aunque el proveedor falle. `planCode` y `expiresAt` pueden ser `null` si la cuenta carece del dato.

## Consultar cuenta

`POST` a `/webhooks/store/office/account-lookup`. Es una consulta de solo lectura.

```json
{
  "event": "access.lookup",
  "requestId": "2c58cc3e-09dd-4d5c-b09d-c4e4d4a14d49",
  "sentAt": "2026-12-02T18:00:00Z",
  "kind": "license",
  "email": "ana@example.com"
}
```

### Respuesta HTTP 200 si existe

```json
{
  "ok": true,
  "exists": true,
  "accountId": "<id del receptor>",
  "email": "ana@example.com",
  "name": "Ana López",
  "planCode": "arithmax-1-ano",
  "status": "active",
  "expiresAt": "2027-12-02T18:00:00.000Z"
}
```

`status` es `active`, `expired` o `none`. `name`, `planCode` y `expiresAt` pueden ser `null`. Una cuenta inexistente devuelve HTTP 200 con `{"ok":true,"exists":false}`.

## Errores

El cuerpo contiene `ok: false`, un código en `error` y, cuando aplica, un texto en `message`.

| HTTP | `error` | Significado |
| --- | --- | --- |
| 400 | `invalid_payload` | El JSON o los campos requeridos son inválidos. |
| 413 | `payload_too_large` | El cuerpo supera el límite admitido. |
| 401 | `invalid_signature` | Falta la firma o no coincide con el cuerpo. |
| 404 | `account_not_found` | Reenvío a una cuenta inexistente. |
| 409 | `request_conflict` | El `requestId` ya está asociado a otro correo. |
| 409 | `delivery_pending` | El resultado de ese aviso o reenvío aún no está registrado. Consulta o reintenta con el mismo ID. |
| 429 | `rate_limited` | Se alcanzó el límite de reenvíos. |
| 500 | `internal_error` | Error interno. Reintenta con el mismo identificador. |
| 502 | `email_delivery_failed` | Falló el envío del correo de acceso. Un nuevo intento de reenvío requiere un nuevo `requestId`. |

La bitácora registra ruta, `kind`, correo, `requestedBy` o `createdBy`, y resultado cuando corresponde.

## Licencias

- La tienda usa los códigos `arithmax-1-ano` y `arithmax-3-anos`.
- Si un aviso contiene varias licencias, Arithmax aplica la de mayor duración y devuelve la línea aplicada. La duración se expresa en meses con `durationMonths` o con `duration` en meses o años.
- La vigencia de una licencia nueva parte de `order.paidAt`. La renovación suma meses desde la mayor fecha entre el vencimiento previo y la hora de recepción.

## Despliegue

Aplica la migración Prisma `20261202000000_store_office` con `prisma migrate deploy`. Crea tablas propias para los registros de oficina y sus enlaces de contraseña.
