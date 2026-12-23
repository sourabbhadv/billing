// ============================================================
// ASHIRWAD TILES — CUSTOMER KHATA (BETA, alag Cloudflare account)
// Customer mobile + password se sirf apne bills/history dekhta hai.
// Live site se link nahi, noindex. Kisi ko message nahi jata.
//
// Binding (dashboard me sirf yehi):
//   D1 binding:  KHATA_DB
// Koi secret code me ya dashboard me nahi hai. Pehli seed par Worker
// khud pepper bana kar D1 ki config table me rakhta hai, aur seed ke
// admin secret ka sirf hash wahi rakhta hai — baad me wahi secret lagega.
//
// Password PBKDF2-SHA256 hash me, phone HMAC hash me — database me
// saaf number/password kahin nahi. Seed me number saaf aata hai sirf
// HTTPS par, Worker use turant hash karke rakhta hai.
// ============================================================

const PBKDF2_ITER = 100000;
const SESSION_DAYS = 7;
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });
}
const enc = new TextEncoder();
function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function hmacHex(key, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256Hex(msg) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(msg));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function phoneHash(pepper, phone) {
  return hmacHex(pepper, "phone:" + phone);
}
async function pwHash(password, saltB64) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: b64urlDecode(saltB64), iterations: PBKDF2_ITER, hash: "SHA-256" }, key, 256);
  return b64url(bits);
}
function normPhone(s) {
  let x = String(s || "").replace(/\D/g, "");
  if (x.length === 12 && x.startsWith("91")) x = x.slice(2);
  if (x.length === 11 && x.startsWith("0")) x = x.slice(1);
  return x.length === 10 ? x : "";
}
function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function makeSession(pepper, ph) {
  const payload = b64url(enc.encode(JSON.stringify({ ph, exp: Date.now() + SESSION_DAYS * 864e5 })));
  const sig = await hmacHex(pepper, "session:" + payload);
  return payload + "." + sig;
}
async function readSession(pepper, request) {
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)khata=([^;]+)/);
  const auth = request.headers.get("authorization") || "";
  const token = m ? decodeURIComponent(m[1]) : (auth.startsWith("Bearer ") ? auth.slice(7) : "");
  if (!token || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  const expect = await hmacHex(pepper, "session:" + payload);
  if (!safeEq(sig, expect)) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    if (!data.ph || data.exp < Date.now()) return null;
    return data.ph;
  } catch { return null; }
}
const SCHEMA = `CREATE TABLE IF NOT EXISTS accounts(
  phone_hash TEXT PRIMARY KEY, name TEXT, pw_salt TEXT, pw_hash TEXT,
  must_change INTEGER DEFAULT 1, fails INTEGER DEFAULT 0, lock_until INTEGER DEFAULT 0,
  data_json TEXT, updated_at INTEGER)`;
const SCHEMA_CONFIG = `CREATE TABLE IF NOT EXISTS khata_config(
  k TEXT PRIMARY KEY, v TEXT)`;

