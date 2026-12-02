import { MailService } from './mailService';

const BRAND = 'Arithmax';
const PRIMARY = '#693061';
const BUTTON_STYLE = `background:${PRIMARY};color:#ffffff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;display:inline-block`;

export class StoreOfficeMailService extends MailService {
  sendOfficeAccess(
    to: string,
    data: {
      firstName?: string | null;
      planCode: string | null;
      expiresAt: Date | null;
      resetUrl: string;
      welcome: boolean;
    }
  ) {
    const subject = data.welcome
      ? `Bienvenido a ${BRAND}`
      : `Tus accesos a ${BRAND}`;
    return this.send({
      to,
      subject,
      html: layout(`
        <h2>${subject}</h2>
        <p>Hola${data.firstName ? ` ${escapeHtml(data.firstName)}` : ''}.</p>
        <p><strong>Usuario:</strong> ${escapeHtml(to)}</p>
        <p><strong>Plan:</strong> ${escapeHtml(data.planCode ?? 'Sin plan asignado')}</p>
        <p><strong>Vencimiento:</strong> ${data.expiresAt ? formatDate(data.expiresAt) : 'Sin fecha de vencimiento'}</p>
        <p><a href="${escapeHtml(data.resetUrl)}" style="${BUTTON_STYLE}">${data.welcome ? 'Crear contraseña' : 'Restablecer contraseña'}</a></p>
        <p>El enlace es de un solo uso y vence en 72 horas.</p>
      `),
    });
  }

  sendOfficeRenewal(
    to: string,
    data: {
      firstName?: string | null;
      expiresAt: Date;
      planCode?: string | null;
    }
  ) {
    const softwareUrl = loginUrl();
    return this.send({
      to,
      subject: `Tu licencia de ${BRAND} fue renovada`,
      html: layout(`
        <h2 style="margin:0 0 16px">¡Licencia renovada${data.firstName ? `, ${escapeHtml(data.firstName)}` : ''}!</h2>
        <p>Gracias por renovar. Tu licencia de <strong>${data.planCode ? escapeHtml(data.planCode) : BRAND}</strong> ahora es vigente hasta el
        <strong style="color:${PRIMARY}">${formatDate(data.expiresAt)}</strong>.</p>
        <p style="margin:24px 0">
          <a href="${softwareUrl}" style="${BUTTON_STYLE}">Ingresar a ${BRAND}</a>
        </p>
        <p>¡Gracias por seguir con nosotros!</p>
      `),
    });
  }
}

function loginUrl() {
  return (
    process.env.LOGIN_URL ?? 'https://arithmax.numerologia-cotidiana.com/login'
  );
}

function layout(body: string): string {
  return `<!DOCTYPE html>
<html lang="es">
  <body style="margin:0;padding:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
    <div style="max-width:560px;margin:0 auto;padding:32px 16px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:${PRIMARY};border-radius:8px 8px 0 0">
        <tr>
          <td style="padding:18px 24px;color:#ffffff;font-size:18px;font-weight:bold">${BRAND}</td>
          <td style="padding:18px 24px;color:#ffffff;font-size:12px;text-align:right">Numerología Cotidiana</td>
        </tr>
      </table>
      <div style="background:#ffffff;border-radius:0 0 8px 8px;padding:32px;line-height:1.6">${body}</div>
      <div style="text-align:center;color:#9ca3af;font-size:12px;padding-top:16px">
        ${BRAND} · Numerología Cotidiana
      </div>
    </div>
  </body>
</html>`;
}

function formatDate(date: Date): string {
  return date.toLocaleDateString('es-MX', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'America/Mexico_City',
  });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
