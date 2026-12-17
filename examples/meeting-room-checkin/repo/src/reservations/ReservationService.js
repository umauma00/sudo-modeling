import { validateTimes } from './rules.js';

export class ReservationService {
  constructor({ repo, mailer, clock = () => new Date(), adminEmails = [] }) {
    this.repo = repo;
    this.mailer = mailer;
    this.clock = clock;
    this.adminEmails = adminEmails;
  }

  async create({ roomId, organizerEmail, title, startAt, endAt }) {
    const errors = validateTimes(startAt, endAt, this.clock());
    if (errors.length) return { ok: false, errors };

    // 同じ会議室で、時間が重なる有効な予約があれば受け付けない
    const overlapping = await this.repo.findActiveOverlapping(roomId, startAt, endAt);
    if (overlapping.length) return { ok: false, errors: ['OVERLAP'] };

    const reservation = await this.repo.insert({
      roomId, organizerEmail, title, startAt, endAt, status: 'active',
    });
    await this.mailer.sendInvite(reservation);
    return { ok: true, reservation };
  }

  async cancel(reservationId, actorEmail) {
    const r = await this.repo.get(reservationId);
    if (!r || r.status !== 'active') return { ok: false, errors: ['NOT_FOUND'] };
    const isAdmin = this.adminEmails.includes(actorEmail);
    if (r.organizerEmail !== actorEmail && !isAdmin) return { ok: false, errors: ['FORBIDDEN'] };
    await this.repo.update(reservationId, {
      status: 'cancelled', cancelledBy: actorEmail, cancelledAt: this.clock(),
    });
    await this.mailer.sendCancellation(r);
    return { ok: true };
  }

  async listForRoom(roomId, day) {
    return this.repo.findActiveByRoomAndDay(roomId, day);
  }
}