async function ensureSchema(db) {
  await db.prepare(SCHEMA).run();
  await db.prepare(SCHEMA_CONFIG).run();
}
async function configGet(db, k) {
  const row = await db.prepare("SELECT v FROM khata_config WHERE k=?").bind(k).first();
  return row ? row.v : null;
}
async function configClaim(db, k, v) {
  // Pehli baar jo likha gaya wahi rahega; dobara likhne se badlega nahi.
  await db.prepare("INSERT OR IGNORE INTO khata_config(k,v) VALUES(?,?)").bind(k, v).run();
  return configGet(db, k);
}
async function loadPepper(db) {
  await ensureSchema(db);
  return configGet(db, "pepper");
}
// Admin secret check. claim=true sirf seed par: pehli seed par secret ka
// hash config me set ho jata hai, uske baad wahi secret lagega.
async function checkAdmin(db, request, claim) {
  const secret = request.headers.get("x-admin-secret") || "";
  if (secret.length < 32) return false;
  await ensureSchema(db);
  const hash = await sha256Hex("admin:" + secret);
  let stored = await configGet(db, "admin_hash");
  if (!stored && claim) stored = await configClaim(db, "admin_hash", hash);
  return !!stored && safeEq(hash, stored);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/" && request.method === "GET") {
      return new Response(PAGE, {
        headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex, nofollow", "cache-control": "no-store" },
      });
    }

    if (!env.KHATA_DB) return json({ error: "setup baaki hai" }, 503);

    if (path === "/api/login" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { return json({ error: "bad request" }, 400); }
      const phone = normPhone(body.phone);
      const password = String(body.password || "");
      if (!phone || !password) return json({ error: "Mobile number aur password dalo" }, 400);
      const pepper = await loadPepper(env.KHATA_DB);
      if (!pepper) return json({ error: "setup baaki hai" }, 503);
      const ph = await phoneHash(pepper, phone);
      const row = await env.KHATA_DB.prepare("SELECT * FROM accounts WHERE phone_hash=?").bind(ph).first();
      if (!row) { await pwHash(password, b64url(crypto.getRandomValues(new Uint8Array(16)))); return json({ error: "Mobile number ya password galat hai" }, 401); }
      const now = Date.now();
      if (row.lock_until > now) return json({ error: "Bahut galat koshish hui. " + Math.ceil((row.lock_until - now) / 60000) + " minute baad try karo" }, 423);
      const hash = await pwHash(password, row.pw_salt);
      if (!safeEq(hash, row.pw_hash)) {
        const fails = (row.fails || 0) + 1;
        const lock = fails >= MAX_FAILS ? now + LOCK_MINUTES * 60000 : 0;
        await env.KHATA_DB.prepare("UPDATE accounts SET fails=?, lock_until=? WHERE phone_hash=?")
          .bind(lock ? 0 : fails, lock, ph).run();
        return json({ error: lock ? "5 galat koshish — khata 15 minute ke liye band" : "Mobile number ya password galat hai" }, lock ? 423 : 401);
      }
      await env.KHATA_DB.prepare("UPDATE accounts SET fails=0, lock_until=0 WHERE phone_hash=?").bind(ph).run();
      const token = await makeSession(pepper, ph);
      return json({ ok: true, name: row.name, mustChange: !!row.must_change }, 200, {
        "set-cookie": `khata=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`,
      });
    }

    if (path === "/api/logout" && request.method === "POST") {
      return json({ ok: true }, 200, { "set-cookie": "khata=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0" });
    }

    if (path === "/api/me" && request.method === "GET") {
      const pepper = await loadPepper(env.KHATA_DB);
      if (!pepper) return json({ error: "setup baaki hai" }, 503);
      const ph = await readSession(pepper, request);
      if (!ph) return json({ error: "login karo" }, 401);
      const row = await env.KHATA_DB.prepare("SELECT name, must_change, data_json FROM accounts WHERE phone_hash=?").bind(ph).first();
      if (!row) return json({ error: "login karo" }, 401);
      return json({ ok: true, name: row.name, mustChange: !!row.must_change, data: JSON.parse(row.data_json) });
    }

    if (path === "/api/change-password" && request.method === "POST") {
      const pepper = await loadPepper(env.KHATA_DB);
      if (!pepper) return json({ error: "setup baaki hai" }, 503);
      const ph = await readSession(pepper, request);
      if (!ph) return json({ error: "login karo" }, 401);
      let body; try { body = await request.json(); } catch { return json({ error: "bad request" }, 400); }
      const oldPw = String(body.oldPassword || ""), newPw = String(body.newPassword || "");
      if (newPw.length < 6) return json({ error: "Naya password kam se kam 6 akshar ka rakho" }, 400);
      const row = await env.KHATA_DB.prepare("SELECT pw_salt, pw_hash FROM accounts WHERE phone_hash=?").bind(ph).first();
      if (!row || !safeEq(await pwHash(oldPw, row.pw_salt), row.pw_hash))
        return json({ error: "Purana password galat hai" }, 401);
      const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
      await env.KHATA_DB.prepare("UPDATE accounts SET pw_salt=?, pw_hash=?, must_change=0, fails=0, lock_until=0 WHERE phone_hash=?")
        .bind(salt, await pwHash(newPw, salt), ph).run();
      return json({ ok: true });
    }

    if (path === "/admin/seed" && request.method === "POST") {
      if ((request.headers.get("x-admin-secret") || "").length < 32)
        return json({ error: "unauthorized" }, 401);
      let body; try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
      if (!Array.isArray(body.accounts) || !body.accounts.length || body.accounts.length > 200)
        return json({ error: "accounts 1-200 bhejo" }, 400);
      for (const a of body.accounts) {
        if (!a || !normPhone(a.phone) || typeof a.name !== "string" || a.name.length > 200 ||
            typeof a.pwSalt !== "string" || a.pwSalt.length < 10 || a.pwSalt.length > 200 ||
            typeof a.pwHash !== "string" || a.pwHash.length < 10 || a.pwHash.length > 200 ||
            !a.data || typeof a.data !== "object" || Array.isArray(a.data))
          return json({ error: "account ka data sahi nahi hai" }, 400);
      }
      if (!(await checkAdmin(env.KHATA_DB, request, true)))
        return json({ error: "unauthorized" }, 401);
      // Pepper pehli seed par banta hai aur config me rehta hai.
      let pepper = await configGet(env.KHATA_DB, "pepper");
      if (!pepper) pepper = await configClaim(env.KHATA_DB, "pepper",
        b64url(crypto.getRandomValues(new Uint8Array(32))));
      const now = Date.now();
      const stmts = [];
      for (const a of body.accounts) {
        const ph = await phoneHash(pepper, normPhone(a.phone));
        stmts.push(env.KHATA_DB.prepare(
          `INSERT INTO accounts(phone_hash,name,pw_salt,pw_hash,must_change,fails,lock_until,data_json,updated_at)
           VALUES(?,?,?,?,1,0,0,?,?)
           ON CONFLICT(phone_hash) DO UPDATE SET name=excluded.name, data_json=excluded.data_json, updated_at=excluded.updated_at`)
          .bind(ph, a.name, a.pwSalt, a.pwHash, JSON.stringify(a.data), now));
      }
      await env.KHATA_DB.batch(stmts);
      return json({ ok: true, seeded: stmts.length });
    }

    if (path === "/admin/health" && request.method === "GET") {
      if (!(await checkAdmin(env.KHATA_DB, request, false)))
        return json({ error: "unauthorized" }, 401);
      const r = await env.KHATA_DB.prepare("SELECT COUNT(*) AS n FROM accounts").first();
      return json({ ok: true, accounts: r.n });
    }

    return json({ error: "not found" }, 404);
  },
};

