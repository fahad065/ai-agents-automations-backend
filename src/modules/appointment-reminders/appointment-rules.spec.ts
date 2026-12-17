import {
  APPT_LIMITS, apptLimitsFor, cleanApptBusinessPatch, cleanApptSettingsPatch, cleanApptWordingPatch, contactsFromText,
  fillApptWording, noShowRate, offerExpiry, readApptSettings, reminderDue, slotMatches, zonedToUtc,
} from './appointment-rules';
import { normaliseIcsUrl, parseIcs } from './calendar-sync.service';

describe('appointment rules', () => {
  it('plan limits', () => {
    expect(apptLimitsFor('basic')).toEqual(APPT_LIMITS.basic);
    expect(apptLimitsFor('pro').waitlist).toBe(500);
    expect(apptLimitsFor('custom', { calendars: 80 }).calendars).toBe(80);
    expect(apptLimitsFor('pro', { calendars: 80 }).calendars).toBe(10);
  });

  it('settings: one reminder schedule, 1–3 preset times', () => {
    expect(readApptSettings({}).reminders).toEqual([1440, 120]);
    expect(cleanApptSettingsPatch({ reminders: [60, 1440, 60] }).reminders).toEqual([1440, 60]);
    expect(() => cleanApptSettingsPatch({ reminders: [10] })).toThrow();
    expect(() => cleanApptSettingsPatch({ reminders: [60, 120, 180, 240] })).toThrow();
    expect(() => cleanApptSettingsPatch({ timezone: 'Mars/Base' })).toThrow();
  });

  it('time zones: local date + time to UTC', () => {
    expect(zonedToUtc('2026-12-20', '16:30', 'Asia/Dubai').toISOString()).toBe('2026-12-20T12:30:00.000Z');
    expect(zonedToUtc('2026-07-01', '09:00', 'Europe/London').toISOString()).toBe('2026-07-01T08:00:00.000Z');
    expect(zonedToUtc('2026-12-20', '09:00', 'Africa/Nairobi').toISOString()).toBe('2026-12-20T06:00:00.000Z');
  });

  it('reminders: latest reached stage only, late early stages skipped', () => {
    const start = new Date('2026-12-20T12:00:00Z');
    expect(reminderDue({ startAt: start }, [1440, 120], new Date('2026-12-19T09:00:00Z'))).toBeNull();
    expect(reminderDue({ startAt: start }, [1440, 120], new Date('2026-12-19T12:05:00Z'))).toEqual({ send: true, mark: ['r:1440'], offset: 1440 });
    // Booked 3 hours before: the day-before stage is skipped, the 2-hour one will come.
    expect(reminderDue({ startAt: start }, [1440, 120], new Date('2026-12-20T09:00:00Z'))).toEqual({ send: false, mark: ['r:1440'], offset: 1440 });
    // Booked 1 hour before: both reached, nothing later → one message now.
    expect(reminderDue({ startAt: start }, [1440, 120], new Date('2026-12-20T11:00:00Z'))).toEqual({ send: true, mark: ['r:1440', 'r:120'], offset: 120 });
    expect(reminderDue({ startAt: start, remindersSent: ['r:1440', 'r:120'] }, [1440, 120], new Date('2026-12-20T11:00:00Z'))).toBeNull();
    expect(reminderDue({ startAt: start }, [1440], new Date('2026-12-20T12:01:00Z'))).toBeNull();
  });

  it('waitlist matching: service, days, time window, dates', () => {
    const slot = { startAt: new Date('2026-12-22T12:00:00Z'), service: 'Haircut', calendarId: 'c1' }; // Tue 16:00 Dubai
    const tz = 'Asia/Dubai';
    expect(slotMatches({}, slot, tz)).toBe(true);
    expect(slotMatches({ service: 'haircut' }, slot, tz)).toBe(true);
    expect(slotMatches({ service: 'Colour' }, slot, tz)).toBe(false);
    expect(slotMatches({ days: [2] }, slot, tz)).toBe(true);
    expect(slotMatches({ days: [5, 6] }, slot, tz)).toBe(false);
    expect(slotMatches({ fromMinute: 15 * 60, toMinute: 18 * 60 }, slot, tz)).toBe(true);
    expect(slotMatches({ fromMinute: 17 * 60 }, slot, tz)).toBe(false);
    expect(slotMatches({ dateTo: '2026-12-21' }, slot, tz)).toBe(false);
    expect(slotMatches({ calendarId: 'c2' }, slot, tz)).toBe(false);
  });

  it('offer expiry: 30 minutes, never later than 2 hours before the slot', () => {
    const now = new Date('2026-12-22T08:00:00Z');
    expect(offerExpiry(new Date('2026-12-22T12:00:00Z'), now).toISOString()).toBe('2026-12-22T08:30:00.000Z');
    expect(offerExpiry(new Date('2026-12-22T10:20:00Z'), now).toISOString()).toBe('2026-12-22T08:20:00.000Z');
  });

  it('business: own reply-to only, https map link', () => {
    expect(() => cleanApptBusinessPatch({ replyToEmail: 'reminders@notify.logicmate.io' })).toThrow(/own business email/);
    expect(() => cleanApptBusinessPatch({ mapUrl: 'javascript:alert(1)' })).toThrow();
    expect(cleanApptBusinessPatch({ phone: '+971 50 123 4567' }).phone).toBe('+971501234567');
  });

  it('wording: plain text, placeholders', () => {
    expect(() => cleanApptWordingPatch({ en: { reminder: { subject: 'Hi', body: '<b>x</b>' } } })).toThrow(/Plain text/);
    expect(fillApptWording('Hello {client}, see you {when}', { client: 'Sara', business: 'B', when: 'Tue 4 PM' })).toBe('Hello Sara, see you Tue 4 PM');
  });

  it('contacts from calendar text; no-show rate', () => {
    expect(contactsFromText('Sara — Haircut\nPhone: +971 50 123 4567\nsara@example.com')).toEqual({ email: 'sara@example.com', phone: '+971501234567' });
    expect(noShowRate(9, 1)).toBe(10);
    expect(noShowRate(0, 0)).toBeNull();
  });
});

