import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const TOKEN_ISSUER = "sshstar-ssh-sync";
const DEFAULT_TOKEN_TTL_SECONDS = 15 * 60;
const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_MAX_CIPHERTEXT_BYTES = 16 * 1024 * 1024;
// 给请求中的 JSON 字段留出额外空间。
const BODY_METADATA_ALLOWANCE_BYTES = 64 * 1024;
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 256;
const SCRYPT_COST = 32768;
const SCRYPT_BLOCK_SIZE = 8;
const SCRYPT_PARALLELIZATION = 1;
const SCRYPT_KEY_LENGTH = 32;
const SCRYPT_MAX_MEMORY = 64 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

const base64UrlJson = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

const derivePassword = (password, salt, cost = SCRYPT_COST, blockSize = SCRYPT_BLOCK_SIZE, parallelization = SCRYPT_PARALLELIZATION) =>
  new Promise((resolvePromise, rejectPromise) => {
    scrypt(password, salt, SCRYPT_KEY_LENGTH, {
      N: cost,
      r: blockSize,
      p: parallelization,
      maxmem: SCRYPT_MAX_MEMORY,
    }, (error, key) => {
      if (error) rejectPromise(error);
      else resolvePromise(key);
    });
  });

async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derivePassword(password, salt);
  return [
    "scrypt",
    "v1",
    SCRYPT_COST,
    SCRYPT_BLOCK_SIZE,
    SCRYPT_PARALLELIZATION,
    salt.toString("base64url"),
    key.toString("base64url"),
  ].join("$");
}

async function verifyPassword(password, encodedHash) {
  const parts = typeof encodedHash === "string" ? encodedHash.split("$") : [];
  const validFormat = parts.length === 7 && parts[0] === "scrypt" && parts[1] === "v1";
  const cost = validFormat ? Number.parseInt(parts[2], 10) : SCRYPT_COST;
  const blockSize = validFormat ? Number.parseInt(parts[3], 10) : SCRYPT_BLOCK_SIZE;
  const parallelization = validFormat ? Number.parseInt(parts[4], 10) : SCRYPT_PARALLELIZATION;
  const validParameters = Number.isInteger(cost)
    && cost >= 16384
    && cost <= SCRYPT_COST
    && Number.isInteger(blockSize)
    && blockSize === SCRYPT_BLOCK_SIZE
    && Number.isInteger(parallelization)
    && parallelization >= 1
    && parallelization <= 4;

  let salt = Buffer.alloc(16);
  let expected = Buffer.alloc(SCRYPT_KEY_LENGTH);
  if (validFormat && validParameters) {
    try {
      salt = Buffer.from(parts[5], "base64url");
      expected = Buffer.from(parts[6], "base64url");
    } catch {
      return false;
    }
  }

  const actual = await derivePassword(
    password,
    salt.length > 0 ? salt : Buffer.alloc(16),
    validParameters ? cost : SCRYPT_COST,
    validParameters ? blockSize : SCRYPT_BLOCK_SIZE,
    validParameters ? parallelization : SCRYPT_PARALLELIZATION,
  );
  return validFormat
    && validParameters
    && expected.length === actual.length
    && timingSafeEqual(expected, actual);
}

function createToken(user, sessionId, secret, ttlSeconds, nowSeconds) {
  const header = base64UrlJson({ alg: "HS256", typ: "JWT" });
  const payload = base64UrlJson({
    iss: TOKEN_ISSUER,
    sub: user.id,
    sid: sessionId,
    email: user.email,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  });
  const unsigned = `${header}.${payload}`;
  const signature = createHmac("sha256", secret).update(unsigned).digest("base64url");
  return `${unsigned}.${signature}`;
}

function verifyToken(token, secret, nowSeconds, { allowExpired = false } = {}) {
  if (typeof token !== "string") throw new HttpError(401, "登录令牌无效或已过期");
  const parts = token.split(".");
  if (parts.length !== 3) throw new HttpError(401, "登录令牌无效或已过期");

  const unsigned = `${parts[0]}.${parts[1]}`;
  const expected = createHmac("sha256", secret).update(unsigned).digest();
  let actual;
  let payload;
  try {
    actual = Buffer.from(parts[2], "base64url");
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new HttpError(401, "登录令牌无效或已过期");
  }

  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new HttpError(401, "登录令牌无效或已过期");
  }
  if (payload?.iss !== TOKEN_ISSUER
    || !Number.isInteger(payload.sub)
    || typeof payload.sid !== "string"
    || payload.sid.length === 0
    || !Number.isInteger(payload.exp)
    || (!allowExpired && payload.exp <= nowSeconds)) {
    throw new HttpError(401, "登录令牌无效或已过期");
  }
  return payload;
}

