export class RoomRepository {
  constructor(db) { this.db = db; }
  async all() {
    const { rows } = await this.db.query('SELECT id, name, floor, capacity FROM rooms ORDER BY name');
    return rows;
  }
}
