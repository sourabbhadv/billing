'use strict';
/* Lazy Billing desktop WhatsApp sender (opt-in, Pro, non-owner only).
 * Separate from the owner's Google Cloud sender: never touches the Supabase
 * `outbox` / `sender_beat` / `wa_link` tables.
 * Cross-device queue: the same signed-in ID on phone queues bills into
 * Supabase `desktop_outbox`; this desktop claims them (desktop_claim RPC,
 * lease + fencing token), sends from its own QR-linked WhatsApp number and
 * acks/fails back. Heartbeat goes to `desktop_sender_beat` so the phone can
 * show whether the desktop sender is online. Local test queue still works.
 * Transport: Baileys linked-device session held in userData/wa-auth.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const today = () => new Date().toISOString().slice(0, 10);
/* Exact owner only: this one email uses the Google Cloud sender.
   Every other signed-in email (incl. similar-looking ones) is non-owner
   and gets the desktop QR sender. Never prefix/substring match. */
/* Owner transfer in progress (2026-12-19): BOTH the old and new master IDs
   are treated as owner here so the desktop sender can never double-send
   against the Google Cloud sender during the flip. */
const OWNER_EMAILS = ['chandwanisourabh@gmail.com', 'ashirwadtilesgondia@gmail.com'];
const isOwnerEmail = (e) => OWNER_EMAILS.includes(String(e || '').trim().toLowerCase());
/* Indian numbers: 10-digit mobile (6-9...) gets 91; 0/091 prefixes dropped.
   Already-international numbers (91+10 or other country) stay as-is. */
