import { BadRequestException } from '@nestjs/common';
import {
  cancelByDate, cleanDate, cleanItemFields, cleanOffsets, cleanSettingsPatch, csvCell, daysBetween, displayState,
  dueReminders, limitsFor, localNow, readSettings, toCsv,
} from './tracker-rules';

describe('tracker rules', () => {
  it('accepts only real calendar dates', () => {
    expect(cleanDate('2027-02-28')).toBe('2027-02-28');
    expect(cleanDate('2028-02-29')).toBe('2028-02-29');
    expect(cleanDate('2027-02-29')).toBeNull();
    expect(cleanDate('03/04/2027')).toBeNull(); // ambiguous formats are never guessed
    expect(cleanDate('2027-13-01')).toBeNull();
    expect(cleanDate('1850-01-01')).toBeNull();
    expect(cleanDate('')).toBeNull();
  });

  it('works out today in the tracker time zone', () => {
    const at = new Date('2027-01-01T22:30:00Z');
    expect(localNow('UTC', at)).toMatchObject({ date: '2027-01-01', hour: 22, minute: 30 });
    expect(localNow('Asia/Dubai', at)).toMatchObject({ date: '2027-01-02', hour: 2, day: 2 });
    expect(localNow('America/New_York', at)).toMatchObject({ date: '2027-01-01', hour: 17 });
  });

  it('cancel-by date = renewal (or expiry) minus the notice period', () => {
    expect(cancelByDate({ renewalDate: '2027-06-30', noticeDays: 60 })).toBe('2027-05-01');
    expect(cancelByDate({ expiryDate: '2027-06-30', noticeDays: 30 })).toBe('2027-05-31');
    expect(cancelByDate({ renewalDate: '2027-06-30' })).toBeNull();
  });

  describe('reminder stages', () => {
    const offsets = [90, 60, 30, 7, 0];
    const opts = { overdueWeekly: true, now: new Date('2027-03-01T08:00:00Z') };

    it('nothing before the first stage', () => {
      expect(dueReminders({ expiryDate: '2027-12-31' }, offsets, '2027-03-01', opts)).toEqual([]);
    });

    it('one reminder on reaching a stage, then never again for it', () => {
      const due = dueReminders({ expiryDate: '2027-05-30' }, offsets, '2027-03-01', opts); // 90 days left
      expect(due).toEqual([{ kind: 'expiry', date: '2027-05-30', daysLeft: 90, stageKeys: ['exp:2027-05-30:90'] }]);
      expect(dueReminders({ expiryDate: '2027-05-30', remindersSent: ['exp:2027-05-30:90'] }, offsets, '2027-03-02', opts)).toEqual([]);
    });

    it('a document added late gets one reminder, not a backlog', () => {
      const due = dueReminders({ expiryDate: '2027-03-06' }, offsets, '2027-03-01', opts); // 5 days left
      expect(due).toHaveLength(1);
      expect(due[0].daysLeft).toBe(5);
      expect(due[0].stageKeys.sort()).toEqual(['exp:2027-03-06:30', 'exp:2027-03-06:60', 'exp:2027-03-06:7', 'exp:2027-03-06:90'].sort());
    });

    it('a new expiry date starts a fresh schedule (keys carry the date)', () => {
      const sent = ['exp:2027-03-06:7'];
      expect(dueReminders({ expiryDate: '2028-03-06', remindersSent: sent }, offsets, '2027-12-07', opts)[0].stageKeys).toContain('exp:2028-03-06:90');
    });

    it('contracts warn before the cancel-by date as well', () => {
      const due = dueReminders({ renewalDate: '2027-06-30', noticeDays: 90 }, offsets, '2027-03-25', opts); // cancel-by 2027-04-01
      expect(due).toEqual([expect.objectContaining({ kind: 'cancel_by', date: '2027-04-01', daysLeft: 7 })]);
    });

    it('overdue documents: weekly, and only if switched on', () => {
      const item = { expiryDate: '2027-02-20' };
      expect(dueReminders(item, offsets, '2027-03-01', opts)).toEqual([expect.objectContaining({ kind: 'overdue', daysLeft: -9 })]);
      expect(dueReminders({ ...item, lastOverdueReminderAt: new Date('2027-02-26T08:00:00Z') }, offsets, '2027-03-01', opts)).toEqual([]);
      expect(dueReminders({ ...item, lastOverdueReminderAt: new Date('2027-02-22T08:00:00Z') }, offsets, '2027-03-01', opts)).toHaveLength(1);
      expect(dueReminders(item, offsets, '2027-03-01', { ...opts, overdueWeekly: false })).toEqual([]);
    });
  });

  it('shows expired / expiring / active', () => {
    expect(displayState({ status: 'active', expiryDate: '2027-02-28' }, '2027-03-01')).toBe('expired');
    expect(displayState({ status: 'active', expiryDate: '2027-03-20' }, '2027-03-01')).toBe('expiring');
    expect(displayState({ status: 'active', expiryDate: '2027-09-01' }, '2027-03-01')).toBe('active');
    expect(displayState({ status: 'active' }, '2027-03-01')).toBe('no_expiry');
    expect(displayState({ status: 'needs_review', expiryDate: '2027-02-28' }, '2027-03-01')).toBe('needs_review');
    expect(daysBetween('2027-03-01', '2027-02-28')).toBe(-1);
  });

  it('validates every customer field', () => {
    expect(cleanItemFields({ title: '  Trade licence\u0000 ', expiryDate: '2027-01-31', holderEmail: 'HR@Acme.com', noticeDays: '30' }))
      .toEqual({ title: 'Trade licence', expiryDate: '2027-01-31', holderEmail: 'hr@acme.com', noticeDays: 30 });
    expect(cleanItemFields({ title: 'x'.repeat(500) }).title).toHaveLength(200);
    expect(() => cleanItemFields({ expiryDate: '31/01/2027' })).toThrow(BadRequestException);
    expect(() => cleanItemFields({ category: 'secret' })).toThrow(BadRequestException);
    expect(() => cleanItemFields({ holderEmail: 'not-an-email' })).toThrow(BadRequestException);
    expect(() => cleanItemFields({ noticeDays: -1 })).toThrow(BadRequestException);
    // Fields not on the list (status, userId, fileKey…) are never taken from a request.
    expect(cleanItemFields({ status: 'active', userId: 'x', fileKey: 'users/other/file.pdf' })).toEqual({});
  });

  it('reminder days: 1–8 values between 0 and 365, sorted', () => {
    expect(cleanOffsets([7, 30, '90', 7])).toEqual([90, 30, 7]);
    expect(() => cleanOffsets([])).toThrow();
    expect(() => cleanOffsets([1, 2, 3, 4, 5, 6, 7, 8, 9])).toThrow();
    expect(cleanOffsets([400, 5])).toEqual([5]);
  });

  it('settings: time zone checked, monthly report is Pro', () => {
    expect(cleanSettingsPatch({ timezone: 'Africa/Nairobi', reminderHour: 9 }, 'basic')).toEqual({ timezone: 'Africa/Nairobi', reminderHour: 9 });
    expect(() => cleanSettingsPatch({ timezone: 'Mars/Base' }, 'basic')).toThrow();
    expect(() => cleanSettingsPatch({ monthlyReport: true }, 'basic')).toThrow();
    expect(cleanSettingsPatch({ monthlyReport: true }, 'pro')).toEqual({ monthlyReport: true });
    expect(readSettings({ timezone: 'nope', reminderHour: 99, reminderMinute: 7 })).toMatchObject({ timezone: 'UTC', reminderHour: 8, reminderMinute: 0, reminderOffsets: [90, 60, 30, 7, 0] });
    expect(cleanSettingsPatch({ reminderHour: 8, reminderMinute: 45 }, 'basic')).toEqual({ reminderHour: 8, reminderMinute: 45 });
    expect(() => cleanSettingsPatch({ reminderMinute: 20 }, 'basic')).toThrow();
  });

  it('plan limits', () => {
    expect(limitsFor('basic')).toEqual({ documents: 100, importsPerMonth: 500, storageBytes: 2 * 1024 ** 3 });
    expect(limitsFor('pro').documents).toBe(1000);
    expect(limitsFor(undefined).documents).toBe(100);
  });

  it('CSV export cannot run formulas in a spreadsheet', () => {
    expect(csvCell('=HYPERLINK("http://evil")')).toBe('"\'=HYPERLINK(""http://evil"")"');
    expect(csvCell('+1')).toBe('"\'+1"');
    expect(csvCell('Normal, text')).toBe('"Normal, text"');
    expect(toCsv([['a', 'b']])).toBe('﻿"a","b"\r\n');
  });
});