function normalizeEmail(value) {
  if (typeof value !== "string") throw new HttpError(400, "请输入有效的邮箱地址");
  const email = value.trim().toLocaleLowerCase("en-US");
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "请输入有效的邮箱地址");
  }
  return email;
}

function validatePassword(value) {
  if (typeof value !== "string") throw new HttpError(400, "密码至少需要 8 位");
  const length = Array.from(value).length;
  if (length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH) {
    throw new HttpError(400, `密码长度必须为 ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} 位`);
  }
  return value;
}

async function readJson(request, maxBodyBytes) {
  const contentLength = Number.parseInt(request.headers["content-length"] ?? "0", 10);
  if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
    throw new HttpError(413, "请求内容过大");
  }

  const chunks = [];
  let totalBytes = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    totalBytes += chunk.length;
    if (totalBytes > maxBodyBytes) tooLarge = true;
    else chunks.push(chunk);
  }
  if (tooLarge) throw new HttpError(413, "请求内容过大");
  if (totalBytes === 0) throw new HttpError(400, "请求正文不能为空");

  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value;
  } catch {
    throw new HttpError(400, "请求正文不是有效的 JSON 对象");
  }
}

function sendJson(response, status, body, extraHeaders = {}) {
  const headers = {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    ...extraHeaders,
  };
  response.writeHead(status, headers);
  response.end(JSON.stringify(body));
}

function sendEmpty(response, status, headers = {}) {
  response.writeHead(status, {
    ...headers,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end();
}

function validateExpectedUpdatedAt(body) {
  if (!Object.hasOwn(body, "expectedUpdatedAt")) return { supplied: false, value: undefined };
  if (body.expectedUpdatedAt !== null
    && (!Number.isSafeInteger(body.expectedUpdatedAt) || body.expectedUpdatedAt < 0)) {
    throw new HttpError(400, "expectedUpdatedAt 必须是 null 或非负整数版本");
  }
  return { supplied: true, value: body.expectedUpdatedAt ?? undefined };
}

function assertSnapshotVersion(expected, snapshot) {
  if (!expected.supplied) return;
  const currentUpdatedAt = snapshot?.updated_at;
  if (currentUpdatedAt !== expected.value) {
    throw new HttpError(409, "云端数据已被其他设备更新，请重新拉取后合并", {
      "x-sshstar-current-version": String(currentUpdatedAt ?? "none"),
    });
  }
}

const nextSnapshotVersion = (requested, snapshot) => Math.max(
  requested,
  (snapshot?.updated_at ?? -1) + 1,
);

function createRateLimiter(maxAttempts, windowMs) {
  const buckets = new Map();
  return (key, nowMs) => {
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= nowMs) {
      bucket = { count: 0, resetAt: nowMs + windowMs };
      buckets.set(key, bucket);
    }
    if (bucket.count >= maxAttempts) {
      return Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000));
    }
    bucket.count += 1;
    if (buckets.size > 10000) {
      for (const [bucketKey, value] of buckets) {
        if (value.resetAt <= nowMs) buckets.delete(bucketKey);
      }
    }
    return 0;
  };
}

