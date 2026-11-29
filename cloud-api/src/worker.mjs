import { Buffer } from "node:buffer";
import {
  allowedEmail,
  canonical,
  roleFor,
  isAdminEmail,
  checkProfile,
  hash,
  signToken,
  verifyToken,
  publicUser,
  publicDocument,
} from "./security.mjs";
import { sendCodeEmail } from "./mail.mjs";
import { drive } from "./drive.mjs";
import {
  CATEGORIES,
  listDocuments,
  findDocument,
  readDocument,
  uploadDocument,
  ingest,
  profileMarkdown,
  syncProfiles,
} from "./library.mjs";
import { aiProvider, chatAnswer } from "./chat.mjs";
import { adminPage, alert, guardAfter, guardCheck } from "./ai-guard.mjs";
const cookieName = "wikinb_kcis_session",
  days = 7 * 86400;
const fail = (status, message) => {
  throw Object.assign(Error(message), { status });
};
function cookie(token, clear = false) {
  return (
    cookieName +
    "=" +
    token +
    "; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=" +
    (clear ? 0 : days)
  );
}
function payload(user, sid) {
  return {
    ...publicUser(user),
    sub: user.email,
    email: user.email,
    authType: "email-otp",
    sid,
  };
}
async function getUser(env, email) {
  const row = await env.DB.prepare("SELECT data FROM users WHERE email=?")
    .bind(email)
    .first();
  return row ? JSON.parse(row.data) : null;
}
export async function authenticated(request, env) {
  const raw = (request.headers.get("Cookie") || "")
      .split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith(cookieName + "="))
      ?.slice(cookieName.length + 1),
    bearer = (request.headers.get("Authorization") || "").replace(
      /^Bearer /,
      "",
    );
  // Try the Bearer token the page sends first, then the cookie. Safari and other browsers block this cross-site
  // cookie, and a stale cookie (or a stale stored token) must not lock out a valid one: phones bounced back to
  // signed-out when an old cookie was checked instead of the fresh token.
  let claim = null,
    reason = "Sign in with your school email.";
  for (const token of [bearer, raw]) {
    if (!token) continue;
    const candidate = await verifyToken(token, env.SESSION_SECRET);
    if (!candidate || !allowedEmail(candidate.email, env)) continue;
    if (!candidate.sid) {
      reason = "Please verify your email again for the cloud service.";
      continue;
    }
    const session = await env.DB.prepare(
      "SELECT email FROM sessions WHERE id=? AND expires_at>?",
    )
      .bind(candidate.sid, Date.now())
      .first();
    if (!session || session.email !== candidate.email) {
      reason = "Please sign in again.";
      continue;
    }
    claim = candidate;
    break;
  }
  if (!claim) fail(401, reason);
  const user = await getUser(env, claim.email);
  if (!user?.verifiedAt) fail(401, "Email verification required.");
  return { user, sid: claim.sid };
}
export async function rate(env, key, max, period) {
  const bucket = Math.floor(Date.now() / period),
    row = await env.DB.prepare(
      "INSERT INTO limits(key,count,expires_at) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1 WHERE count<? RETURNING count",
    )
      .bind(key + ":" + bucket, (bucket + 1) * period, max)
      .first();
  if (!row) fail(429, "Too many requests. Please try again later.");
}
async function input(request, max = 100000) {
  if (!request.headers.get("Content-Type")?.startsWith("application/json"))
    fail(415, "Use JSON.");
  if (Number(request.headers.get("Content-Length") || 0) > max)
    fail(413, "Request too large.");
  const reader = request.body?.getReader();
  let size = 0,
    parts = [];
  if (reader)
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        await reader.cancel();
        fail(413, "Request too large.");
      }
      parts.push(value);
    }
  let body;
  try {
    body = JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    fail(400, "Invalid request.");
  }
  if (!body || Array.isArray(body) || typeof body !== "object")
    fail(400, "Invalid request.");
  return body;
}
async function firstUser(env, email) {
  let user = await getUser(env, email);
  const now = new Date().toISOString();
  if (!user) {
    const role = roleFor(email, env),
      base = email.split("@")[0];
    let nickname = base;
    for (let n = 1; n < 10000; n++) {
      nickname = n === 1 ? base : base + "_" + n;
      try {
        user = {
          email,
          name: nickname,
          nickname,
          department: role === "student" ? "學生" : "教職員",
          role,
          authType: "email-otp",
          teacherId: "",
          teacherIds: [],
          createdAt: now,
          updatedAt: now,
          verifiedAt: now,
          lastLoginAt: now,
        };
        await env.DB.prepare(
          "INSERT INTO users(email,nickname_key,data) VALUES(?,?,?)",
        )
          .bind(email, canonical(nickname), JSON.stringify(user))
          .run();
        break;
      } catch (error) {
        const same = await getUser(env, email);
        if (same) {
          user = same;
          break;
        }
        if (!String(error).includes("UNIQUE")) throw error;
      }
    }
  }
  if (!user) throw Error("Could not create account.");
  user.verifiedAt = now;
  user.lastLoginAt = now;
  user.authType = "email-otp";
  user.role =
    isAdminEmail(email, env)
      ? "admin"
      : ["teacher", "student"].includes(user.role)
        ? user.role
        : roleFor(email, env);
  await env.DB.prepare("UPDATE users SET data=? WHERE email=?")
    .bind(JSON.stringify(user), email)
    .run();
  return user;
}
async function changeProfile(env, user, body, sid) {
  const checked = checkProfile(body.nickname, body.department);
  if (body.expectedRevision !== user.updatedAt)
    fail(409, "Account changed. Reopen it and try again.");
  const revision = new Date(
      Math.max(Date.now(), Date.parse(user.updatedAt || 0) + 1),
    ).toISOString(),
    next = {
      ...user,
      ...checked,
      name: checked.nickname,
      nicknameCustomized: true,
      updatedAt: revision,
    },
    subject = await hash("account:" + user.email),
    rows = (
      await env.DB.prepare(
        "SELECT * FROM documents WHERE owner_email=? OR owner_subject=?",
      )
        .bind(user.email, subject)
        .all()
    ).results;
  const statements = [
    env.DB.prepare(
      "UPDATE users SET nickname_key=?,data=? WHERE email=? AND json_extract(data,'$.updatedAt')=?",
    ).bind(
      canonical(next.nickname),
      JSON.stringify(next),
      user.email,
      user.updatedAt,
    ),
  ];
  for (const row of rows) {
    const meta = JSON.parse(row.metadata),
      previous = meta.accountKeywords || [
        meta.uploader,
        meta.department || (meta.role === "students" ? "學生" : "教職員"),
      ];
    meta.uploader = next.nickname;
    meta.department = next.department;
    meta.accountKeywords = [next.nickname, next.department];
    meta.keywords = [
      ...new Set([
        ...meta.accountKeywords,
        ...(meta.keywords || []).filter((word) => !previous.includes(word)),
      ]),
    ];
    meta.profileUpdatedAt = revision;
    const markdown = profileMarkdown(row.markdown, meta);
    statements.push(
      env.DB.prepare(
        "INSERT INTO revisions(id,document_id,metadata,markdown,created_at) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM users WHERE email=? AND json_extract(data,'$.updatedAt')=?)",
      ).bind(
        crypto.randomUUID(),
        row.id,
        row.metadata,
        row.markdown,
        revision,
        user.email,
        revision,
      ),
    );
    statements.push(
      env.DB.prepare(
        "UPDATE documents SET metadata=?,markdown=? WHERE id=? AND EXISTS(SELECT 1 FROM users WHERE email=? AND json_extract(data,'$.updatedAt')=?)",
      ).bind(JSON.stringify(meta), markdown, row.id, user.email, revision),
    );
    statements.push(
      env.DB.prepare(
        "INSERT OR REPLACE INTO sync_jobs(id,document_id,kind,payload) SELECT ?,?,'profile','{}' WHERE EXISTS(SELECT 1 FROM users WHERE email=? AND json_extract(data,'$.updatedAt')=?)",
      ).bind("profile:" + row.id, row.id, user.email, revision),
    );
  }
  statements.push(
    env.DB.prepare(
      "INSERT OR REPLACE INTO sync_jobs(id,kind,payload) SELECT ?,'forum',? WHERE EXISTS(SELECT 1 FROM users WHERE email=? AND json_extract(data,'$.updatedAt')=?)",
    ).bind(
      "forum:" + subject,
      JSON.stringify({ email: user.email }),
      user.email,
      revision,
    ),
  );
  let results;
  try {
    results = await env.DB.batch(statements);
  } catch (error) {
    if (String(error).includes("UNIQUE"))
      fail(409, "This name is already used by another account.");
    throw error;
  }
  if (!results[0].meta.changes)
    fail(409, "Account changed. Reopen it and try again.");
  const pending = (
    await env.DB.prepare("SELECT kind FROM sync_jobs WHERE id=? OR id LIKE ?")
      .bind("forum:" + subject, "profile:%")
      .all()
  ).results;
  return {
    user: publicUser(next),
    token: await signToken(payload(next, sid), env.SESSION_SECRET),
    sync: {
      library: pending.some((r) => r.kind === "profile")
        ? "pending"
        : "complete",
      forum: pending.some((r) => r.kind === "forum") ? "pending" : "complete",
    },
  };
}
export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin"),
      allowed = (env.FRONTEND_ORIGINS || "").split(",").map((s) => s.trim()),
      headers = {
        Vary: "Origin",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        ...(origin && allowed.includes(origin)
          ? {
              "Access-Control-Allow-Origin": origin,
              "Access-Control-Allow-Credentials": "true",
              "Access-Control-Allow-Headers": "Content-Type, Authorization",
              "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
            }
          : {}),
      };
    const json = (value, status = 200, extra = {}) =>
      new Response(JSON.stringify(value), {
        status,
        headers: {
          ...headers,
          "Content-Type": "application/json; charset=utf-8",
          ...extra,
        },
      });
    try {
      if (origin && !allowed.includes(origin)) fail(403, "Origin not allowed.");
      if (request.method === "OPTIONS")
        return new Response(null, { status: 204, headers });
      const url = new URL(request.url),
        path = url.pathname,
        method = request.method;
      if (path === "/admin/ai") return await adminPage(request, env);
      // other KCIS AI services (e.g. the AI-901 assistant) report trips here so one mail reaches the admin
      if (path === "/api/internal/ai-alert" && method === "POST") {
        if (!env.AI_ALERT_KEY || request.headers.get("X-Alert-Key") !== env.AI_ALERT_KEY) return new Response("forbidden", { status: 403 });
        const b = await request.json().catch(() => ({}));
        await alert(env, String(b.key || "external").slice(0, 60), String(b.subject || "AI 警示").slice(0, 120), String(b.text || "").slice(0, 2000));
        return new Response(null, { status: 204 });
      }
      if (path === "/api/health" && method === "GET") {
        await env.DB.prepare("SELECT 1 FROM users LIMIT 1").first();
        return json({
          ok: true,
          hosting: "cloudflare-worker",
          localDependency: false,
          driveConfigured: !!env.GOOGLE_SERVICE_ACCOUNT_JSON,
          mailConfigured: !!(env.SMTP_USER && env.SMTP_PASS),
          aiProvider: aiProvider(env),
          conversion: false,
        });
      }
      if (path === "/api/auth/config" && method === "GET")
        return json({
          ok: true,
          emailOtp: true,
          allowedDomains: (env.ALLOWED_EMAIL_DOMAINS || "").split(","),
          smtpConfigured: !!env.SMTP_PASS,
          conversion: false,
          uploadFormats: ["md"],
          maxUploadBytes: 1048576,
        });
      if (path === "/api/auth/send-code" && method === "POST") {
        const body = await input(request),
          email = canonical(body.email);
        if (!allowedEmail(email, env))
          fail(403, "Use an approved school email.");
        await rate(
          env,
          "otp-ip:" +
            (await hash(
              (request.headers.get("CF-Connecting-IP") || "unknown") +
                ":" +
                env.SESSION_SECRET,
            )),
          15,
          3600000,
        );
        await rate(env, "otp-email:" + (await hash(email)), 3, 3600000);
        await rate(env, "otp-global", 400, 86400000);
        const old = await env.DB.prepare(
          "SELECT sent_at FROM otp WHERE email=?",
        )
          .bind(email)
          .first();
        if (old && Date.now() - old.sent_at < 60000)
          fail(429, "Wait a minute before sending another code.");
        const random = new Uint32Array(1);
        crypto.getRandomValues(random);
        while (random[0] >= 4294800000) crypto.getRandomValues(random);
        const code = String(100000 + (random[0] % 900000)),
          digest = await hash(email + ":" + code + ":" + env.SESSION_SECRET),
          sentAt = Date.now();
        await env.DB.prepare(
          "INSERT INTO otp(email,digest,expires_at,attempts,sent_at) VALUES(?,?,?,0,?) ON CONFLICT(email) DO UPDATE SET digest=excluded.digest,expires_at=excluded.expires_at,attempts=0,sent_at=excluded.sent_at",
        )
          .bind(email, digest, sentAt + 600000, sentAt)
          .run();
        try {
          await sendCodeEmail(env, email, code);
        } catch (error) {
          await env.DB.prepare("DELETE FROM otp WHERE email=? AND digest=?")
            .bind(email, digest)
            .run();
          fail(503, "Could not send the verification email. Please try again.");
        }
        return json({ ok: true, sent: true, expiresIn: 600 });
      }
      if (path === "/api/auth/login-with-code" && method === "POST") {
        const body = await input(request),
          email = canonical(body.email),
          code = String(body.code || "").trim();
        if (!allowedEmail(email, env) || !/^\d{6}$/.test(code))
          fail(400, "Invalid email or verification code.");
        await rate(
          env,
          "verify-ip:" +
            (await hash(
              (request.headers.get("CF-Connecting-IP") || "unknown") +
                ":" +
                env.SESSION_SECRET,
            )),
          30,
          60000,
        );
        const attempt = await env.DB.prepare(
          "UPDATE otp SET attempts=attempts+1 WHERE email=? AND attempts<5 AND expires_at>? RETURNING digest",
        )
          .bind(email, Date.now())
          .first();
        if (
          !attempt ||
          attempt.digest !==
            (await hash(email + ":" + code + ":" + env.SESSION_SECRET))
        )
          fail(
            400,
            "Verification code is incorrect, expired or has too many attempts.",
          );
        const consumed = await env.DB.prepare(
          "DELETE FROM otp WHERE email=? AND digest=? RETURNING email",
        )
          .bind(email, attempt.digest)
          .first();
        if (!consumed) fail(400, "Verification code already used.");
        const user = await firstUser(env, email),
          sid = crypto.randomUUID();
        await env.DB.prepare(
          "INSERT INTO sessions(id,email,expires_at) VALUES(?,?,?)",
        )
          .bind(sid, email, Date.now() + days * 1000)
          .run();
        return json(
          {
            ok: true,
            user: publicUser(user),
            token: await signToken(payload(user, sid), env.SESSION_SECRET, days),
            admin: isAdminEmail(user.email, env),
          },
          200,
          {
            "Set-Cookie": cookie(
              await signToken(payload(user, sid), env.SESSION_SECRET, days),
            ),
          },
        );
      }
      if (
        path === "/api/library/forum-solutions" ||
        path === "/api/library/forum-articles"
      ) {
        if (method !== "POST") fail(405, "Method not allowed.");
        const secret =
          request.headers.get("X-WikiNB-Ingest") ||
          request.headers.get("X-WikiNB-Ingest-Secret") ||
          request.headers.get("Authorization")?.replace(/^Bearer /, "");
        if (
          !env.WIKINB_INGEST_SECRET ||
          !secret ||
          (await hash(secret)) !== (await hash(env.WIKINB_INGEST_SECRET))
        )
          fail(403, "Forbidden.");
        return json(
          await ingest(
            env,
            await input(request),
            path.endsWith("articles") ? "article" : "solution",
          ),
        );
      }
      const { user, sid } = await authenticated(request, env);
      if (path === "/api/auth/shared-session" && method === "GET")
        return json({
          user: publicUser(user),
          token: await signToken(payload(user, sid), env.SESSION_SECRET, days),
          admin: isAdminEmail(user.email, env),
        });
      if (path === "/api/auth/logout" && method === "POST") {
        await env.DB.prepare("DELETE FROM sessions WHERE id=?").bind(sid).run();
        return json({ ok: true }, 200, { "Set-Cookie": cookie("", true) });
      }
      if (path === "/api/auth/nickname" && method === "PATCH") {
        const result = await changeProfile(
          env,
          user,
          await input(request),
          sid,
        );
        ctx.waitUntil(syncProfiles(env));
        return json(result);
      }
      if (path === "/api/library" && method === "GET")
        return json({
          files: await listDocuments(env, user, url.searchParams),
          categories: CATEGORIES,
        });
      if (path === "/api/library/upload" && method === "POST") {
        await rate(env, "upload:" + (await hash(user.email)), 30, 3600000);
        return json(
          await uploadDocument(env, user, await input(request, 1450000)),
          201,
        );
      }
      const match = path.match(
        /^\/api\/library\/files\/([a-f0-9-]{36})(?:\/(markdown|download))?$/,
      );
      if (match && method === "GET") {
        if (!match[2]) return json(await readDocument(env, match[1]));
        const row = await findDocument(env, match[1]),
          meta = publicDocument(row),
          r = await drive(
            env,
            "files/" +
              (match[2] === "markdown"
                ? row.markdown_drive_id
                : row.original_drive_id) +
              "?alt=media&supportsAllDrives=true",
          );
        return new Response(r.body, {
          headers: {
            ...headers,
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Disposition":
              "attachment; filename*=UTF-8''" +
              encodeURIComponent(
                match[2] === "markdown"
                  ? meta.filename.replace(/\.[^.]+$/, ".md")
                  : meta.filename,
              ),
          },
        });
      }
      if (path === "/api/codex/models" && method === "GET")
        return json({
          ok: true,
          provider: aiProvider(env),
          configured: aiProvider(env) !== "none",
          mode: "api-key",
          defaultModel: env.OPENAI_API_KEY ? (env.OPENAI_MODEL_SMALL || "gpt-5.4-mini") : env.LLM_MODEL,
          defaultEffort: "default",
          models: [{ id: env.LLM_MODEL, label: "Default" }],
          efforts: [{ id: "default", label: "Default" }],
          tips: [],
        });
      if (path === "/api/codex/stop" && method === "POST")
        return json({ ok: true });
      if (
        (path === "/api/codex/chat" || path === "/api/library/chat") &&
        method === "POST"
      ) {
        await rate(env, "chat:" + (await hash(user.email)), 20, 3600000);
        const body = await input(request);
        if (
          path === "/api/library/chat" ||
          url.searchParams.get("stream") !== "1"
        )
          return json(await chatAnswer(env, body, user.role, user));
        const stream = new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder(),
              send = (value) =>
                controller.enqueue(
                  encoder.encode("data: " + JSON.stringify(value) + "\n\n"),
                );
            send({ type: "start", provider: "gemini", model: env.LLM_MODEL });
            const task = chatAnswer(env, body, user.role, user)
              .then((answer) => {
                send({ type: "delta", text: answer.answer });
                send({ type: "done", ...answer });
              })
              .catch((error) =>
                send({
                  type: "error",
                  error: error.message || "AI service is unavailable.",
                  code: error.code || "AI_UNAVAILABLE",
                  retryable: error.retryable ?? true,
                }),
              )
              .finally(() => controller.close());
            ctx.waitUntil(task);
          },
        });
        return new Response(stream, {
          headers: {
            ...headers,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
          },
        });
      }
      if (
        ["/api/wiki/catalog", "/api/wiki/list-all", "/api/wiki/list"].includes(
          path,
        ) &&
        method === "GET"
      )
        return json({ files: [] });
      fail(404, "Not found.");
    } catch (error) {
      return json(
        {
          error: error.status
            ? error.message
            : "Service is temporarily unavailable.",
        },
        error.status || 503,
      );
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(syncProfiles(env));
    ctx.waitUntil(
      env.DB.batch([
        env.DB.prepare("DELETE FROM otp WHERE expires_at<?").bind(Date.now()),
        env.DB.prepare("DELETE FROM sessions WHERE expires_at<?").bind(
          Date.now(),
        ),
        env.DB.prepare("DELETE FROM limits WHERE expires_at<?").bind(
          Date.now(),
        ),
      ]),
    );
  },
};
