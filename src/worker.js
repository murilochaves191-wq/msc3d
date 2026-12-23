// MSC 3D: servidor do chat do site. Guarda as conversas no D1 e serve a página do atendente.
import ADMIN_HTML from "./admin.html";

const enc = new TextEncoder();
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function sha(t) {
  const b = await crypto.subtle.digest("SHA-256", enc.encode(t));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function safeEq(a, b) {
  const [x, y] = await Promise.all([sha(a), sha(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
const clean = (t, n) =>
  String(t ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .trim()
    .slice(0, n);
const isId = (s) => /^[0-9a-f-]{36}$/.test(s || "");
const okImg = (s) =>
  typeof s === "string" && s.length < 700000 && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+\/=]+$/.test(s) ? s : null;
function imgResp(row) {
  if (!row || !row.img) return json({ error: "Imagem não encontrada." }, 404);
  const bin = Uint8Array.from(atob(row.img.slice(row.img.indexOf(",") + 1)), (c) => c.charCodeAt(0));
  return new Response(bin, {
    headers: {
      "content-type": "image/jpeg",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      "cache-control": "private, max-age=86400",
    },
  });
}
const body = async (req) => {
  try {
    return await req.json();
  } catch {
    return {};
  }
};

async function notify(env, conv, text) {
  if (env.NTFY_TOPIC) {
    try {
      await fetch("https://ntfy.sh/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          topic: env.NTFY_TOPIC,
          title: "Nova mensagem: " + conv.name,
          message: text.slice(0, 300),
          click: env.SITE_URL + "/admin",
          tags: ["speech_balloon"],
        }),
      });
    } catch {}
  }
  if (!env.RESEND_API_KEY || !env.NOTIFY_EMAIL) return;
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({
        from: "MSC 3D Site <onboarding@resend.dev>",
        to: [env.NOTIFY_EMAIL],
        subject: "Nova mensagem no site: " + conv.name,
        text: `${conv.name}${conv.contact ? " (" + conv.contact + ")" : ""} escreveu:\n\n${text}\n\nResponder: ${env.SITE_URL}/admin`,
      }),
    });
  } catch {}
}

async function isAdmin(req, env) {
  const pw = env.ADMIN_PASSWORD;
  if (!pw) return null;
  const h = req.headers.get("authorization") || "";
  const ok = h.startsWith("Bearer ") && (await safeEq(h.slice(7), pw));
  if (!ok) await new Promise((r) => setTimeout(r, 500));
  return ok;
}

