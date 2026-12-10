'use strict';

const LOGO_URL = process.env.EMAIL_LOGO_URL || 'https://strixstore.com/images/logos/strix.png';
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
function layout(title, content) {
  const logo = LOGO_URL
    ? `<img src="${escapeHtml(LOGO_URL)}" alt="STRIX" style="display:block;max-width:150px;max-height:55px;object-fit:contain">`
    : '<strong style="font-size:26px;letter-spacing:2px;color:#fff">STRI<span style="color:#c6ff00">X</span></strong>';
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"></head><body style="margin:0;background:#090b09;color:#f4f6f1;font-family:Arial,sans-serif;padding:32px 12px"><div style="max-width:560px;margin:auto;background:#111511;border:1px solid #293029;border-radius:16px;overflow:hidden"><div style="padding:28px">${logo}</div><div style="height:3px;background:#c6ff00"></div><main style="padding:28px"><h1 style="font-size:23px;margin:0 0 18px">${escapeHtml(title)}</h1>${content}<p style="margin-top:28px;font-weight:bold">STRIX Store</p></main></div></body></html>`;
}
const line = (label, value) => `<p style="margin:8px 0;color:#bbc4b6">${escapeHtml(label)}: <strong style="color:#fff">${escapeHtml(value || '—')}</strong></p>`;
const codeBox = value => `<div style="background:#090c09;border:1px solid #2b3429;border-radius:12px;padding:20px;text-align:center;font-size:30px;letter-spacing:7px;font-weight:bold;color:#c6ff00">${escapeHtml(value)}</div>`;
function buildEmail(type, data = {}) {
  const name = escapeHtml(data.nombre || data.name || 'cliente');
  let subject = 'Notificación de STRIX Store';
  let content = `<p style="color:#b8c0b4;line-height:1.6">Hola ${name}, tienes una nueva notificación de STRIX Store.</p>`;
  if (type === 'verification') {
    subject = 'Tu código de verificación STRIX';
    content = `<p style="color:#b8c0b4">Usa este código para verificar tu correo:</p>${codeBox(data.code || data.codigo)}<p style="color:#b8c0b4">Caduca en 10 minutos.</p>`;
  } else if (type === 'freefire') {
    subject = data.subject || 'Tu recarga de Free Fire STRIX';
    content = `<p style="color:#b8c0b4">Hola ${name}, los datos de tu recarga están listos.</p>${line('Pedido', data.orderId)}${line('UID', data.uid || data.uidFreeFire)}${line('Jugador', data.playerName)}${line('Paquete', data.package || data.packageType)}${line('Detalle / código', data.code || data.deliveryCode)}`;
  } else if (type === 'giftcard') {
    subject = data.subject || 'Tu Gift Card STRIX';
    content = `<p style="color:#b8c0b4">Hola ${name}, aquí tienes los datos de tu Gift Card.</p>${line('Pedido', data.orderId)}${line('Producto', data.product || data.productName)}${line('Código', data.code || data.deliveryCode)}${line('Instrucciones', data.instructions)}`;
  } else if (type === 'subscription') {
    subject = data.subject || 'Tu suscripción STRIX está lista';
    content = `<p style="color:#b8c0b4">Hola ${name}, aquí tienes los datos de tu suscripción.</p>${line('Pedido', data.orderId)}${line('Servicio', data.product || data.productName)}${line('Usuario', data.username || data.emailAccount)}${line('Contraseña / código', data.password || data.code)}${line('Duración', data.duration)}${line('Instrucciones', data.instructions)}`;
  } else if (type === 'generic') {
    subject = data.subject || 'Información de tu pedido STRIX';
    content = `<p style="color:#b8c0b4;line-height:1.7">Hola ${name},</p><div style="color:#f4f6f1;line-height:1.7;white-space:pre-wrap">${escapeHtml(data.message || data.content || 'Tu pedido ha sido actualizado.')}</div>${line('Pedido', data.orderId)}`;
  }
  return { subject, html: layout(data.title || subject, content) };
}
module.exports = { buildEmail, escapeHtml, layout, line, codeBox };
