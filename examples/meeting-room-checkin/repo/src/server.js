import express from 'express';
import config from '../config/default.json' with { type: 'json' };
import { ReservationService } from './reservations/ReservationService.js';
import { createMailer } from './notify/mailer.js';
import { createRepo } from './reservations/repo.js';

const app = express();
app.use(express.json());

// 社内 SSO のリバースプロキシが、ログインした社員のメールアドレスをこのヘッダーに入れる
const currentUser = (req) => req.get('x-forwarded-email');

const service = new ReservationService({
  repo: createRepo(config.db),
  mailer: createMailer(config.smtp),
  adminEmails: (process.env.ADMIN_EMAILS ?? '').split(',').filter(Boolean),
});

app.get('/rooms/:roomId/reservations', async (req, res) => {
  res.json(await service.listForRoom(Number(req.params.roomId), req.query.day));
});

app.post('/reservations', async (req, res) => {
  const { roomId, title, startAt, endAt } = req.body;
  const result = await service.create({
    roomId, title, organizerEmail: currentUser(req),
    startAt: new Date(startAt), endAt: new Date(endAt),
  });
  res.status(result.ok ? 201 : 400).json(result);
});

app.delete('/reservations/:id', async (req, res) => {
  const result = await service.cancel(Number(req.params.id), currentUser(req));
  res.status(result.ok ? 204 : 400).json(result);
});

app.listen(process.env.PORT ?? 3000);