const PAGE = `<!DOCTYPE html><html lang="hi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Ashirwad Tiles — Mera Khata (Beta)</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#171512;color:#f3ead8}
.wrap{max-width:640px;margin:0 auto;padding:18px 14px 40px}
.beta{background:#8a6d1f;color:#fff;text-align:center;padding:7px;font-size:13px;font-weight:700;letter-spacing:.06em}
h1{font-size:22px;margin:14px 0 2px}.sub{color:#cbbd97;font-size:14px;margin-bottom:16px}
.card{background:#221e18;border:1px solid #3a332a;border-radius:14px;padding:16px;margin:12px 0}
label{display:block;font-size:13px;color:#cbbd97;margin:10px 0 4px}
input{width:100%;padding:13px;border-radius:10px;border:1px solid #4a4234;background:#171512;color:#fff;font-size:17px}
button{width:100%;padding:14px;border:0;border-radius:10px;background:#c9a227;color:#171512;font-size:17px;font-weight:700;margin-top:14px;cursor:pointer}
button.ghost{background:transparent;color:#c9a227;border:1px solid #c9a227}
.err{color:#ff9c8a;font-size:14px;margin-top:10px;min-height:18px}
.row{display:flex;justify-content:space-between;gap:10px}.big{font-size:20px;font-weight:800}
.sum{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;text-align:center}
.sum .v{font-size:17px;font-weight:800}.sum .l{font-size:12px;color:#cbbd97}
.bill{border-top:1px solid #3a332a;padding:12px 0;cursor:pointer}
.items{display:none;font-size:14px;color:#e8dcc0;margin-top:8px}
.items div{display:flex;justify-content:space-between;padding:3px 0}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{padding:7px 4px;border-bottom:1px solid #3a332a;text-align:left}
td:last-child,th:last-child{text-align:right}.tabs{display:flex;gap:8px}.tabs button{margin-top:0}
.lang{float:right;width:auto;padding:7px 12px;font-size:13px;margin:0}
</style></head><body><div class="beta">BETA — TESTING KE LIYE</div><div class="wrap">
<button class="ghost lang" id="langBtn" onclick="toggleLang()">English</button>
<h1>Ashirwad Tiles, Gondia</h1><div class="sub" id="subT">Mera Khata — apne bill aur hisaab dekho</div>
<div id="loginCard" class="card">
<label id="lMobile">Mobile number</label><input id="phone" inputmode="numeric" autocomplete="username" placeholder="10 ank ka number">
<label id="lPass">Password</label><input id="pass" type="password" autocomplete="current-password">
<button id="loginBtn" onclick="login()">Mera khata kholo</button><div class="err" id="err"></div></div>
<div id="app" style="display:none">
<div class="card"><div class="row"><div><div class="big" id="custName"></div><div class="sub" id="custNames"></div></div>
<button class="ghost lang" onclick="logout()" id="logoutBtn">Band karo</button></div>
<div class="sum"><div><div class="v" id="sBuy"></div><div class="l" id="lBuy">Kul kharid</div></div>
<div><div class="v" id="sPaid"></div><div class="l" id="lPaid">Kul jama</div></div>
<div><div class="v" id="sBal"></div><div class="l" id="lBal">Baki</div></div></div></div>
<div id="pwCard" class="card" style="display:none"><b id="pwTitle">Pehli baar aaye ho — apna naya password banao</b>
<label id="lOld">Purana password</label><input id="oldPw" type="password">
<label id="lNew">Naya password (kam se kam 6 akshar)</label><input id="newPw" type="password">
<button onclick="changePw()" id="pwBtn">Password badlo</button>
<button class="ghost" onclick="document.getElementById('pwCard').style.display='none'" id="pwSkip">Baad me</button>
<div class="err" id="pwErr"></div></div>
<div class="tabs"><button id="tabBills" onclick="showTab('bills')">Mere bill</button>
<button class="ghost" id="tabLedger" onclick="showTab('ledger')">Poora hisaab</button></div>
<div class="card" id="billsCard"></div>
<div class="card" id="ledgerCard" style="display:none"></div>
</div></div>
<script>
let LANG='hi',DATA=null;
const T={hi:{sub:'Mera Khata — apne bill aur hisaab dekho',mobile:'Mobile number',pass:'Password',open:'Mera khata kholo',buy:'Kul kharid',paid:'Kul jama',bal:'Baki',bills:'Mere bill',ledger:'Poora hisaab',logout:'Band karo',bill:'Bill',jama:'Jama',baki:'Baki',date:'Tareekh',vivran:'Vivran',rakam:'Rakam',chaloo:'Chaloo baki',opening:'Purana baki',payment:'Jama',ret:'Wapsi (return)',discount:'Chhoot (discount)',nobill:'Abhi koi bill nahi hai',lang:'English'},
en:{sub:'My Account — see your bills and balance',mobile:'Mobile number',pass:'Password',open:'Open my account',buy:'Total purchase',paid:'Total paid',bal:'Balance',bills:'My bills',ledger:'Full ledger',logout:'Log out',bill:'Bill',jama:'Paid',baki:'Balance',date:'Date',vivran:'Details',rakam:'Amount',chaloo:'Running balance',opening:'Opening balance',payment:'Payment',ret:'Sale return',discount:'Discount',nobill:'No bills yet',lang:'हिंदी'}};
const money=n=>'₹'+Math.round(n).toLocaleString('en-IN');
const dt=ms=>new Date(ms).toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'});
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function toggleLang(){LANG=LANG==='hi'?'en':'hi';applyLang();if(DATA)render()}
function applyLang(){const t=T[LANG];subT.textContent=t.sub;lMobile.textContent=t.mobile;lPass.textContent=t.pass;loginBtn.textContent=t.open;lBuy.textContent=t.buy;lPaid.textContent=t.paid;lBal.textContent=t.bal;tabBills.textContent=t.bills;tabLedger.textContent=t.ledger;logoutBtn.textContent=t.logout;langBtn.textContent=t.lang}
async function login(){err.textContent='';const r=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({phone:phone.value,password:pass.value})});
const j=await r.json();if(!r.ok){err.textContent=j.error||'Galti hui';return}load()}
async function load(){const r=await fetch('/api/me');if(!r.ok)return;const j=await r.json();DATA=j;
loginCard.style.display='none';app.style.display='block';custName.textContent=j.name;
custNames.textContent=(j.data.names||[]).length>1?j.data.names.join(' · '):'';
pwCard.style.display=j.mustChange?'block':'none';render()}
function render(){const t=T[LANG],d=DATA.data,bills=[...d.bills].sort((a,b)=>b.date-a.date);
const buy=bills.reduce((s,b)=>s+b.total,0),paid=d.pays.reduce((s,p)=>s+p.amt+(p.pdisc||0),0);
sBuy.textContent=money(buy);sPaid.textContent=money(paid);sBal.textContent=money((d.opening||0)+buy-paid);
billsCard.innerHTML=bills.length?bills.map((b,i)=>'<div class="bill" onclick="document.getElementById(\\'it'+i+'\\').style.display=document.getElementById(\\'it'+i+'\\').style.display===\\'block\\'?\\'none\\':\\'block\\'"><div class="row"><b>'+t.bill+' #'+b.no+'</b><b>'+money(b.total)+'</b></div><div class="sub">'+dt(b.date)+' · '+t.jama+' '+money(b.paidAgainst||0)+' · '+t.baki+' '+money(b.total-(b.paidAgainst||0))+'</div><div class="items" id="it'+i+'">'+b.lines.map(l=>'<div><span>'+esc(l.name)+' × '+l.qty+' '+esc(l.unit||'')+' @ '+money(l.rate)+'</span><span>'+money(l.amt)+'</span></div>').join('')+(b.disc?'<div><span>'+t.discount+'</span><span>−'+money(b.disc)+'</span></div>':'')+'</div></div>').join(''):t.nobill;
const rows=[];if(d.opening)rows.push({date:0,label:t.opening,amt:d.opening});
d.bills.forEach(b=>rows.push({date:b.date,label:t.bill+' #'+b.no,amt:b.total}));
d.pays.forEach(p=>rows.push({date:p.date,label:(p.ret?t.ret:t.payment)+(p.note?' ('+esc(p.note)+')':''),amt:-(p.amt+(p.pdisc||0))}));
rows.sort((a,b)=>a.date-b.date);let run=0;
ledgerCard.innerHTML='<table><tr><th>'+t.date+'</th><th>'+t.vivran+'</th><th>'+t.rakam+'</th><th>'+t.chaloo+'</th></tr>'+
rows.map(r=>{run+=r.amt;return '<tr><td>'+(r.date?dt(r.date):'—')+'</td><td>'+r.label+'</td><td>'+money(r.amt)+'</td><td>'+money(run)+'</td></tr>'}).join('')+'</table>'}
function showTab(x){billsCard.style.display=x==='bills'?'block':'none';ledgerCard.style.display=x==='ledger'?'block':'none';
tabBills.className=x==='bills'?'':'ghost';tabLedger.className=x==='ledger'?'':'ghost'}
async function changePw(){pwErr.textContent='';const r=await fetch('/api/change-password',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({oldPassword:oldPw.value,newPassword:newPw.value})});
const j=await r.json();if(!r.ok){pwErr.textContent=j.error;return}pwCard.style.display='none';alert(LANG==='hi'?'Password badal gaya':'Password changed')}
async function logout(){await fetch('/api/logout',{method:'POST'});location.reload()}
applyLang();load();
</script></body></html>`;