describe('calendar links (.ics)', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:one@x', 'DTSTART;TZID=Asia/Dubai:20261222T160000', 'DTEND;TZID=Asia/Dubai:20261222T163000',
    'SUMMARY:Sara Ahmed', 'DESCRIPTION:Haircut\\nPhone +971 50 111 2222', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:two@x', 'DTSTART:20261223T060000Z', 'DTEND:20261223T070000Z', 'SUMMARY:Cancelled one', 'STATUS:CANCELLED', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:allday@x', 'DTSTART;VALUE=DATE:20261224', 'SUMMARY:Holiday', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:weekly@x', 'DTSTART;TZID=Arabian Standard Time:20261221T090000', 'DTEND;TZID=Arabian Standard Time:20261221T093000',
    'RRULE:FREQ=WEEKLY;COUNT=3', 'EXDATE;TZID=Arabian Standard Time:20261228T090000', 'SUMMARY:Weekly check-in', 'ATTENDEE;CN=Omar:mailto:omar@example.com', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  it('parses timed events, recurrences, exceptions and cancellations; skips all-day', () => {
    const ev = parseIcs(ics, 'UTC', new Date('2026-12-20T00:00:00Z'), new Date('2027-02-01T00:00:00Z'));
    const one = ev.find((e) => e.externalId === 'one@x')!;
    expect(one.start.toISOString()).toBe('2026-12-22T12:00:00.000Z');
    expect(one.end.toISOString()).toBe('2026-12-22T12:30:00.000Z');
    expect(one.text).toContain('+971 50 111 2222');
    expect(ev.find((e) => e.externalId === 'two@x')!.cancelled).toBe(true);
    expect(ev.some((e) => e.externalId.startsWith('allday'))).toBe(false);
    const weekly = ev.filter((e) => e.externalId.startsWith('weekly@x'));
    expect(weekly.map((e) => e.start.toISOString())).toEqual(['2026-12-21T05:00:00.000Z', '2027-01-04T05:00:00.000Z']);
    expect(weekly[0].attendees).toEqual([{ name: 'Omar', email: 'omar@example.com' }]);
  });

  it('only public https calendar links', () => {
    expect(normaliseIcsUrl('webcal://calendar.example.com/a.ics').toString()).toBe('https://calendar.example.com/a.ics');
    expect(() => normaliseIcsUrl('http://example.com/a.ics')).toThrow();
    expect(() => normaliseIcsUrl('https://127.0.0.1/a.ics')).toThrow();
    expect(() => normaliseIcsUrl('https://localhost/a.ics')).toThrow();
  });
});