const normalizePhone = (v) => {
  let d = String(v || '').replace(/\D/g, '');
  if (/^0?91[6-9]\d{9}$/.test(d)) d = d.replace(/^0/, '');
  else if (/^0[6-9]\d{9}$/.test(d)) d = '91' + d.slice(1);
  else if (/^[6-9]\d{9}$/.test(d)) d = '91' + d;
  return d;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/* Supabase publishable (public) key — same one the web app ships. Row access
   is enforced by RLS (owner = auth.uid()) with the user's access token. */
const SUPA_URL = process.env.LAZY_SUPA_URL || 'https://bdyirqnmorubgnoeakms.supabase.co';
const SUPA_KEY = 'sb_publishable_bNh96eT7PkEFSMHyWCxaKw_Q0E9q3Ya';

function createEngine(opts) {
  const dir = opts.dir;
  fs.mkdirSync(dir, { recursive: true });
  const qFile = path.join(dir, 'wa-queue.json');
  const sFile = path.join(dir, 'wa-settings.json');
  let settings = { consent: false, paused: true, dailyCap: 100, minDelaySec: 20, maxDelaySec: 60, typing: true, autoStart: true, linkedAccount: '' };
  let store = { items: [], sentLedger: {}, sentToday: { date: today(), count: 0 } };
  try { settings = { ...settings, ...JSON.parse(fs.readFileSync(sFile, 'utf8')) }; } catch {}
  try { store = { ...store, ...JSON.parse(fs.readFileSync(qFile, 'utf8')) }; } catch {}
  // Crash safety: in-flight at shutdown => uncertain, never auto-retried.
  let changed = false;
  for (const it of store.items) if (it.status === 'sending') { it.status = 'uncertain'; changed = true; }
  const save = () => { fs.writeFileSync(qFile, JSON.stringify(store, null, 2)); fs.writeFileSync(sFile, JSON.stringify(settings, null, 2)); };
  if (changed) save();

  const engine = {
    settings, store,
    plan: { owner: false, pro: false, signedIn: false, email: '' },
    status: 'disconnected', // disconnected|connecting|qr|connected|logged_out|unavailable|disabled_owner|locked
    qrDataUrl: null, phone: null, lastError: null,
    transport: opts.transport || null,
    onChange: opts.onChange || (() => {}),
    _processing: false, _timer: null, _autoStarting: false, _autoFailedAt: 0,
    cloud: { accessToken: '', userId: '', lastBeatAt: 0, lastClaimAt: 0, lastError: null },
    deviceId: (() => {
      const f = path.join(dir, 'wa-device.json');
      try { const d = JSON.parse(fs.readFileSync(f, 'utf8')); if (d.id) return d.id; } catch {}
      const id = 'desktop-' + crypto.randomUUID();
      try { fs.writeFileSync(f, JSON.stringify({ id })); } catch {}
      return id;
    })(),
    setCloud(c) {
      c = c || {};
      const changed = this.cloud.accessToken !== (c.accessToken || '');
      this.cloud.accessToken = c.accessToken || '';
      this.cloud.userId = c.userId || '';
      if (changed) { this.kick(); this.maybeAutoStart(); }
    },
    async _sb(pathname, body, extraHeaders) {
      const res = await fetch(SUPA_URL + pathname, {
        method: 'POST',
        headers: {
          apikey: SUPA_KEY, Authorization: 'Bearer ' + this.cloud.accessToken,
          'Content-Type': 'application/json', ...(extraHeaders || {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      let data = null; try { data = text ? JSON.parse(text) : null; } catch {}
      if (!res.ok) throw new Error('Supabase ' + res.status + ': '
        + String((data && (data.message || data.hint)) || text).slice(0, 200));
      return data;
    },
    /* Temporary transaction photos live in the public `promo` bucket under
       txd/ only until this desktop sends them. Delete right after a
       successful send (or terminal failure) so Supabase storage does not
       accumulate every bill photo. Best-effort: never fails the send. */
    async _deleteTempMedia(item) {
      try {
        const m = String((item && item.media_url) || '')
          .match(/\/storage\/v1\/object\/public\/promo\/(txd\/[^?#]+)/);
        if (!m) return false;
        const res = await fetch(SUPA_URL + '/storage/v1/object/promo', {
          method: 'DELETE',
          headers: {
            apikey: SUPA_KEY,
            Authorization: 'Bearer ' + (this.cloud.accessToken || SUPA_KEY),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prefixes: [decodeURIComponent(m[1])] }),
          signal: AbortSignal.timeout(10000),
        });
        return res.ok;
      } catch { return false; }
    },
    async _heartbeat() {
      if (!this.cloud.accessToken || !this.cloud.userId) return;
      if (Date.now() - this.cloud.lastBeatAt < 20000) return;
      this.cloud.lastBeatAt = Date.now();
      try {
        await this._sb('/rest/v1/desktop_sender_beat?on_conflict=owner,device', {
          owner: this.cloud.userId, device: this.deviceId,
          seen: new Date().toISOString(), wa_status: this.status,
          wa_phone: this.phone || null, paused: !!settings.paused,
        }, { Prefer: 'resolution=merge-duplicates' });
      } catch (e) { this.cloud.lastError = String(e && e.message || e); }
    },
    /* Claim one cross-device row queued from phone/desktop of the same ID. */
    async _claimCloud() {
      if (!this.cloud.accessToken || !this.cloud.userId) return null;
      await this._heartbeat();
      try {
        const rows = await this._sb('/rest/v1/rpc/desktop_claim',
          { p_device: this.deviceId, p_limit: 1 });
        this.cloud.lastClaimAt = Date.now();
        this.cloud.lastError = null;
        return Array.isArray(rows) && rows.length ? rows[0] : null;
      } catch (e) {
        this.cloud.lastError = String(e && e.message || e);
        return null;
      }
    },

    allowed() { return this.plan.signedIn && this.plan.pro && !this.plan.owner; },
    setPlan(p) {
      p = p || {};
      /* Owner is derived here from the exact signed-in email, never from a
         stale boolean: account switch / sign-out clears it immediately. */
      const email = String(p.email || '').trim().toLowerCase();
      const prevEmail = this.plan.email || '';
      this.plan = { owner: isOwnerEmail(email), pro: !!p.pro, signedIn: !!p.signedIn && !!email, email };
      if (this.plan.owner && this.status !== 'connected') this.status = 'disabled_owner';
      else if (!this.plan.owner && this.status === 'disabled_owner') this.status = 'disconnected';
      /* Account switch / sign-out: drop the live socket (session kept) so
         one account's WhatsApp never sends under another account. The
         next poll re-evaluates auto-start for the new account only. */
      if (prevEmail && prevEmail !== email
          && ['connected', 'connecting', 'qr'].includes(this.status)) {
        const t = this.transport;
        this.status = this.plan.owner ? 'disabled_owner' : 'disconnected';
        this.phone = null; this.qrDataUrl = null;
        if (t) Promise.resolve(t.disconnect(false)).catch(() => {});
        this.emit(); return;
      }
      this.emit(); this.kick(); this.maybeAutoStart();
    },
    hasSavedSession() {
      try {
        if (this.transport && this.transport.hasSavedSession) return !!this.transport.hasSavedSession();
      } catch { return false; }
      return false;
    },
    /* Auto-start on app launch / login restore: a previously QR-linked
       session reconnects in the background, no Help > Connect click.
       Respects explicit Disconnect (autoStart=false), Pause, consent off,
       logged-out session, owner cloud account, and account binding. */
    maybeAutoStart() {
      if (this._autoStarting) return false;
      if (!this.allowed() || !settings.consent || settings.paused) return false;
      if (settings.autoStart === false) return false;
      if (this.status !== 'disconnected') return false;
      if (!this.transport || !this.hasSavedSession()) return false;
      const bound = String(settings.linkedAccount || '').trim().toLowerCase();
      if (bound && bound !== this.plan.email) return false;
      if (Date.now() - this._autoFailedAt < 60000) return false; // failed attempt: don't hammer every poll
      if (!bound && this.plan.email) { settings.linkedAccount = this.plan.email; save(); }
      this._autoStarting = true;
      Promise.resolve(this.connect({ auto: true }))
        .then((r) => { if (r && r.ok === false) this._autoFailedAt = Date.now(); })
        .catch(() => { this._autoFailedAt = Date.now(); })
        .finally(() => { this._autoStarting = false; });
      return true;
    },
    emit() { this.onChange(this.snapshot()); },
    snapshot() {
      if (store.sentToday.date !== today()) store.sentToday = { date: today(), count: 0 };
      return {
        status: this.status,
        phone: this.phone, qrDataUrl: this.qrDataUrl, lastError: this.lastError,
        settings, plan: this.plan,
        sentToday: store.sentToday.count,
        cloud: { linked: !!this.cloud.accessToken, lastError: this.cloud.lastError },
        items: store.items.slice(-100).reverse(),
        counts: store.items.reduce((a, i) => ((a[i.status] = (a[i.status] || 0) + 1), a), {}),
      };
    },
    updateSettings(patch) {
      settings = { ...settings, ...patch };
      settings.dailyCap = Math.max(1, Math.min(500, settings.dailyCap | 0 || 100));
      settings.minDelaySec = Math.max(5, settings.minDelaySec | 0 || 20);
      settings.maxDelaySec = Math.max(settings.minDelaySec, settings.maxDelaySec | 0 || 60);
      save(); this.emit(); this.kick(); this.maybeAutoStart();
    },
    enqueue(input) {
      const phone = normalizePhone(input.phone);
      const message = String(input.message || '');
      if (phone.length < 10 || !message) return { ok: false, error: 'phone/message required' };
      const cid = input.client_msg_id || ('local:' + crypto.createHash('sha256')
        .update(phone + '|' + (input.kind || 'msg') + '|' + message + '|' + Math.floor(Date.now() / 60000)).digest('hex').slice(0, 24));
      if (store.sentLedger[cid] || store.items.some((i) => i.client_msg_id === cid)) {
        return { ok: true, duplicate: true, client_msg_id: cid };
      }
      const item = { client_msg_id: cid, phone, party_name: input.party_name || '', message,
        kind: input.kind || 'msg', media_url: input.media_url || null,
        status: 'pending', attempts: 0, created_at: new Date().toISOString(),
        sent_at: null, error: null, wa_msg_id: null };
      store.items.push(item); save(); this.emit(); this.kick();
      return { ok: true, duplicate: false, client_msg_id: cid };
    },
    act(cid, action) {
      const it = store.items.find((i) => i.client_msg_id === cid);
      if (!it) return { ok: false };
      if (action === 'cancel' && it.status === 'pending') it.status = 'cancelled';
      if (action === 'retry' && (it.status === 'failed' || it.status === 'uncertain')) { it.status = 'pending'; it.error = null; }
      if (action === 'markSent' && it.status === 'uncertain') { it.status = 'sent'; it.sent_at = new Date().toISOString(); store.sentLedger[cid] = 'manual'; }
      save(); this.emit(); this.kick();
      return { ok: true };
    },
    async connect(opts) {
      const auto = !!(opts && opts.auto);
      if (['connected', 'connecting', 'qr'].includes(this.status)) return { ok: true, already: true };
      if (this.plan.owner) { this.status = 'disabled_owner'; this.emit(); return { ok: false, error: 'Owner account uses the Google Cloud sender.' }; }
      const bound = String(settings.linkedAccount || '').trim().toLowerCase();
      if (bound && this.plan.email && bound !== this.plan.email) {
        this.lastError = 'WhatsApp on this computer is linked to another Lazy Billing account. Logout / unlink it first to use it with this account.';
        this.emit(); return { ok: false, error: this.lastError };
      }
      if (!auto) {
        /* Manual Connect = user wants it on: re-enable auto-start and bind
           the session to the signed-in account. */
        settings.autoStart = true;
        if (this.plan.email) settings.linkedAccount = this.plan.email;
        save();
      }
      /* QR linking visible for any non-owner signed-in ID; sending still gated in _process. */
      if (!this.transport) { this.status = 'unavailable'; this.lastError = 'WhatsApp engine (Baileys) not available in this build.'; this.emit(); return { ok: false, error: this.lastError }; }
      this.status = 'connecting'; this.emit();
      try { await this.transport.connect(this); } catch (e) { this.status = 'disconnected'; this.lastError = String(e && e.message || e); this.emit(); return { ok: false, error: this.lastError }; }
      return { ok: true };
    },
    async disconnect(logout) {
      /* Explicit Disconnect/Logout is respected across restarts: no
         auto-start until the user presses Connect again. */
      settings.autoStart = false;
      if (logout) settings.linkedAccount = '';
      save();
      if (this.transport) { try { await this.transport.disconnect(logout); } catch {} }
      this.status = logout ? 'logged_out' : 'disconnected'; this.phone = null; this.qrDataUrl = null; this.emit();
    },
    kick() { if (!this._processing) this._process(); },
    stopProcessing() { /* loop checks gates each iteration */ },
    async _process() {
      this._processing = true;
      try {
        while (true) {
          if (!this.allowed() || !settings.consent || settings.paused || this.status !== 'connected' || !this.transport) break;
          if (store.sentToday.date !== today()) store.sentToday = { date: today(), count: 0 };
          if (store.sentToday.count >= settings.dailyCap) break;
          let it = store.items.find((i) => i.status === 'pending');
          let cloudRow = null;
          if (!it) {
            cloudRow = await this._claimCloud();
            if (!cloudRow) break;
            it = {
              client_msg_id: cloudRow.client_msg_id, phone: normalizePhone(cloudRow.phone),
              party_name: cloudRow.party_name || '', message: cloudRow.message,
              kind: cloudRow.kind || 'msg', media_url: cloudRow.media_url || null,
              status: 'sending', attempts: cloudRow.attempts || 1,
              created_at: cloudRow.created_at, sent_at: null, error: null, wa_msg_id: null,
            };
            if (store.sentLedger[it.client_msg_id]) {
              // Already sent by this desktop; ack again, never duplicate.
              try {
                await this._sb('/rest/v1/rpc/desktop_ack', {
                  p_id: cloudRow.id, p_token: cloudRow.claim_token,
                  p_wa_msg_id: store.sentLedger[it.client_msg_id],
                });
              } catch {}
              continue;
            }
            store.items.push(it); save(); this.emit();
          }
          if (store.sentLedger[it.client_msg_id]) { it.status = 'sent'; it.wa_msg_id = store.sentLedger[it.client_msg_id]; save(); this.emit(); continue; }
          it.status = 'sending'; it.attempts++; save(); this.emit();
          try {
            if (settings.typing && this.transport.typing) { await this.transport.typing(it.phone); await sleep(1500 + Math.random() * 2000); }
            const waId = await this.transport.send(it);
            it.status = 'sent'; it.sent_at = new Date().toISOString(); it.wa_msg_id = waId || null; it.error = null;
            this._deleteTempMedia(it);
            store.sentLedger[it.client_msg_id] = waId || 'sent';
            store.sentToday.count++;
            if (cloudRow) {
              try {
                await this._sb('/rest/v1/rpc/desktop_ack', {
                  p_id: cloudRow.id, p_token: cloudRow.claim_token, p_wa_msg_id: waId || 'sent',
                });
              } catch (ackErr) { this.cloud.lastError = String(ackErr && ackErr.message || ackErr); }
            }
          } catch (e) {
            it.error = String(e && e.message || e);
            if (cloudRow) {
              it.status = it.attempts >= 3 ? 'failed' : 'pending';
              try {
                await this._sb('/rest/v1/rpc/desktop_fail', {
                  p_id: cloudRow.id, p_token: cloudRow.claim_token,
                  p_error: it.error.slice(0, 500), p_uncertain: false,
                });
              } catch {}
              if (it.status === 'failed') this._deleteTempMedia(it);
            } else {
              it.status = it.attempts >= 3 ? 'failed' : 'pending';
              if (it.status === 'pending') await sleep(30000);
            }
            if (it.status === 'failed') this._deleteTempMedia(it);
          }
          save(); this.emit();
          const gap = settings.minDelaySec + Math.random() * (settings.maxDelaySec - settings.minDelaySec);
          await sleep(gap * 1000);
        }
      } finally { this._processing = false; }
    },
  };
  return engine;
}

/* Real Baileys transport. Returns null if the library cannot load. */
function createBaileysTransport(authDir) {
  let baileys, QRCode;
  try { baileys = require('@whiskeysockets/baileys'); QRCode = require('qrcode'); }
  catch {
    // OTA shell runs from userData, outside the asar: load the bundled
    // node_modules from the resource root the boot loader recorded.
    try {
      const root = global.__lazyResourceRoot;
      if (!root) return null;
      baileys = require(require('path').join(root, 'node_modules', '@whiskeysockets', 'baileys'));
      QRCode = require(require('path').join(root, 'node_modules', 'qrcode'));
    } catch { return null; }
  }
  const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = baileys;
  let sock = null, engineRef = null, reconnects = 0;
  return {
    hasSavedSession() {
      try {
        const creds = JSON.parse(fs.readFileSync(path.join(authDir, 'creds.json'), 'utf8'));
        return !!(creds && creds.me && creds.me.id);
      } catch { return false; }
    },
    async connect(engine) {
      if (sock) return; // already connecting/connected: never double-socket
      engineRef = engine;
      const { state, saveCreds } = await useMultiFileAuthState(authDir);
      sock = makeWASocket({ auth: state, printQRInTerminal: false,
        browser: ['Lazy Billing Desktop', 'Desktop', '1.0.0'] });
      sock.ev.on('creds.update', saveCreds);
      sock.ev.on('connection.update', async (u) => {
        if (u.qr) {
          engine.status = 'qr';
          try { engine.qrDataUrl = await QRCode.toDataURL(u.qr, { width: 280 }); } catch { engine.qrDataUrl = null; }
          engine.emit();
        }
        if (u.connection === 'open') {
          reconnects = 0; engine.status = 'connected'; engine.qrDataUrl = null;
          engine.phone = sock.user && sock.user.id ? String(sock.user.id).split(':')[0].split('@')[0] : null;
          engine.emit(); engine.kick();
        }
        if (u.connection === 'close') {
          sock = null;
          const code = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output
            ? u.lastDisconnect.error.output.statusCode : null;
          engine.phone = null;
          if (code === DisconnectReason.loggedOut) { engine.status = 'logged_out'; engine.emit(); return; }
          engine.status = 'connecting'; engine.emit();
          if (reconnects++ < 10) setTimeout(() => this.connect(engine).catch(() => {}), Math.min(60000, 3000 * reconnects));
          else { engine.status = 'disconnected'; engine.lastError = 'Reconnect failed. Press Connect again.'; engine.emit(); }
        }
      });
    },
    async typing(phone) { if (sock) await sock.sendPresenceUpdate('composing', normalizePhone(phone) + '@s.whatsapp.net'); },
    async send(item) {
      if (!sock) throw new Error('WhatsApp not connected');
      const jid = normalizePhone(item.phone) + '@s.whatsapp.net';
      const isVoice = item.kind === 'voice' || /translate_tts|\.mp3(\?|$)/i.test(item.media_url || '');
      if (isVoice && item.media_url) {
        // WhatsApp PTT voice notes must be OGG/Opus. TTS gives MP3, and
        // sending MP3 with ptt:true fails / never plays on many clients.
        // Convert with ffmpeg when available; else send MP3 as a normal
        // audio file (ptt:false) so it at least delivers.
        let sent = null, lastErr = null;
        try {
          const { execFile } = require('child_process');
          const os = require('os');
          const mp3 = path.join(os.tmpdir(), 'lb-voice-' + Date.now() + '.mp3');
          const ogg = mp3.replace(/\.mp3$/, '.ogg');
          const buf = Buffer.from(await (await fetch(item.media_url)).arrayBuffer());
          if (buf.length < 1000) throw new Error('voice audio empty (' + buf.length + ' bytes)');
          fs.writeFileSync(mp3, buf);
          await new Promise((res, rej) => execFile('ffmpeg',
            ['-y', '-v', 'error', '-i', mp3, '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', ogg],
            (e) => e ? rej(e) : res()));
          sent = await sock.sendMessage(jid, {
            audio: fs.readFileSync(ogg), mimetype: 'audio/ogg; codecs=opus', ptt: true,
          });
          try { fs.unlinkSync(mp3); fs.unlinkSync(ogg); } catch {}
        } catch (e) { lastErr = e; }
        if (!sent) {
          try {
            sent = await sock.sendMessage(jid, {
              audio: { url: item.media_url }, mimetype: 'audio/mpeg', ptt: false,
            });
          } catch (e2) {
            throw new Error('voice send failed: ' + ((lastErr && lastErr.message) || '') + ' / ' + e2.message);
          }
        }
        if (item.message) await sock.sendMessage(jid, { text: item.message });
        return sent && sent.key ? sent.key.id : null;
      }
      if (item.media_url) {
        /* Photo attached: fetch + validate the bytes ourselves so a broken
           or oversized picture fails loudly (exact error, retryable) and is
           never silently marked sent as a photo. Supports https URLs and
           data: URLs. Caption is the transaction message, sent once. */
        let buf;
        const mu = String(item.media_url);
        if (mu.startsWith('data:')) {
          const comma = mu.indexOf(',');
          if (comma < 0) throw new Error('photo data URL is invalid');
          buf = Buffer.from(mu.slice(comma + 1), 'base64');
        } else {
          let r;
          try { r = await fetch(mu, { signal: AbortSignal.timeout(30000) }); }
          catch (e) { throw new Error('photo download failed: ' + (e && e.message || e)); }
          if (!r.ok) throw new Error('photo download failed: HTTP ' + r.status);
          const ct = String(r.headers.get('content-type') || '');
          if (ct && !/^(image\/|application\/octet-stream)/i.test(ct))
            throw new Error('photo download failed: not an image (' + ct + ')');
          buf = Buffer.from(await r.arrayBuffer());
        }
        if (!buf || buf.length < 1000) throw new Error('photo is empty (' + (buf ? buf.length : 0) + ' bytes)');
        if (buf.length > 5 * 1024 * 1024) throw new Error('photo too large (' + Math.round(buf.length / 1024) + ' KB, limit 5120 KB)');
        const res = await sock.sendMessage(jid, { image: buf, caption: item.message });
        return res && res.key ? res.key.id : null;
      }
      const res = await sock.sendMessage(jid, { text: item.message });
      return res && res.key ? res.key.id : null;
    },
    async disconnect(logout) {
      if (!sock) return;
      try { if (logout) await sock.logout(); else sock.end(undefined); } catch {}
      sock = null;
      if (logout) fs.rmSync(authDir, { recursive: true, force: true });
    },
  };
}

module.exports = { createEngine, createBaileysTransport, normalizePhone };
