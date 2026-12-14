// E-postklient (IMAP) for medlem@kaupangprosjektet.no – bak samme innlogging som resten av registeret.
// Miljøvariabler (Vercel): IMAP_PASS (eller SMTP_PASS), valgfritt IMAP_HOST, IMAP_PORT, IMAP_USER.
const { isAuthed, readBody, send, sendMails } = require('./_lib');

function cfg() {
  const user = process.env.IMAP_USER || process.env.SMTP_USER || 'medlem@kaupangprosjektet.no';
  const pass = process.env.IMAP_PASS || process.env.SMTP_PASS || '';
  return { host: process.env.IMAP_HOST || 'mail.kaupangprosjektet.no', port: Number(process.env.IMAP_PORT || 993), secure: true, auth: { user, pass }, logger: false };
}
const addr = a => (a && a.value ? a.value.map(v => v.name ? `${v.name} <${v.address}>` : v.address).join(', ') : '');

module.exports = async (req, res) => {
  if (!isAuthed(req)) return send(res, 401, { error: 'Ikke innlogget' });
  if (req.method !== 'POST') return send(res, 405, { error: 'Bruk POST' });
  const c = cfg();
  if (!c.auth.pass) return send(res, 200, { setup: true, error: 'E-postpassord mangler. Legg inn IMAP_PASS (passordet til ' + c.auth.user + ') i Vercel → Settings → Environment Variables, og deploy på nytt.' });
  const b = await readBody(req);
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow(c);
  try {
    if (b.action === 'send') {
      if (!b.to || !b.subject) return send(res, 400, { error: 'Mottaker og emne må fylles ut' });
      const r = await sendMails([{ to: b.to, subject: b.subject, text: b.text || '', inReplyTo: b.inReplyTo || undefined, references: b.inReplyTo || undefined, replyTo: c.auth.user }]);
      return send(res, r[0].ok ? 200 : 500, r[0].ok ? { ok: true } : { error: r[0].error });
    }
    await client.connect();
    if (b.action === 'folders') {
      const list = await client.list();
      return send(res, 200, { folders: list.map(f => ({ path: f.path, name: f.name, special: f.specialUse || '' })) });
    }
    const folder = String(b.folder || 'INBOX');
    const lock = await client.getMailboxLock(folder);
    try {
      if (b.action === 'list') {
        const total = client.mailbox.exists, pageSize = 30, page = Math.max(1, Number(b.page) || 1);
        const q = String(b.q || '').trim();
        let seqs;
        if (q) {
          const found = await client.search({ or: [{ subject: q }, { from: q }, { body: q }] }, { uid: false });
          seqs = found.sort((x, y) => y - x).slice((page - 1) * pageSize, page * pageSize);
        } else {
          const hi = total - (page - 1) * pageSize, lo = Math.max(1, hi - pageSize + 1);
          seqs = hi < 1 ? [] : Array.from({ length: hi - lo + 1 }, (_, i) => hi - i);
        }
        const msgs = [];
        if (seqs.length) for await (const m of client.fetch(seqs.join(','), { uid: true, flags: true, envelope: true, internalDate: true })) {
          const f = (m.envelope.from || [])[0] || {};
          msgs.push({ uid: m.uid, subject: m.envelope.subject || '(uten emne)', from: f.name ? `${f.name} <${f.address}>` : (f.address || ''), date: m.internalDate, unread: !m.flags.has('\\Seen'), answered: m.flags.has('\\Answered') });
        }
        msgs.sort((x, y) => new Date(y.date) - new Date(x.date));
        return send(res, 200, { total, page, pageSize, msgs });
      }
      if (b.action === 'read') {
        const { simpleParser } = require('mailparser');
        const m = await client.fetchOne(String(b.uid), { source: true, flags: true }, { uid: true });
        if (!m) return send(res, 404, { error: 'Meldingen finnes ikke' });
        const p = await simpleParser(m.source);
        if (!m.flags.has('\\Seen')) await client.messageFlagsAdd(String(b.uid), ['\\Seen'], { uid: true });
        let html = p.html || '';
        (p.attachments || []).forEach(a => { if (a.cid && a.content && html) html = html.split('cid:' + a.cid).join(`data:${a.contentType};base64,${a.content.toString('base64')}`); });
        return send(res, 200, {
          uid: b.uid, messageId: p.messageId || '', subject: p.subject || '(uten emne)', from: addr(p.from), replyTo: addr(p.replyTo) || addr(p.from), to: addr(p.to), cc: addr(p.cc), date: p.date,
          text: p.text || '', html: html.length > 400000 ? '' : html,
          attachments: (p.attachments || []).filter(a => !a.related).map(a => ({ name: a.filename || 'vedlegg', size: a.size, type: a.contentType })),
        });
      }
      if (b.action === 'delete') {
        const trash = (await client.list()).find(f => f.specialUse === '\\Trash');
        if (trash && trash.path !== folder) await client.messageMove(String(b.uid), trash.path, { uid: true });
        else await client.messageDelete(String(b.uid), { uid: true });
        return send(res, 200, { ok: true });
      }
      if (b.action === 'unread') { await client.messageFlagsRemove(String(b.uid), ['\\Seen'], { uid: true }); return send(res, 200, { ok: true }); }
      if (b.action === 'attachment') {
        const { simpleParser } = require('mailparser');
        const m = await client.fetchOne(String(b.uid), { source: true }, { uid: true });
        const p = await simpleParser(m.source);
        const a = (p.attachments || []).filter(x => !x.related)[Number(b.index)];
        if (!a) return send(res, 404, { error: 'Vedlegget finnes ikke' });
        if (a.size > 3.5e6) return send(res, 413, { error: 'Vedlegget er for stort (maks ca. 3,5 MB her)' });
        return send(res, 200, { name: a.filename || 'vedlegg', type: a.contentType, data: a.content.toString('base64') });
      }
      return send(res, 400, { error: 'Ukjent handling' });
    } finally { lock.release(); }
  } catch (e) {
    const msg = String(e.message || e);
    const hint = /auth|login|credential|invalid/i.test(msg) ? ' – sjekk IMAP_PASS (passordet til e-postkontoen).' : /ENOTFOUND|ECONN|ETIMEDOUT/i.test(msg) ? ' – kunne ikke nå e-postserveren (IMAP_HOST).' : '';
    send(res, 500, { error: 'E-post: ' + msg + hint });
  } finally { try { await client.logout(); } catch {} }
};