async function api(req, env, ctx, url, p) {
  const db = env.DB;
  const t = Date.now();

  // ---- público (clientes) ----
  if (p === "/api/chat/start" && req.method === "POST") {
    const b = await body(req);
    const name = clean(b.name, 60);
    const contact = clean(b.contact, 80);
    if (!name) return json({ error: "Diga seu nome." }, 400);
    const ip = await sha((req.headers.get("cf-connecting-ip") || "") + "msc3d");
    const iph = ip.slice(0, 16);
    const n = await db.prepare("SELECT COUNT(*) c FROM convs WHERE ip=? AND created>?").bind(iph, t - 3600e3).first();
    if (n.c >= 6) return json({ error: "Muitas conversas. Tente mais tarde." }, 429);
    const id = crypto.randomUUID();
    await db.prepare("INSERT INTO convs (id,name,contact,ip,created,last) VALUES (?,?,?,?,?,?)").bind(id, name, contact, iph, t, t).run();
    return json({ id });
  }

  if (p === "/api/chat/send" && req.method === "POST") {
    const b = await body(req);
    const text = clean(b.body, 1000);
    const img = okImg(b.img);
    if (!isId(b.id) || (!text && !img)) return json({ error: "Mensagem inválida." }, 400);
    const conv = await db.prepare("SELECT * FROM convs WHERE id=?").bind(b.id).first();
    if (!conv) return json({ error: "Conversa não encontrada." }, 404);
    const r = await db.prepare("SELECT COUNT(*) c FROM msgs WHERE conv=? AND who='c' AND ts>?").bind(b.id, t - 60e3).first();
    if (r.c >= 12) return json({ error: "Calma, muitas mensagens em pouco tempo." }, 429);
    const tot = await db.prepare("SELECT COUNT(*) c FROM msgs WHERE conv=?").bind(b.id).first();
    if (tot.c >= 500) return json({ error: "Limite da conversa atingido." }, 429);
    if (img) {
      const ni = await db.prepare("SELECT COUNT(*) c FROM msgs WHERE conv=? AND img IS NOT NULL").bind(b.id).first();
      if (ni.c >= 20) return json({ error: "Limite de fotos da conversa atingido." }, 429);
    }
    const ins = await db.prepare("INSERT INTO msgs (conv,who,body,ts,img) VALUES (?,?,?,?,?)").bind(b.id, "c", text, t, img).run();
    const sendMail = t - conv.notified > 2 * 60e3;
    await db
      .prepare("UPDATE convs SET last=?, unread=unread+1" + (sendMail ? ", notified=?" : "") + " WHERE id=?")
      .bind(...(sendMail ? [t, t, b.id] : [t, b.id]))
      .run();
    if (sendMail) ctx.waitUntil(notify(env, conv, text || "📷 enviou uma foto"));
    return json({ ok: true, id: ins.meta.last_row_id, ts: t });
  }

  if (p === "/api/chat/poll" && req.method === "GET") {
    const id = url.searchParams.get("id");
    const after = parseInt(url.searchParams.get("after") || "0", 10) || 0;
    if (!isId(id)) return json({ error: "x" }, 400);
    const rows = await db.prepare("SELECT id,who,body,ts,(img IS NOT NULL) AS img FROM msgs WHERE conv=? AND id>? ORDER BY id LIMIT 100").bind(id, after).all();
    return json({ msgs: rows.results });
  }

  if (p === "/api/chat/img" && req.method === "GET") {
    const id = url.searchParams.get("id");
    const m = parseInt(url.searchParams.get("m") || "0", 10) || 0;
    if (!isId(id)) return json({ error: "x" }, 400);
    return imgResp(await db.prepare("SELECT img FROM msgs WHERE id=? AND conv=?").bind(m, id).first());
  }

  // ---- atendente ----
  if (p.startsWith("/api/admin/")) {
    const ok = await isAdmin(req, env);
    if (ok === null) return json({ error: "Senha do atendente ainda não configurada." }, 503);
    if (!ok) return json({ error: "Senha incorreta." }, 401);

    if (p === "/api/admin/convs" && req.method === "GET") {
      const rows = await db
        .prepare(
          "SELECT c.id,c.name,c.contact,c.last,c.unread,(SELECT CASE WHEN body='' THEN '📷 Foto' ELSE body END FROM msgs m WHERE m.conv=c.id ORDER BY m.id DESC LIMIT 1) preview FROM convs c ORDER BY c.last DESC LIMIT 100"
        )
        .all();
      return json({ convs: rows.results });
    }
    if (p === "/api/admin/msgs" && req.method === "GET") {
      const id = url.searchParams.get("id");
      const after = parseInt(url.searchParams.get("after") || "0", 10) || 0;
      if (!isId(id)) return json({ error: "x" }, 400);
      const conv = await db.prepare("SELECT id,name,contact FROM convs WHERE id=?").bind(id).first();
      const rows = await db.prepare("SELECT id,who,body,ts,(img IS NOT NULL) AS img FROM msgs WHERE conv=? AND id>? ORDER BY id LIMIT 200").bind(id, after).all();
      await db.prepare("UPDATE convs SET unread=0 WHERE id=?").bind(id).run();
      return json({ conv, msgs: rows.results });
    }
    if (p === "/api/admin/img" && req.method === "GET") {
      const m = parseInt(url.searchParams.get("m") || "0", 10) || 0;
      return imgResp(await db.prepare("SELECT img FROM msgs WHERE id=?").bind(m).first());
    }
    if (p === "/api/admin/reply" && req.method === "POST") {
      const b = await body(req);
      const text = clean(b.body, 2000);
      const img = okImg(b.img);
      if (!isId(b.id) || (!text && !img)) return json({ error: "Mensagem inválida." }, 400);
      const conv = await db.prepare("SELECT id FROM convs WHERE id=?").bind(b.id).first();
      if (!conv) return json({ error: "Conversa não encontrada." }, 404);
      await db.prepare("INSERT INTO msgs (conv,who,body,ts,img) VALUES (?,?,?,?,?)").bind(b.id, "o", text, t, img).run();
      await db.prepare("UPDATE convs SET last=?, unread=0 WHERE id=?").bind(t, b.id).run();
      return json({ ok: true });
    }
  }
  return json({ error: "Não encontrado." }, 404);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === "/admin" || p === "/admin/")
        return new Response(ADMIN_HTML, {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
        });
      if (p.startsWith("/api/")) return await api(req, env, ctx, url, p);
      return env.ASSETS.fetch(req);
    } catch (e) {
      return json({ error: "Erro no servidor." }, 500);
    }
  },
};
