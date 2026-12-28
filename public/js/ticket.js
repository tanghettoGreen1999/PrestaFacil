/**
 * High-DPI Canvas PNG Payment Ticket Generator + Unified WhatsApp Sharing
 */

import { money, buildWaUrl, getPeruDate, getPeruTime, haptic } from './utils.js';

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

export async function generateTicketPNG({
  companyName = 'Prestafácil',
  clientName = 'Cliente',
  dni = '',
  amount = 0,
  method = 'Efectivo',
  remaining = 0,
  paidQuotas = 0,
  totalQuotas = 24,
  receiptId = '',
  collectorName = '',
  dateStr = getPeruDate(),
  timeStr = getPeruTime(),
  isOffline = false,
}) {
  const W = 720;
  const H = 900;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  // Background canvas
  ctx.fillStyle = '#09090B';
  ctx.fillRect(0, 0, W, H);

  // Outer receipt card
  drawRoundedRect(ctx, 32, 32, W - 64, H - 64, 36);
  ctx.fillStyle = '#121214';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Top emerald accent bar
  ctx.save();
  drawRoundedRect(ctx, 32, 32, W - 64, 180, 36);
  ctx.clip();
  const grad = ctx.createLinearGradient(32, 32, W - 32, 212);
  grad.addColorStop(0, '#10B981');
  grad.addColorStop(1, '#047857');
  ctx.fillStyle = grad;
  ctx.fillRect(32, 32, W - 64, 180);
  ctx.restore();

  // Brand + Receipt header
  ctx.fillStyle = '#FFFFFF';
  ctx.font = '800 34px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
  ctx.fillText(String(companyName).slice(0, 26).toUpperCase(), 68, 102);

  ctx.fillStyle = 'rgba(255,255,255,0.88)';
  ctx.font = '600 18px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
  ctx.fillText('COMPROBANTE OFICIAL DE PAGO', 68, 136);

  ctx.fillStyle = 'rgba(255,255,255,0.75)';
  ctx.font = '600 16px ui-monospace, Menlo, monospace';
  const codeText = isOffline ? 'PENDIENTE SYNC OFFLINE' : `RECIBO #${String(receiptId || '').slice(-8).toUpperCase()}`;
  ctx.fillText(codeText, 68, 174);

  // Big Amount Block
  ctx.fillStyle = '#94A3B8';
  ctx.font = '700 17px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
  ctx.fillText('MONTO RECIBIDO', 68, 266);

  ctx.fillStyle = '#34D399';
  ctx.font = '900 68px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
  ctx.fillText(money(amount), 68, 344);

  // Payment method badge
  const badgeW = 180;
  drawRoundedRect(ctx, 68, 368, badgeW, 44, 22);
  ctx.fillStyle = 'rgba(16, 185, 129, 0.18)';
  ctx.fill();
  ctx.fillStyle = '#6EE7B7';
  ctx.font = '800 19px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
  ctx.fillText(`Medio: ${method}`, 88, 397);

  // Dashed divider
  ctx.strokeStyle = 'rgba(255,255,255,0.14)';
  ctx.setLineDash([8, 8]);
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(68, 448);
  ctx.lineTo(W - 68, 448);
  ctx.stroke();
  ctx.setLineDash([]);

  // Rows helper
  const drawRow = (label, value, y, valColor = '#F8FAFC') => {
    ctx.fillStyle = '#94A3B8';
    ctx.font = '600 19px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
    ctx.fillText(label, 68, y);

    ctx.fillStyle = valColor;
    ctx.font = '800 22px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(String(value).slice(0, 30), W - 68, y);
    ctx.textAlign = 'left';
  };

  drawRow('Cliente', clientName, 504);
  drawRow('DNI', dni || '—', 554);
  drawRow('Cuotas pagadas', `${Math.min(totalQuotas, paidQuotas)} / ${totalQuotas}`, 604, '#34D399');
  drawRow('Saldo restante', money(remaining), 654, remaining <= 0.01 ? '#34D399' : '#F8FAFC');
  drawRow('Fecha y hora', `${dateStr} · ${timeStr}`, 704);
  drawRow('Cobrador', collectorName || 'Equipo de campo', 754);

  // Progress bar inside receipt
  const pct = Math.min(1, Math.max(0, paidQuotas / Math.max(1, totalQuotas)));
  drawRoundedRect(ctx, 68, 788, W - 136, 14, 7);
  ctx.fillStyle = 'rgba(255,255,255,0.10)';
  ctx.fill();
  if (pct > 0) {
    drawRoundedRect(ctx, 68, 788, Math.max(18, (W - 136) * pct), 14, 7);
    ctx.fillStyle = '#10B981';
    ctx.fill();
  }

  ctx.fillStyle = '#64748B';
  ctx.font = '600 15px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Gracias por su puntualidad • Prestafácil SaaS', W / 2, 840);
  ctx.textAlign = 'left';

  const dataUrl = canvas.toDataURL('image/png');
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return { dataUrl, blob };
}

export function buildReceiptMessage({ companyName, clientName, amount, method, remaining, paidQuotas }) {
  return (
    `*${companyName || 'Prestafácil'} — Comprobante de Pago*\n` +
    `Hola ${clientName}, confirmamos tu pago:\n` +
    `• Monto: *${money(amount)}* (${method})\n` +
    `• Avance: *${Math.min(24, paidQuotas)}/24 cuotas*\n` +
    `• Saldo restante: *${money(remaining)}*\n` +
    `¡Gracias por tu puntualidad!`
  );
}

/**
 * Unified WhatsApp Send:
 * On mobile supporting Web Share Level 2 with files, opens native share sheet with PNG image + text;
 * Otherwise falls back directly to WhatsApp deep link (wa.me).
 */
export async function shareTicketUnified({
  blob,
  phone,
  companyName,
  clientName,
  amount,
  method,
  remaining,
  paidQuotas,
}) {
  const text = buildReceiptMessage({ companyName, clientName, amount, method, remaining, paidQuotas });
  haptic(14);

  if (blob && navigator.canShare && navigator.share) {
    try {
      const file = new File([blob], `ticket-${Date.now()}.png`, { type: 'image/png' });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: `Comprobante ${companyName}`,
          text,
          files: [file],
        });
        return 'shared';
      }
    } catch (err) {
      if (err?.name === 'AbortError') return 'cancelled';
    }
  }

  window.open(buildWaUrl(phone, text), '_blank', 'noopener,noreferrer');
  return 'wa_link';
}
