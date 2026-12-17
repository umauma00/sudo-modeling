import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReservationService } from '../src/reservations/ReservationService.js';

const at = (s) => new Date(`2027-01-12T${s}:00+09:00`);
const now = () => at('09:00');

function setup(existing = []) {
  const sent = [];
  const rows = [...existing];
  const repo = {
    async get(id) { return rows.find((r) => r.id === id); },
    async findActiveOverlapping(roomId, s, e) {
      return rows.filter((r) => r.roomId === roomId && r.status === 'active' && r.startAt < e && r.endAt > s);
    },
    async insert(r) { const x = { ...r, id: rows.length + 1 }; rows.push(x); return x; },
    async update(id, patch) { Object.assign(rows.find((r) => r.id === id), patch); },
  };
  const mailer = { async sendInvite(r) { sent.push(['invite', r.id]); }, async sendCancellation(r) { sent.push(['cancel', r.id]); } };
  return { service: new ReservationService({ repo, mailer, clock: now, adminEmails: ['soumu@example.com'] }), rows, sent };
}

test('同じ会議室で時間が重なる予約はできない', async () => {
  const { service } = setup([{ id: 1, roomId: 7, status: 'active', startAt: at('10:00'), endAt: at('11:00') }]);
  const r = await service.create({ roomId: 7, organizerEmail: 'a@example.com', title: '定例', startAt: at('10:30'), endAt: at('11:30') });
  assert.deepEqual(r.errors, ['OVERLAP']);
});

test('取り消された予約とは重なってもよい', async () => {
  const { service } = setup([{ id: 1, roomId: 7, status: 'cancelled', startAt: at('10:00'), endAt: at('11:00') }]);
  const r = await service.create({ roomId: 7, organizerEmail: 'a@example.com', title: '定例', startAt: at('10:00'), endAt: at('11:00') });
  assert.equal(r.ok, true);
});

test('3 時間を超える予約はできない', async () => {
  const { service } = setup();
  const r = await service.create({ roomId: 7, organizerEmail: 'a@example.com', title: '合宿', startAt: at('10:00'), endAt: at('13:15') });
  assert.ok(r.errors.includes('TOO_LONG'));
});

test('予約した人と総務だけが取り消せる', async () => {
  const { service } = setup([{ id: 1, roomId: 7, status: 'active', organizerEmail: 'a@example.com', startAt: at('10:00'), endAt: at('11:00') }]);
  assert.deepEqual((await service.cancel(1, 'b@example.com')).errors, ['FORBIDDEN']);
  assert.equal((await service.cancel(1, 'soumu@example.com')).ok, true);
});

test('予約すると、予約した人に招待を送る', async () => {
  const { service, sent } = setup();
  await service.create({ roomId: 7, organizerEmail: 'a@example.com', title: '定例', startAt: at('10:00'), endAt: at('11:00') });
  assert.deepEqual(sent, [['invite', 1]]);
});
