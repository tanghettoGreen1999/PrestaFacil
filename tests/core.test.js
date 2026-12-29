import { describe, it, expect } from 'vitest';
import {
  isValidDateStr,
  isValidTimeStr,
  roundMoney,
  isValidCoord,
  csvEscape,
  escapeSqlLike,
  resolveCorsHeaders,
} from '../worker/lib/http.js';
import {
  hashPassword,
  verifyPassword,
  timingSafeEqualStr,
  MAX_PASSWORD_LENGTH,
} from '../worker/lib/crypto.js';
import { generate24Schedule as workerSchedule, computeLoanOverdueInfo, getPeruDateStr as workerPeruDate } from '../worker/lib/db.js';
import { parseBackupPayload } from '../worker/lib/importer.js';
import {
  computeLoanMetrics,
  getStartOfWeekStr,
  generate24Schedule as feSchedule,
} from '../src/lib/peru-dates.js';
import { safeImageSrc, isValidCoord as feValidCoord, csvEscape as feCsvEscape, money, DEFAULT_SVG_AVATAR } from '../src/lib/utils.js';

describe('Backend HTTP & Security Validators', () => {
  it('rejects impossible calendar dates and invalid times', () => {
    expect(isValidDateStr('2026-02-28')).toBe(true);
    expect(isValidDateStr('2026-02-31')).toBe(false);
    expect(isValidDateStr('2026-99-99')).toBe(false);
    expect(isValidTimeStr('07:30')).toBe(true);
    expect(isValidTimeStr('23:59')).toBe(true);
    expect(isValidTimeStr('99:99')).toBe(false);
    expect(isValidTimeStr('24:00')).toBe(false);
  });

  it('handles IEEE-754 rounding and rejects null/empty money values', () => {
    expect(roundMoney(1.005)).toBe(1.01);
    expect(Number.isNaN(roundMoney(null))).toBe(true);
    expect(Number.isNaN(roundMoney(''))).toBe(true);
    expect(roundMoney(0)).toBe(0);
  });

  it('rejects Null Island (0,0) and null/empty coordinates', () => {
    expect(isValidCoord(null, null)).toBe(false);
    expect(isValidCoord('', '')).toBe(false);
    expect(isValidCoord(0, 0)).toBe(false);
    expect(isValidCoord(-12.0464, -77.0428)).toBe(true);
    expect(feValidCoord(null, -77)).toBe(false);
    expect(feValidCoord(0, 0)).toBe(false);
    expect(feValidCoord(-12.0464, -77.0428)).toBe(true);
  });

  it('neutralizes CSV formula injection in backend and frontend', () => {
    expect(csvEscape('=CMD|"/C calc"!A0')).toBe(`"'=CMD|""/C calc""!A0"`);
    expect(csvEscape('+1+1')).toBe("'+1+1");
    expect(csvEscape('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(feCsvEscape('=HYPERLINK("http://evil")')).toBe(`"'=HYPERLINK(""http://evil"")"`);
  });

  it('escapes SQL LIKE wildcards', () => {
    expect(escapeSqlLike('admin_1%test')).toBe('admin\\_1\\%test');
  });

  it('restricts CORS origin reflection to allowlist', () => {
    const evilReq = new Request('https://app.prestafacil.pe/api/auth/me', {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(resolveCorsHeaders(evilReq, {})).toEqual({});

    const capReq = new Request('https://app.prestafacil.pe/api/auth/me', {
      headers: { Origin: 'capacitor://localhost' },
    });
    expect(resolveCorsHeaders(capReq, {})['Access-Control-Allow-Origin']).toBe('capacitor://localhost');
  });
});

describe('Backend Crypto Hardening', () => {
  it('verifies PBKDF2 hashes and enforces max password length', async () => {
    const h = await hashPassword('ClaveSegura123');
    expect(await verifyPassword('ClaveSegura123', h)).toBe(true);
    expect(await verifyPassword('otra', h)).toBe(false);
    const huge = 'a'.repeat(MAX_PASSWORD_LENGTH + 1);
    expect(await verifyPassword(huge, h)).toBe(false);
    await expect(hashPassword(huge)).rejects.toThrow();
  });

  it('compares secrets in constant time', async () => {
    expect(await timingSafeEqualStr('secret-1', 'secret-1')).toBe(true);
    expect(await timingSafeEqualStr('secret-1', 'secret-2')).toBe(false);
  });
});

describe('24-Day Schedule & Ghost-Balance Rounding Fix', () => {
  it('generates 24 non-Sunday collection dates consistently across backend & frontend', () => {
    const bSched = workerSchedule('2026-12-28');
    const fSched = feSchedule('2026-12-28');
    expect(bSched).toHaveLength(24);
    expect(fSched).toEqual(bSched);
    for (const d of bSched) {
      expect(new Date(`${d}T12:00:00Z`).getUTCDay()).not.toBe(0);
    }
  });

  it('reconciles 24 * 4.79 = 114.96 vs total 115.00 without ghost balance', () => {
    const loan = {
      status: 'activo',
      principal: 100,
      interest: 15,
      total: 115,
      dailyQuota: 4.79,
      paidAmount: 114.96,
      startDate: '2026-11-01',
    };
    const m = computeLoanMetrics(loan, '2026-12-29');
    expect(m.remaining).toBe(0);
    expect(m.paidQuotasFull).toBe(24);
    expect(m.isDueToday).toBe(false);

    const bInfo = computeLoanOverdueInfo(
      { status: 'activo', total: 115, daily_quota: 4.79, paid_amount: 114.96, schedule_json: JSON.stringify(feSchedule('2026-11-01')) },
      '2026-12-29'
    );
    expect(bInfo.isOverdue).toBe(false);
  });

  it('computes start of week cleanly (fixes CSV/PDF crash)', () => {
    // 2026-12-29 is Tuesday -> Monday is 2026-12-28
    expect(getStartOfWeekStr('2026-12-29')).toBe('2026-12-28');
  });

  it('uses Peru UTC-5 date consistently', () => {
    // 2026-12-30T01:30:00Z is 2026-12-29 20:30 in Peru (UTC-5)
    const ts = Date.parse('2026-12-30T01:30:00Z');
    expect(workerPeruDate(ts)).toBe('2026-12-29');
  });
});

describe('Importer Financial & Data Integrity Fixes', () => {
  it('preserves 0% interest and fixes NaN/0 total dailyQuota fallback', async () => {
    const parsed = await parseBackupPayload({
      clients: [
        { id: 'c1', firstName: 'Ana', lastName: 'Lopez', dni: '12345678', notes: '', photoProfile: 'data:image/jpeg;base64,' + 'A'.repeat(600) },
      ],
      loans: [
        { id: 'l1', clientId: 'c1', principal: 240, interest: 0, startDate: '2026-12-01' },
        { id: 'l2', clientId: 'c1', principal: 100, interest: 20, total: -5, dailyQuota: 0, startDate: '2026-12-01' },
      ],
      payments: [
        { id: 'p1', loanId: 'l1', clientId: 'c1', amount: 10, paidDate: '2026-12-02', paidTime: '99:99' },
      ],
    });
    expect(parsed.clients[0].notes).toContain('[Pendiente subir fotos a R2]');
    expect(parsed.loans[0].interest).toBe(0);
    expect(parsed.loans[0].total).toBe(240);
    expect(parsed.loans[0].dailyQuota).toBe(10);
    expect(parsed.loans[1].total).toBe(120);
    expect(parsed.loans[1].dailyQuota).toBe(5);
    expect(parsed.payments[0].paidTime).toBe('12:00');
  });
});

describe('Frontend XSS & Formatting Guards', () => {
  it('blocks SVG data URLs, quotes, and javascript: in safeImageSrc', () => {
    expect(safeImageSrc('data:image/svg+xml,<svg onload=alert(1)>')).toBe(DEFAULT_SVG_AVATAR);
    expect(safeImageSrc('https://evil.com/" onerror="alert(1)')).toBe(DEFAULT_SVG_AVATAR);
    expect(safeImageSrc('javascript:alert(1)')).toBe(DEFAULT_SVG_AVATAR);
    expect(safeImageSrc('/api/app/media/med_123')).toBe('/api/app/media/med_123');
  });

  it('formats Peruvian currency safely without NaN', () => {
    expect(money('invalid')).toContain('0.00');
    expect(money(1250.5)).toMatch(/^S\/\s1[.,\s]?250[.,]50$/);
  });
});
