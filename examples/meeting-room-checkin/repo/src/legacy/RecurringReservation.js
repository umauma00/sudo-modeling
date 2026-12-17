// 毎週の定例を一括で予約するための試作。画面からは使っていない
export class RecurringReservation {
  constructor(service) { this.service = service; }
  async createWeekly(base, weeks) {
    const results = [];
    for (let i = 0; i < weeks; i++) {
      const shift = i * 7 * 86400000;
      results.push(await this.service.create({
        ...base,
        startAt: new Date(base.startAt.getTime() + shift),
        endAt: new Date(base.endAt.getTime() + shift),
      }));
    }
    return results;
  }
}
