import pg from 'pg';

export function createRepo(dbConfig) {
  const pool = new pg.Pool(dbConfig);
  const row = (r) => r && ({
    id: r.id, roomId: r.room_id, organizerEmail: r.organizer_email, title: r.title,
    startAt: r.start_at, endAt: r.end_at, status: r.status,
  });
  return {
    async get(id) {
      const { rows } = await pool.query('SELECT * FROM reservations WHERE id = $1', [id]);
      return row(rows[0]);
    },
    async findActiveOverlapping(roomId, startAt, endAt) {
      const { rows } = await pool.query(
        `SELECT * FROM reservations WHERE room_id = $1 AND status = 'active'
           AND start_at < $3 AND end_at > $2`, [roomId, startAt, endAt]);
      return rows.map(row);
    },
    async findActiveByRoomAndDay(roomId, day) {
      const { rows } = await pool.query(
        `SELECT * FROM reservations WHERE room_id = $1 AND status = 'active'
           AND start_at::date = $2 ORDER BY start_at`, [roomId, day]);
      return rows.map(row);
    },
    async insert(r) {
      const { rows } = await pool.query(
        `INSERT INTO reservations (room_id, organizer_email, title, start_at, end_at, status)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [r.roomId, r.organizerEmail, r.title, r.startAt, r.endAt, r.status]);
      return row(rows[0]);
    },
    async update(id, patch) {
      await pool.query(
        `UPDATE reservations SET status = $2, cancelled_by = $3, cancelled_at = $4 WHERE id = $1`,
        [id, patch.status, patch.cancelledBy, patch.cancelledAt]);
    },
  };
}