function openDatabase(databasePath) {
  if (databasePath !== ":memory:") mkdirSync(dirname(resolve(databasePath)), { recursive: true });
  const database = new DatabaseSync(databasePath);
  database.exec("PRAGMA foreign_keys = ON");
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec("PRAGMA journal_mode = WAL");
  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS sync_snapshots (
      user_id INTEGER PRIMARY KEY,
      ciphertext TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      stored_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS sync_generations (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      generation TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS sync_conversations (
      revision INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL,
      ciphertext TEXT,
      UNIQUE(user_id, conversation_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS conversation_changes ON sync_conversations(user_id, revision);

    CREATE TABLE IF NOT EXISTS key_snapshots (
      user_id INTEGER PRIMARY KEY,
      ciphertext TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      stored_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS refresh_sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS refresh_sessions_expiry ON refresh_sessions(expires_at);
  `);
  return database;
}

export function createSyncServer({
  databasePath = "./data/sshstar-sync.sqlite",
  tokenSecret,
  tokenTtlSeconds = DEFAULT_TOKEN_TTL_SECONDS,
  refreshTokenTtlSeconds = DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
  maxCiphertextBytes = DEFAULT_MAX_CIPHERTEXT_BYTES,
  authRateLimit = 10,
  authRateWindowMs = 15 * 60 * 1000,
  trustProxy = false,
  now = () => Date.now(),
} = {}) {
  if (typeof tokenSecret !== "string" || Buffer.byteLength(tokenSecret) < 32) {
    throw new Error("SSHSTAR_SYNC_TOKEN_SECRET 必须至少包含 32 字节");
  }
  if (tokenSecret.trim() === "replace-with-at-least-32-random-bytes") {
    throw new Error("PORTICO_SYNC_TOKEN_SECRET 不能使用示例占位值，请生成随机密钥");
  }
  if (!Number.isInteger(tokenTtlSeconds) || tokenTtlSeconds <= 0) {
    throw new Error("tokenTtlSeconds 必须是正整数");
  }
  if (!Number.isInteger(refreshTokenTtlSeconds) || refreshTokenTtlSeconds <= 0) {
    throw new Error("refreshTokenTtlSeconds 必须是正整数");
  }

  const database = openDatabase(databasePath);
  const findUserByEmail = database.prepare("SELECT id, email, password_hash FROM users WHERE email = ?");
  const findUserById = database.prepare("SELECT id, email FROM users WHERE id = ?");
  const insertUser = database.prepare("INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)");
  const findRefreshSession = database.prepare("SELECT user_id, token_hash, expires_at FROM refresh_sessions WHERE id = ?");
  const insertRefreshSession = database.prepare("INSERT INTO refresh_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)");
  const renewRefreshSession = database.prepare("UPDATE refresh_sessions SET expires_at = ? WHERE id = ?");
  const deleteExpiredSessions = database.prepare("DELETE FROM refresh_sessions WHERE expires_at <= ?");
  const findSnapshot = database.prepare("SELECT ciphertext, updated_at FROM sync_snapshots WHERE user_id = ?");
  const deleteSnapshot = database.prepare("DELETE FROM sync_snapshots WHERE user_id = ?");
  const saveSnapshot = database.prepare(`
    INSERT INTO sync_snapshots (user_id, ciphertext, updated_at, stored_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      ciphertext = excluded.ciphertext,
      updated_at = excluded.updated_at,
      stored_at = excluded.stored_at
  `);
  const findVersion = database.prepare("SELECT updated_at FROM sync_snapshots WHERE user_id = ?");
  const newGeneration = database.prepare("INSERT OR IGNORE INTO sync_generations VALUES (?, ?)");
  const findGeneration = database.prepare("SELECT generation FROM sync_generations WHERE user_id = ?");
  const deleteGeneration = database.prepare("DELETE FROM sync_generations WHERE user_id = ?");
  const deleteConversations = database.prepare("DELETE FROM sync_conversations WHERE user_id = ?");
  const latestConversation = database.prepare("SELECT MAX(revision) AS revision FROM sync_conversations WHERE user_id = ?");
  const changedConversations = database.prepare(`
    SELECT conversation_id AS id, revision, ciphertext IS NULL AS deleted
    FROM sync_conversations WHERE user_id = ? AND revision > ? ORDER BY revision LIMIT 256
  `);
  const findConversation = database.prepare("SELECT revision, ciphertext FROM sync_conversations WHERE user_id = ? AND conversation_id = ?");
  const conversationVersion = database.prepare("SELECT revision AS updated_at, ciphertext IS NULL AS deleted FROM sync_conversations WHERE user_id = ? AND conversation_id = ?");
  // REPLACE allocates a fresh revision even when the same ID is edited or deleted.
  const writeConversation = database.prepare("INSERT OR REPLACE INTO sync_conversations (user_id, conversation_id, ciphertext) VALUES (?, ?, ?)");
  const resetConversations = (userId) => {
    deleteConversations.run(userId);
    deleteGeneration.run(userId);
  };
  const transaction = (write) => {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  };
  const requireGeneration = (userId, generation) => {
    if (!generation || generation !== findGeneration.get(userId)?.generation) {
      throw new HttpError(409, "云端会话存储已重置，请重新同步");
    }
  };
  const findKeySnapshot = database.prepare("SELECT ciphertext, updated_at FROM key_snapshots WHERE user_id = ?");
  const deleteKeySnapshot = database.prepare("DELETE FROM key_snapshots WHERE user_id = ?");
  const saveKeySnapshot = database.prepare(`
    INSERT INTO key_snapshots (user_id, ciphertext, updated_at, stored_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      ciphertext = excluded.ciphertext,
      updated_at = excluded.updated_at,
      stored_at = excluded.stored_at
  `);
  const takeAuthAttempt = createRateLimiter(authRateLimit, authRateWindowMs);
  const maxBodyBytes = maxCiphertextBytes + BODY_METADATA_ALLOWANCE_BYTES;
  // 登录、注册和续期在允许大文件上传时仍按默认大小限制请求。
  const maxAuthBodyBytes = Number.isFinite(maxBodyBytes)
    ? maxBodyBytes
    : DEFAULT_MAX_CIPHERTEXT_BYTES + BODY_METADATA_ALLOWANCE_BYTES;

  const hashRefreshToken = (token) => createHash("sha256").update(token).digest("hex");
  const tokenResponse = (user, sessionId, refreshToken, nowSeconds) => ({
    token: createToken(user, sessionId, tokenSecret, tokenTtlSeconds, nowSeconds),
    refreshToken,
    expiresAt: nowSeconds + tokenTtlSeconds,
    refreshExpiresAt: nowSeconds + refreshTokenTtlSeconds,
    email: user.email,
  });
  const createSession = (user, nowSeconds) => {
    const sessionId = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    deleteExpiredSessions.run(nowSeconds);
    insertRefreshSession.run(sessionId, user.id, hashRefreshToken(refreshToken), nowSeconds + refreshTokenTtlSeconds);
    return tokenResponse(user, sessionId, refreshToken, nowSeconds);
  };

  const authenticate = (request) => {
    const authorization = request.headers.authorization ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (!match) throw new HttpError(401, "请先登录同步账号");
    const payload = verifyToken(match[1], tokenSecret, Math.floor(now() / 1000));
    const user = findUserById.get(payload.sub);
    if (!user) throw new HttpError(401, "登录令牌无效或已过期");
    return user;
  };

  const handleAuth = async (request, response, path) => {
    const forwardedFor = trustProxy ? request.headers["x-forwarded-for"] : undefined;
    const forwardedAddress = (Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor)
      ?.split(",", 1)[0]
      ?.trim();
    const clientAddress = forwardedAddress || request.socket.remoteAddress || "unknown";
    const retryAfter = takeAuthAttempt(`${clientAddress}:${path}`, now());
    if (retryAfter > 0) {
      throw new HttpError(429, "登录尝试过于频繁，请稍后再试", { "retry-after": String(retryAfter) });
    }

    const body = await readJson(request, maxAuthBodyBytes);
    const nowSeconds = Math.floor(now() / 1000);
    if (path === "/auth/refresh") {
      // Only this endpoint accepts expired access tokens. Both tokens must belong
      // to the same server-issued session, even for two logins to one account.
      const payload = verifyToken(body.accessToken, tokenSecret, nowSeconds, { allowExpired: true });
      const session = findRefreshSession.get(payload.sid);
      const user = findUserById.get(payload.sub);
      if (typeof body.refreshToken !== "string" || body.refreshToken.length !== 43
        || !session || session.user_id !== payload.sub || session.expires_at <= nowSeconds || !user
        || !timingSafeEqual(Buffer.from(session.token_hash, "hex"), Buffer.from(hashRefreshToken(body.refreshToken), "hex"))) {
        throw new HttpError(401, "刷新令牌无效或已过期，请重新登录");
      }
      // Keep the refresh token stable so a lost response or failed local vault
      // write cannot strand the client. Successful refreshes extend its lifetime.
      renewRefreshSession.run(nowSeconds + refreshTokenTtlSeconds, payload.sid);
      sendJson(response, 200, tokenResponse(user, payload.sid, body.refreshToken, nowSeconds));
      return;
    }
    const email = normalizeEmail(body.email);
    const password = validatePassword(body.password);

    if (path === "/auth/register") {
      if (findUserByEmail.get(email)) throw new HttpError(409, "该邮箱已注册");
      const passwordHash = await hashPassword(password);
      let result;
      try {
        result = insertUser.run(email, passwordHash, nowSeconds);
      } catch (error) {
        if (String(error?.code ?? "").startsWith("ERR_SQLITE_CONSTRAINT")) {
          throw new HttpError(409, "该邮箱已注册");
        }
        throw error;
      }
      const user = { id: Number(result.lastInsertRowid), email };
      sendJson(response, 201, createSession(user, nowSeconds));
      return;
    }

    const user = findUserByEmail.get(email);
    const passwordMatches = await verifyPassword(password, user?.password_hash);
    if (!user || !passwordMatches) throw new HttpError(401, "邮箱或密码错误");
    sendJson(response, 200, createSession(user, nowSeconds));
  };

  const handleRequest = async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;

    if (request.method === "GET" && path === "/healthz") {
      sendJson(response, 200, { status: "ok" });
      return;
    }
    if (request.method === "POST" && (path === "/auth/register" || path === "/auth/login" || path === "/auth/refresh")) {
      await handleAuth(request, response, path);
      return;
    }
    if (path === "/sync/version" && request.method === "GET") {
      const { id } = authenticate(request);
      if (!findGeneration.get(id)) newGeneration.run(id, randomBytes(16).toString("hex"));
      sendJson(response, 200, {
        protocol: 2,
        generation: findGeneration.get(id).generation,
        dataVersion: findVersion.get(id)?.updated_at ?? null,
        conversationVersion: latestConversation.get(id).revision ?? 0,
      });
      return;
    }
    if (path === "/sync/conversations/changes" && request.method === "GET") {
      const { id } = authenticate(request);
      requireGeneration(id, request.headers["x-sshstar-generation"]);
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, "无效的会话版本");
      const changes = changedConversations.all(id, after).map(row => ({ ...row, deleted: Boolean(row.deleted) }));
      sendJson(response, 200, { changes });
      return;
    }
    if (path.startsWith("/sync/conversations/")) {
      const userId = authenticate(request).id;
      const id = path.slice("/sync/conversations/".length);
      if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id) || id === "changes") throw new HttpError(400, "无效的会话 ID");
      const generation = request.headers["x-sshstar-generation"];
      if (request.method === "GET") {
        requireGeneration(userId, generation);
        const row = findConversation.get(userId, id);
        if (!row) throw new HttpError(404, "会话不存在");
        sendJson(response, 200, { id, revision: row.revision, ciphertext: row.ciphertext });
        return;
      }
      if (request.method !== "PUT" && request.method !== "DELETE") throw new HttpError(405, "请求方法不受支持");
      const body = await readJson(request, maxBodyBytes);
      const expected = validateExpectedUpdatedAt(body);
      if (!expected.supplied) throw new HttpError(400, "缺少会话版本");
      const ciphertext = request.method === "DELETE" ? null : body.ciphertext;
      if (request.method === "PUT") {
        if (typeof ciphertext !== "string" || !ciphertext.trim()) throw new HttpError(400, "会话密文不能为空");
        if (Buffer.byteLength(ciphertext) > maxCiphertextBytes) throw new HttpError(413, "会话密文过大");
      }
      const revision = transaction(() => {
        requireGeneration(userId, generation);
        const current = conversationVersion.get(userId, id);
        assertSnapshotVersion(expected, current);
        if (current?.deleted) {
          if (ciphertext !== null) throw new HttpError(409, "该会话已删除");
          return current.updated_at;
        }
        return writeConversation.run(userId, id, ciphertext).lastInsertRowid;
      });
      sendJson(response, 200, { revision });
      return;
    }
    if (path === "/sync/data" && request.method === "GET") {
      const user = authenticate(request);
      const snapshot = findSnapshot.get(user.id);
      if (!snapshot) throw new HttpError(404, "该账号还没有同步快照");
      sendJson(response, 200, { ciphertext: snapshot.ciphertext, updatedAt: snapshot.updated_at });
      return;
    }
    if (path === "/sync/data" && request.method === "PUT") {
      const user = authenticate(request);
      const body = await readJson(request, maxBodyBytes);
      if (typeof body.ciphertext !== "string" || body.ciphertext.trim().length === 0) {
        throw new HttpError(400, "ciphertext 必须是非空字符串");
      }
      if (Buffer.byteLength(body.ciphertext) > maxCiphertextBytes) {
        throw new HttpError(413, "同步密文过大");
      }
      if (!Number.isSafeInteger(body.updatedAt) || body.updatedAt < 0) {
        throw new HttpError(400, "updatedAt 必须是非负整数时间戳");
      }
      const updatedAt = transaction(() => {
        const current = findVersion.get(user.id);
        assertSnapshotVersion(validateExpectedUpdatedAt(body), current);
        const version = nextSnapshotVersion(body.updatedAt, current);
        if (!Number.isSafeInteger(version)) throw new HttpError(400, "版本号超出范围");
        saveSnapshot.run(user.id, body.ciphertext, version, Math.floor(now() / 1000));
        if (body.clearConversations === true) resetConversations(user.id);
        return version;
      });
      sendEmpty(response, 204, { "x-sshstar-current-version": String(updatedAt) });
      return;
    }
    if (path === "/sync/data" && request.method === "DELETE") {
      const user = authenticate(request);
      transaction(() => {
        deleteSnapshot.run(user.id);
        resetConversations(user.id);
      });
      sendEmpty(response, 204);
      return;
    }
    if (path === "/sync/keys" && request.method === "GET") {
      const user = authenticate(request);
      const snapshot = findKeySnapshot.get(user.id);
      if (!snapshot) throw new HttpError(404, "该账号还没有密钥备份");
      sendJson(response, 200, { ciphertext: snapshot.ciphertext, updatedAt: snapshot.updated_at });
      return;
    }
    if (path === "/sync/keys" && request.method === "PUT") {
      const user = authenticate(request);
      const body = await readJson(request, maxBodyBytes);
      if (typeof body.ciphertext !== "string" || body.ciphertext.trim().length === 0) {
        throw new HttpError(400, "ciphertext 必须是非空字符串");
      }
      if (Buffer.byteLength(body.ciphertext) > maxCiphertextBytes) {
        throw new HttpError(413, "密钥备份密文过大");
      }
      if (!Number.isSafeInteger(body.updatedAt) || body.updatedAt < 0) {
        throw new HttpError(400, "updatedAt 必须是非负整数时间戳");
      }
      const currentSnapshot = findKeySnapshot.get(user.id);
      assertSnapshotVersion(validateExpectedUpdatedAt(body), currentSnapshot);
      const updatedAt = nextSnapshotVersion(body.updatedAt, currentSnapshot);
      saveKeySnapshot.run(user.id, body.ciphertext, updatedAt, Math.floor(now() / 1000));
      sendEmpty(response, 204);
      return;
    }
    if (path === "/sync/keys" && request.method === "DELETE") {
      const user = authenticate(request);
      deleteKeySnapshot.run(user.id);
      sendEmpty(response, 204);
      return;
    }
    if (path === "/sync" && request.method === "DELETE") {
      const user = authenticate(request);
      transaction(() => {
        deleteSnapshot.run(user.id);
        resetConversations(user.id);
        deleteKeySnapshot.run(user.id);
      });
      sendEmpty(response, 204);
      return;
    }

    if (path === "/auth/register" || path === "/auth/login" || path === "/auth/refresh" || path === "/sync" || path === "/sync/data" || path === "/sync/keys") {
      throw new HttpError(405, "请求方法不受支持");
    }
    throw new HttpError(404, "接口不存在");
  };

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error) => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(response, error.status, { message: error.message }, error.headers);
        return;
      }
      console.error("[sshstar-sync] request failed", error);
      sendJson(response, 500, { message: "服务器内部错误" });
    });
  });

  server.on("clientError", (_error, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  return {
    server,
    async close() {
      if (server.listening) {
        await new Promise((resolvePromise, rejectPromise) => {
          server.close((error) => error ? rejectPromise(error) : resolvePromise());
        });
      }
      database.close();
    },
  };
}
