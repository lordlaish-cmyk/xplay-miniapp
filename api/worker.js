const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data",
  "Content-Type": "application/json; charset=utf-8"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: CORS
  });
}

// Проверка подлинности Telegram
async function verifyTelegram(initData, botToken) {
  if (!initData || !botToken) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");

  if (!hash) return null;

  params.delete("hash");

  const authDate = Number(params.get("auth_date"));

  if (!authDate || Date.now() / 1000 - authDate > 86400 ||
      authDate > Date.now() / 1000 + 60) {
    return null;
  }

  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const secret = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(botToken)
  );

  const hmacKey = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    hmacKey,
    encoder.encode(checkString)
  );

  const calculated = [...new Uint8Array(signature)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");

  if (calculated.length !== hash.length) return null;

  let diff = 0;

  for (let i = 0; i < hash.length; i++) {
    diff |= calculated.charCodeAt(i) ^ hash.charCodeAt(i);
  }

  if (diff !== 0) return null;

  try {
    return JSON.parse(params.get("user"));
  } catch {
    return null;
  }
}

// Создание таблиц
async function setupDB(db) {
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS users (
        telegram_id TEXT PRIMARY KEY,
        username TEXT,
        first_name TEXT,
        balance_stars INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    db.prepare(`
      CREATE TABLE IF NOT EXISTS gifts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_id TEXT NOT NULL,
        gift_name TEXT NOT NULL,
        image_url TEXT,
        gift_value INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    db.prepare(`
      CREATE TABLE IF NOT EXISTS transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_id TEXT NOT NULL,
        type TEXT NOT NULL,
        amount INTEGER NOT NULL,
        description TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `)
  ]);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS });
    }

    const url = new URL(request.url);

    try {
      if (url.pathname === "/health") {
        if (!env.DB) {
          return json({ status: "error", message: "D1 binding missing" }, 500);
        }

        await env.DB.prepare("SELECT 1").first();

        return json({
          status: "online",
          service: "CashUP API",
          database: "connected"
        });
      }

      if (!env.DB || !env.BOT_TOKEN) {
        return json({ error: "Server configuration error" }, 500);
      }

      await setupDB(env.DB);

      const initData = request.headers.get(
        "X-Telegram-Init-Data"
      );

      const user = await verifyTelegram(
        initData,
        env.BOT_TOKEN
      );

      if (!user || !user.id) {
        return json({ error: "Unauthorized" }, 401);
      }

      const id = String(user.id);

      await env.DB.prepare(`
        INSERT INTO users (telegram_id, username, first_name)
        VALUES (?, ?, ?)
        ON CONFLICT(telegram_id) DO UPDATE SET
          username = excluded.username,
          first_name = excluded.first_name
      `).bind(
        id,
        user.username || null,
        user.first_name || null
      ).run();

      if (url.pathname === "/api/me" && request.method === "GET") {
        const profile = await env.DB.prepare(`
          SELECT telegram_id, username, first_name,
                 balance_stars, created_at
          FROM users
          WHERE telegram_id = ?
        `).bind(id).first();

        return json({
          success: true,
          user: profile
        });
      }

      if (url.pathname === "/api/gifts" && request.method === "GET") {
        const result = await env.DB.prepare(`
          SELECT id, gift_name, image_url,
                 gift_value, created_at
          FROM gifts
          WHERE telegram_id = ?
          ORDER BY id DESC
        `).bind(id).all();

        return json({
          success: true,
          gifts: result.results
        });
      }

      if (
        url.pathname === "/api/transactions" &&
        request.method === "GET"
      ) {
        const result = await env.DB.prepare(`
          SELECT id, type, amount,
                 description, created_at
          FROM transactions
          WHERE telegram_id = ?
          ORDER BY id DESC
          LIMIT 50
        `).bind(id).all();

        return json({
          success: true,
          transactions: result.results
        });
      }

      return json({ error: "Not found" }, 404);

    } catch (error) {
      console.error("CashUP API error:", error);

      return json({
        error: "Internal server error"
      }, 500);
    }
  }
};
