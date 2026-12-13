// backend/services/ato/notifications/transport.js — SMTP through nodemailer (R7). Config from env with safe local
// defaults (Mailpit on 127.0.0.1:1025); nodemailer is imported lazily so a missing package never stops the gateway (boot
// reports notifications OFF with a code). No TLS: the only target is the local catcher.
export function smtpConfigFromEnv(env = process.env) {
  const port = Number(env.SMTP_PORT);
  return {
    host: env.SMTP_HOST || '127.0.0.1',
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 1025,
    from: env.ATO_NOTIFY_FROM || 'security@marketplace.example.test'
  };
}

export async function createSmtpTransport({ host, port, loadNodemailer = () => import('nodemailer') }) {
  const mod = await loadNodemailer();
  const nodemailer = mod?.default ?? mod;
  const t = nodemailer.createTransport({ host, port, secure: false, ignoreTLS: true, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000 });
  return {
    async send(message) {
      const info = await t.sendMail(message);
      return { messageId: typeof info?.messageId === 'string' ? info.messageId.slice(0, 200) : null };
    },
    close() { try { t.close?.(); } catch { /* best effort */ } }
  };
}
