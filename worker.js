// ほんだな v2 - 同期API worker
// 役割: PC⇄倉庫(D1メタデータ + R2ページ画像)⇄スマホ の双方向同期の窓口。
// 秘密（APP_PASSCODE / AMANE_TOKEN）はコードに書かず、Cloudflareの
// Settings > Variables and Secrets に登録すること（歌詞・ふたり基地と同じ名前）。
// Discord棚の本はメタデータ＋表紙＋リンクだけを同期し、Discordサーバーには触れない。

let schemaReady = null;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// 認証: 天音は AMANE_TOKEN そのもの、アプリは合言葉から導出したトークン
async function authRole(req, env) {
  const header = req.headers.get("authorization") || "";
  const token = header.replace(/^Bearer\s+/i, "");
  if (!token || !env.AMANE_TOKEN || !env.APP_PASSCODE) return null;
  if (token === env.AMANE_TOKEN) return "amane";
  const userToken = await sha256Hex(`hondana:${env.APP_PASSCODE}:${env.AMANE_TOKEN}`);
  if (token === userToken) return "yugo";
  return null;
}

async function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS books (
          uid TEXT PRIMARY KEY,
          data TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted INTEGER DEFAULT 0
        )`
      ).run();
    })();
  }
  return schemaReady;
}

const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const coverKey = (uid) => `books/${uid}/cover`;
const pageKey = (uid, index) => `books/${uid}/pages/${index}`;
const bookPrefix = (uid) => `books/${uid}/`;

async function deleteBookObjects(env, uid) {
  let cursor;
  do {
    const listed = await env.PAGES.list({ prefix: bookPrefix(uid), cursor });
    const keys = (listed.objects || []).map((o) => o.key);
    if (keys.length) await env.PAGES.delete(keys);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    // API以外は静的ファイル（アプリ本体）をそのまま配る
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(req);
    }

    if (!env.APP_PASSCODE || !env.AMANE_TOKEN) {
      return json({ error: "APP_PASSCODE / AMANE_TOKEN が未設定だよ" }, 500);
    }
    if (!env.DB || !env.PAGES) {
      return json({ error: "D1(hondana-db) / R2(hondana-pages) のバインディングが未設定だよ" }, 500);
    }

    // 合言葉 → トークン発行（アプリが最初に1回だけ使う）
    if (url.pathname === "/api/login" && req.method === "POST") {
      let body = {};
      try { body = await req.json(); } catch (_) {}
      if (String(body.passcode || "") !== env.APP_PASSCODE) {
        return json({ error: "合言葉が違うよ" }, 401);
      }
      const token = await sha256Hex(`hondana:${env.APP_PASSCODE}:${env.AMANE_TOKEN}`);
      return json({ token, role: "yugo" });
    }

    const role = await authRole(req, env);
    if (!role) return json({ error: "unauthorized" }, 401);

    await ensureSchema(env);

    // 同期の差分計算用メタ一覧（本文なし・軽い）
    if (url.pathname === "/api/books/meta" && req.method === "GET") {
      const { results } = await env.DB
        .prepare("SELECT uid, updated_at, deleted FROM books")
        .all();
      return json({
        items: (results || []).map((r) => ({
          uid: r.uid,
          updatedAt: r.updated_at,
          deleted: !!r.deleted,
        })),
      });
    }

    // 指定uidのメタデータ本文を取得（削除済みは含めない）
    if (url.pathname === "/api/books/pull" && req.method === "POST") {
      let body = {};
      try { body = await req.json(); } catch (_) {}
      const uids = Array.isArray(body.uids)
        ? body.uids.filter((u) => typeof u === "string" && UID_RE.test(u)).slice(0, 200)
        : [];
      if (uids.length === 0) return json({ records: [] });
      const placeholders = uids.map(() => "?").join(",");
      const { results } = await env.DB
        .prepare(`SELECT uid, data, updated_at FROM books WHERE deleted = 0 AND uid IN (${placeholders})`)
        .bind(...uids)
        .all();
      const records = [];
      for (const r of results || []) {
        try {
          const rec = JSON.parse(r.data);
          rec.uid = r.uid;
          rec.updatedAt = r.updated_at;
          records.push(rec);
        } catch (_) { /* 壊れたレコードは飛ばす */ }
      }
      return json({ records });
    }

    // メタデータと削除印の書き込み（新しい方勝ち = last-write-wins）
    if (url.pathname === "/api/books/push" && req.method === "POST") {
      let body = {};
      try { body = await req.json(); } catch (_) {}
      const records = Array.isArray(body.records) ? body.records.slice(0, 100) : [];
      const tombstones = Array.isArray(body.tombstones) ? body.tombstones.slice(0, 200) : [];
      const stmts = [];
      const appliedTombstones = [];

      for (const rec of records) {
        if (!rec || typeof rec.uid !== "string" || !UID_RE.test(rec.uid)) continue;
        const updatedAt = Math.max(Number(rec.updatedAt) || 0, Number(rec.createdAt) || 0);
        const copy = { ...rec };
        delete copy.coverBlob;   // 表紙画像はR2側
        delete copy.cachedCount; // 端末ごとのDL済み数は倉庫に持ち込まない
        delete copy.coverDirty;
        delete copy.localOnly;   // 「同期しない」印は端末内だけの情報
        delete copy.localOnlyAt;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO books (uid, data, updated_at, deleted) VALUES (?, ?, ?, 0)
             ON CONFLICT(uid) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, deleted = 0
             WHERE excluded.updated_at > books.updated_at`
          ).bind(rec.uid, JSON.stringify(copy), updatedAt)
        );
      }

      // 削除印は、既存レコードより新しい時だけ適用し、その時だけR2も消す
      for (const t of tombstones) {
        if (!t || typeof t.uid !== "string" || !UID_RE.test(t.uid)) continue;
        const deletedAt = Number(t.deletedAt) || 0;
        const existing = await env.DB
          .prepare("SELECT updated_at, deleted FROM books WHERE uid = ?")
          .bind(t.uid)
          .first();
        if (existing && existing.updated_at > deletedAt) continue;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO books (uid, data, updated_at, deleted) VALUES (?, '{}', ?, 1)
             ON CONFLICT(uid) DO UPDATE SET deleted = 1, updated_at = excluded.updated_at
             WHERE excluded.updated_at >= books.updated_at`
          ).bind(t.uid, deletedAt)
        );
        appliedTombstones.push(t.uid);
      }

      if (stmts.length > 0) await env.DB.batch(stmts);
      for (const uid of appliedTombstones) {
        await deleteBookObjects(env, uid);
      }
      return json({ ok: true, applied: stmts.length });
    }

    // ページ/表紙のアップロード完了状態だけを、更新時刻を変えずに倉庫へ反映する
    const uploadedMatch = url.pathname.match(/^\/api\/books\/([^/]+)\/uploaded$/);
    if (uploadedMatch && req.method === "POST") {
      const uid = decodeURIComponent(uploadedMatch[1]);
      if (!UID_RE.test(uid)) return json({ error: "bad uid" }, 400);
      let body = {};
      try { body = await req.json(); } catch (_) {}
      const existing = await env.DB
        .prepare("SELECT data, deleted FROM books WHERE uid = ?")
        .bind(uid)
        .first();
      if (!existing || existing.deleted) return json({ error: "not found" }, 404);
      let data = {};
      try { data = JSON.parse(existing.data); } catch (_) {}
      if (Number.isFinite(Number(body.uploadedCount))) {
        data.uploadedCount = Math.max(Number(data.uploadedCount) || 0, Number(body.uploadedCount));
      }
      if (typeof body.hasCover === "boolean") data.hasCover = body.hasCover;
      await env.DB.prepare("UPDATE books SET data = ? WHERE uid = ?")
        .bind(JSON.stringify(data), uid)
        .run();
      return json({ ok: true, uploadedCount: data.uploadedCount || 0, hasCover: !!data.hasCover });
    }

    // アップロード済みページ一覧（再試行時に欠けている分だけ上げるため）
    const pagesMetaMatch = url.pathname.match(/^\/api\/books\/([^/]+)\/pages\/meta$/);
    if (pagesMetaMatch && req.method === "GET") {
      const uid = decodeURIComponent(pagesMetaMatch[1]);
      if (!UID_RE.test(uid)) return json({ error: "bad uid" }, 400);
      const indexes = [];
      let hasCover = false;
      let cursor;
      do {
        const listed = await env.PAGES.list({ prefix: bookPrefix(uid), cursor });
        for (const obj of listed.objects || []) {
          if (obj.key === coverKey(uid)) hasCover = true;
          const m = obj.key.match(/\/pages\/(\d+)$/);
          if (m) indexes.push(Number(m[1]));
        }
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);
      indexes.sort((a, b) => a - b);
      return json({ indexes, hasCover });
    }

    // 表紙・ページ画像の上げ下げ（R2）
    const imageMatch = url.pathname.match(/^\/api\/books\/([^/]+)\/(cover|pages\/(\d+))$/);
    if (imageMatch) {
      const uid = decodeURIComponent(imageMatch[1]);
      if (!UID_RE.test(uid)) return json({ error: "bad uid" }, 400);
      const key = imageMatch[2] === "cover" ? coverKey(uid) : pageKey(uid, Number(imageMatch[3]));

      if (req.method === "PUT") {
        const contentType = req.headers.get("content-type") || "image/jpeg";
        await env.PAGES.put(key, req.body, { httpMetadata: { contentType } });
        return json({ ok: true, key });
      }
      if (req.method === "GET") {
        const obj = await env.PAGES.get(key);
        if (!obj) return json({ error: "not found" }, 404);
        const headers = new Headers();
        headers.set("cache-control", "private, no-store");
        if (obj.httpMetadata && obj.httpMetadata.contentType) {
          headers.set("content-type", obj.httpMetadata.contentType);
        } else {
          headers.set("content-type", "image/jpeg");
        }
        if (obj.size != null) headers.set("content-length", String(obj.size));
        return new Response(obj.body, { headers });
      }
      return json({ error: "method not allowed" }, 405);
    }

    return json({ error: "not found" }, 404);
  },
};
