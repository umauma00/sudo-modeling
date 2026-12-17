export function toIcs(r) {
  const fmt = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT',
    `UID:reservation-${r.id}@room-booking`,
    `DTSTART:${fmt(r.startAt)}`, `DTEND:${fmt(r.endAt)}`,
    `SUMMARY:${r.title}`, `ORGANIZER:mailto:${r.organizerEmail}`,
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n');
}
