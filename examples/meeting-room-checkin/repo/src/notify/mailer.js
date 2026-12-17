import nodemailer from 'nodemailer';
import { toIcs } from './ics.js';

export function createMailer(smtpConfig) {
  const transport = nodemailer.createTransport(smtpConfig);
  return {
    // 予約した人にだけ送る。参加者の一覧はこのツールでは持っていない
    async sendInvite(r) {
      await transport.sendMail({
        to: r.organizerEmail, subject: `[会議室] ${r.title}`,
        icalEvent: { method: 'REQUEST', content: toIcs(r) },
      });
    },
    async sendCancellation(r) {
      await transport.sendMail({
        to: r.organizerEmail, subject: `[会議室・取消] ${r.title}`,
        icalEvent: { method: 'CANCEL', content: toIcs(r) },
      });
    },
  };
}
