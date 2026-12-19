const DEFAULT_ADMIN_NUMBER = "917065965752";

let cachedAccessToken;
let cachedAccessTokenExpiresAt = 0;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") return corsPreflight(request, env);
      try {
        return await handleSiteApi(request, url, env);
      } catch (error) {
        if (error instanceof ApiError) {
          return apiJson({ error: error.message }, error.status, request, env);
        }
        console.error("Site API request failed:", error?.message || "unknown error");
        return apiJson({ error: "The request could not be completed." }, 500, request, env);
      }
    }

    if (request.method === "GET" && url.pathname === "/webhook") {
      return verifyWebhook(url, env);
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      const body = await request.text();
      if (!(await verifyMetaSignature(request, body, env))) {
        return new Response("Unauthorized", { status: 401 });
      }

      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        return new Response("Bad request", { status: 400 });
      }

      ctx.waitUntil(processWebhook(payload, env));
      return new Response("EVENT_RECEIVED", { status: 200 });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return json({ status: "ok" });
    }

    return new Response("Not found", { status: 404 });
  },
};

async function handleSiteApi(request, url, env) {
  const { pathname } = url;
  if (pathname === "/api/public/join" && request.method === "POST") {
    return apiJson(await submitJoinRequest(await readJson(request), env), 201, request, env);
  }
  if (pathname === "/api/public/pools" && request.method === "GET") {
    return apiJson({ pools: await publicPools(env) }, 200, request, env);
  }
  if (pathname === "/api/admin/request-otp" && request.method === "POST") {
    return apiJson(await requestAdminOtp(await readJson(request), env), 200, request, env);
  }
  if (pathname === "/api/admin/verify-otp" && request.method === "POST") {
    return apiJson(await verifyAdminOtp(await readJson(request), env), 200, request, env);
  }
  if (!pathname.startsWith("/api/admin/")) throw new ApiError("Not found.", 404);

  const admin = await requireAdmin(request, env);
  if (pathname === "/api/admin/overview" && request.method === "GET") {
    const data = await loadAdminData(env);
    return apiJson(data, 200, request, env);
  }

  const requestAction = pathname.match(/^\/api\/admin\/requests\/([^/]+)\/(approve|reject)$/);
  if (requestAction && request.method === "POST") {
    const requestId = decodeURIComponent(requestAction[1]);
    const action = requestAction[2];
    if (action === "approve") {
      const message = await approveRequest(requestId, env);
      return apiJson({ message }, 200, request, env);
    }
    const record = await getDocument("committee_requests", requestId, env);
    if (!record) throw new ApiError("Request not found.", 404);
    if (record.status !== "pending") throw new ApiError("Request is no longer pending.", 409);
    await patchDocument(
      "committee_requests",
      requestId,
      { status: "rejected", rejectedAt: new Date().toISOString(), rejectedBy: admin.email },
      env,
    );
    return apiJson({ message: "Request rejected." }, 200, request, env);
  }

  const paidAction = pathname.match(/^\/api\/admin\/ledger\/([^/]+)\/paid$/);
  if (paidAction && request.method === "POST") {
    const ledgerId = decodeURIComponent(paidAction[1]);
    const ledgerEntry = await getDocument("ledger", ledgerId, env);
    if (!ledgerEntry) throw new ApiError("Installment not found.", 404);
    if (ledgerEntry.status === "paid") throw new ApiError("Installment is already paid.", 409);
    await patchDocument(
      "ledger",
      ledgerId,
      { status: "paid", paidAt: new Date().toISOString(), paymentSource: "admin_dashboard" },
      env,
    );
    return apiJson({ message: "Installment marked paid." }, 200, request, env);
  }

  if (pathname === "/api/admin/bids" && request.method === "POST") {
    return apiJson(await placeBid(await readJson(request), admin, env), 201, request, env);
  }
  if (pathname === "/api/admin/bids/finalize" && request.method === "POST") {
    return apiJson(await finalizeBidRound(await readJson(request), env), 201, request, env);
  }
  throw new ApiError("Not found.", 404);
}

class ApiError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

async function readJson(request) {
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > 32_000) throw new ApiError("Request is too large.", 413);
  let body;
  try {
    body = await request.json();
  } catch {
    throw new ApiError("Expected a JSON request body.", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError("Invalid request body.", 400);
  }
  return body;
}

async function submitJoinRequest(input, env) {
  const name = cleanText(input.name, 100);
  const fatherName = cleanText(input.fatherName, 100);
  const address = cleanText(input.address, 500);
  const aadhaar = String(input.aadhaar || "").replace(/\D/g, "");
  const mobile = String(input.mobile || "").replace(/\D/g, "");
  const whatsapp = String(input.whatsapp || "").replace(/\D/g, "");
  const poolAmount = Number(input.poolAmount);
  if (!name || !fatherName || !address) throw new ApiError("Please complete all required fields.");
  if (!/^\d{12}$/.test(aadhaar)) throw new ApiError("Enter a valid 12-digit Aadhaar number.");
  if (!/^\d{10}$/.test(mobile) || !/^\d{10}$/.test(whatsapp)) {
    throw new ApiError("Mobile and WhatsApp numbers must each contain 10 digits.");
  }
  if (!Number.isInteger(poolAmount) || poolAmount < 10_000 || poolAmount > 200_000 || poolAmount % 10_000 !== 0) {
    throw new ApiError("Choose a pool between ₹10,000 and ₹2,00,000 in ₹10,000 steps.");
  }
  const now = new Date();
  const requestNo = `REQ-${now.getUTCFullYear()}-${randomDigits(6)}`;
  const poolId = `P${poolAmount / 1000}`;
  const record = {
    name,
    fatherName,
    aadhaarEncrypted: await encryptSensitiveValue(aadhaar, env),
    address,
    mobile,
    whatsapp,
    poolId,
    poolAmount,
    monthlyInstallment: Number((poolAmount / 12).toFixed(2)),
    status: "pending",
    createdAt: now.toISOString(),
  };
  await createDocument("committee_requests", requestNo, record, env);
  return {
    requestNo,
    status: "pending",
    message: "Request submitted. The committee will contact you after review.",
  };
}

async function publicPools(env) {
  const pools = await listDocuments("pools", env);
  return pools
    .filter((pool) => pool.status === "active")
    .map(({ id, name, poolAmount, monthlyInstallment }) => ({
      id,
      name: name || `₹${numberValue(poolAmount).toLocaleString("en-IN")} pool`,
      poolAmount: numberValue(poolAmount),
      monthlyInstallment: numberValue(monthlyInstallment),
    }));
}

async function requestAdminOtp(input, env) {
  const email = String(input.email || "").trim().toLowerCase();
  const allowedEmail = String(env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (!email || !allowedEmail || email !== allowedEmail) {
    return { message: "If this email is authorized, a sign-in code will be sent." };
  }
  requireOtpConfiguration(env);
  const docId = safeDocumentId(email);
  const existing = await getRawDocument("admin_otps", docId, env);
  const existingFields = existing ? decodeFields(existing.fields) : {};
  const now = Date.now();
  if (existingFields.sentAt && now - Date.parse(existingFields.sentAt) < 60_000) {
    throw new ApiError("Please wait before requesting another code.", 429);
  }

  const otp = randomDigits(6);
  const fields = {
    email,
    codeHash: await hmacHex(env.OTP_HMAC_SECRET, `${email}:${otp}`),
    attempts: 0,
    expiresAt: new Date(now + 10 * 60_000).toISOString(),
    sentAt: new Date(now).toISOString(),
  };
  if (existing) {
    await commitDocumentUpdate("admin_otps", docId, fields, existing, env);
  } else {
    await createDocument("admin_otps", docId, fields, env);
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: env.OTP_FROM_EMAIL,
      to: [allowedEmail],
      subject: "Your Boss Committee sign-in code",
      text: `Your Boss Committee sign-in code is ${otp}. It expires in 10 minutes. If you did not request this, ignore this email.`,
      html: `<p>Your Boss Committee sign-in code is:</p><p style="font-size:28px;font-weight:bold;letter-spacing:8px">${otp}</p><p>It expires in 10 minutes. If you did not request this, ignore this email.</p>`,
    }),
  });
  if (!response.ok) {
    console.error("OTP email delivery failed:", response.status, (await response.text()).slice(0, 300));
    throw new ApiError("Email delivery failed. Check the email provider configuration.", 502);
  }
  return { message: "If this email is authorized, a sign-in code will be sent." };
}

async function verifyAdminOtp(input, env) {
  requireOtpConfiguration(env);
  const email = String(input.email || "").trim().toLowerCase();
  const code = String(input.code || "").replace(/\D/g, "");
  const allowedEmail = String(env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (!email || email !== allowedEmail || !/^\d{6}$/.test(code)) {
    throw new ApiError("Email or code is incorrect.", 401);
  }
  const docId = safeDocumentId(email);
  const otpDoc = await getRawDocument("admin_otps", docId, env);
  if (!otpDoc) throw new ApiError("Email or code is incorrect.", 401);
  const stored = decodeFields(otpDoc.fields);
  if (Date.parse(stored.expiresAt) <= Date.now() || numberValue(stored.attempts) >= 5) {
    throw new ApiError("Code expired. Request a new one.", 401);
  }
  const submittedHash = await hmacHex(env.OTP_HMAC_SECRET, `${email}:${code}`);
  if (!constantTimeEqual(submittedHash, String(stored.codeHash || ""))) {
    await commitDocumentUpdate(
      "admin_otps",
      docId,
      { attempts: numberValue(stored.attempts) + 1 },
      otpDoc,
      env,
    );
    throw new ApiError("Email or code is incorrect.", 401);
  }

  await deleteDocument("admin_otps", docId, otpDoc, env);
  const expiresAt = Math.floor(Date.now() / 1000) + 6 * 60 * 60;
  const payload = base64UrlEncode(JSON.stringify({ email, exp: expiresAt }));
  const signature = await hmacBase64Url(env.SESSION_SECRET, payload);
  return { token: `${payload}.${signature}`, expiresAt };
}

function requireOtpConfiguration(env) {
  if (!env.ADMIN_EMAIL || !env.OTP_HMAC_SECRET || !env.SESSION_SECRET || !env.RESEND_API_KEY || !env.OTP_FROM_EMAIL) {
    throw new ApiError("Email OTP is not configured on the server.", 503);
  }
}

async function requireAdmin(request, env) {
  if (!env.SESSION_SECRET || !env.ADMIN_EMAIL) throw new ApiError("Admin authentication is not configured.", 503);
  const authorization = request.headers.get("authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) throw new ApiError("Sign in to continue.", 401);
  const expected = await hmacBase64Url(env.SESSION_SECRET, payload);
  if (!constantTimeEqual(signature, expected)) throw new ApiError("Sign in to continue.", 401);
  let claims;
  try {
    claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)));
  } catch {
    throw new ApiError("Sign in to continue.", 401);
  }
  if (
    claims.email !== String(env.ADMIN_EMAIL).trim().toLowerCase() ||
    !Number.isInteger(claims.exp) ||
    claims.exp <= Math.floor(Date.now() / 1000)
  ) {
    throw new ApiError("Sign in to continue.", 401);
  }
  return claims;
}

async function loadAdminData(env) {
  const [pools, requests, members, ledger, bids, payouts] = await Promise.all([
    listDocuments("pools", env),
    listDocuments("committee_requests", env),
    listDocuments("members", env),
    listDocuments("ledger", env),
    listDocuments("bids", env),
    listDocuments("payouts", env),
  ]);
  const activePoolIds = new Set([
    ...pools.filter((pool) => pool.status === "active").map((pool) => pool.id),
    ...members.filter((member) => member.status === "active").map((member) => member.poolId),
  ]);
  const knownPoolIds = new Set(pools.map((pool) => pool.id));
  const inferredPools = [...activePoolIds]
    .filter((poolId) => poolId && !knownPoolIds.has(poolId))
    .map((id) => ({ id, status: "active", name: id }));
  const decryptedRequests = await Promise.all(requests.map(async (request) => ({
    ...request,
    aadhaar: request.aadhaarEncrypted ? await decryptSensitiveValue(request.aadhaarEncrypted, env) : "",
  })));
  return { pools: [...pools, ...inferredPools], requests: decryptedRequests, members, ledger, bids, payouts };
}

async function placeBid(input, admin, env) {
  const now = new Date();
  if (indiaDateParts(now).day !== "01") throw new ApiError("Bidding is open only on the first day of each month (India time).", 403);
  const poolId = cleanText(input.poolId, 40);
  const registrationCode = cleanText(input.registrationCode, 40);
  const amount = Number(input.amount);
  if (!poolId || !registrationCode || !Number.isFinite(amount) || amount <= 0) {
    throw new ApiError("Pool, member code and a positive bid amount are required.");
  }
  const members = await listDocuments("members", env);
  const member = members.find((item) => item.registrationCode === registrationCode && item.poolId === poolId && item.status === "active");
  if (!member) throw new ApiError("Active member not found for this pool.", 404);
  const id = crypto.randomUUID();
  const roundId = `${poolId}-${indiaDateParts(now).month}`;
  await createDocument("bids", id, {
    userId: member.id,
    registrationCode,
    poolId,
    roundId,
    amount,
    timestamp: now.toISOString(),
    recordedBy: admin.email,
  }, env);
  return { message: "Bid recorded.", bidId: id };
}

async function finalizeBidRound(input, env) {
  const poolId = cleanText(input.poolId, 40);
  if (!poolId) throw new ApiError("Pool is required.");
  const now = new Date();
  const roundId = `${poolId}-${indiaDateParts(now).month}`;
  const existing = await getRawDocument("payouts", roundId, env);
  if (existing) throw new ApiError("This round has already been finalized.", 409);
  const bids = (await listDocuments("bids", env))
    .filter((bid) => bid.roundId === roundId)
    .sort((left, right) => numberValue(right.amount) - numberValue(left.amount));
  if (!bids.length) throw new ApiError("There are no bids to finalize.", 404);
  const winner = bids[0];
  const payout = {
    poolId,
    roundId,
    winnerId: winner.userId,
    registrationCode: winner.registrationCode,
    winningBid: numberValue(winner.amount),
    finalizedAt: now.toISOString(),
    status: "locked",
  };
  await createDocument("payouts", roundId, payout, env);
  return { message: "Winner finalized and payout locked.", payout };
}

function corsPreflight(request, env) {
  const headers = corsHeaders(request, env);
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  headers.set("Access-Control-Max-Age", "86400");
  return new Response(null, { status: 204, headers });
}

function apiJson(value, status, request, env) {
  const headers = corsHeaders(request, env);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(value), { status, headers });
}

function corsHeaders(request, env) {
  const configuredOrigin = env.ALLOWED_ORIGIN || "*";
  const requestOrigin = request.headers.get("origin") || "";
  const headers = new Headers();
  if (configuredOrigin === "*" || requestOrigin === configuredOrigin) {
    headers.set("Access-Control-Allow-Origin", configuredOrigin);
  }
  headers.set("Vary", "Origin");
  return headers;
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, maxLength) : "";
}

function indiaDateParts(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return { month: `${values.year}-${values.month}`, day: values.day };
}

async function encryptSensitiveValue(value, env) {
  if (!env.PII_ENCRYPTION_KEY) throw new ApiError("Secure data storage is not configured.", 503);
  const keyMaterial = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.PII_ENCRYPTION_KEY));
  const key = await crypto.subtle.importKey("raw", keyMaterial, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value)),
  );
  const combined = new Uint8Array(iv.length + ciphertext.length);
  combined.set(iv);
  combined.set(ciphertext, iv.length);
  return base64UrlEncodeBytes(combined);
}

async function decryptSensitiveValue(value, env) {
  if (!env.PII_ENCRYPTION_KEY) throw new Error("Secure data storage is not configured.");
  const combined = base64UrlDecode(value);
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const keyMaterial = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.PII_ENCRYPTION_KEY));
  const key = await crypto.subtle.importKey("raw", keyMaterial, "AES-GCM", false, ["decrypt"]);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  return new TextDecoder().decode(plaintext);
}

function randomDigits(length) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((byte) => String(byte % 10)).join("");
}

async function hmacHex(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmacBase64Url(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
  return base64UrlEncodeBytes(signature);
}

function base64UrlDecode(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

async function createDocument(collection, id, fields, env) {
  const response = await firestoreRequest(
    `${documentsRoot(env)}/${collection}?documentId=${encodeURIComponent(safeDocumentId(id))}`,
    { method: "POST", body: JSON.stringify({ fields: encodeFields(fields) }) },
    env,
  );
  if (response.status === 409) throw new ApiError("This record already exists. Please retry.", 409);
  if (!response.ok) {
    console.error("Firestore create failed:", collection, response.status, (await response.text()).slice(0, 300));
    throw new Error("Firestore create failed.");
  }
}

async function commitDocumentUpdate(collection, id, changes, existing, env) {
  const fields = encodeFields(changes);
  const response = await firestoreRequest(`${documentsRoot(env)}:commit`, {
    method: "POST",
    body: JSON.stringify({
      writes: [{
        update: { name: documentName(collection, id, env), fields },
        updateMask: { fieldPaths: Object.keys(changes) },
        currentDocument: { updateTime: existing.updateTime },
      }],
    }),
  }, env);
  if (response.status === 409 || response.status === 400) throw new ApiError("The record changed. Retry the request.", 409);
  if (!response.ok) throw new Error("Firestore update failed.");
}

async function deleteDocument(collection, id, existing, env) {
  const response = await firestoreRequest(`${documentsRoot(env)}:commit`, {
    method: "POST",
    body: JSON.stringify({
      writes: [{
        delete: documentName(collection, id, env),
        currentDocument: { updateTime: existing.updateTime },
      }],
    }),
  }, env);
  if (!response.ok) throw new ApiError("Code was already used. Request a new one.", 409);
}

function verifyWebhook(url, env) {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");

  if (
    mode === "subscribe" &&
    challenge &&
    env.WA_VERIFY_TOKEN &&
    constantTimeEqual(token || "", env.WA_VERIFY_TOKEN)
  ) {
    return new Response(challenge, { status: 200 });
  }
  return new Response("Forbidden", { status: 403 });
}

async function verifyMetaSignature(request, body, env) {
  if (!env.META_APP_SECRET) return false;
  const signature = request.headers.get("x-hub-signature-256") || "";
  if (!signature.startsWith("sha256=")) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.META_APP_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
  );
  const expected = `sha256=${[...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  return constantTimeEqual(signature, expected);
}

async function processWebhook(payload, env) {
  const messages = (payload.entry || [])
    .flatMap((entry) => entry.changes || [])
    .flatMap((change) => change.value?.messages || []);

  for (const message of messages) {
    const sender = String(message.from || "");
    if (!isAdminNumber(sender, env.ADMIN_WA_NUMBER || DEFAULT_ADMIN_NUMBER)) continue;
    if (message.type !== "text" || !message.text?.body || !message.id) {
      await sendText(sender, "Send HELP to see the available commands.", env);
      continue;
    }

    const claimed = await claimMessage(message.id, env);
    if (!claimed) continue;

    try {
      const reply = await runCommand(message.text.body.trim(), env);
      await sendText(sender, reply, env);
      await markMessage(message.id, "done", env);
    } catch (error) {
      console.error("Command processing failed:", error?.message || "unknown error");
      await markMessage(message.id, "failed", env).catch(() => {});
      await sendText(sender, "The command could not be completed. Check the Worker logs and try again.").catch(() => {});
    }
  }
}

function isAdminNumber(sender, configured) {
  const normalize = (value) => String(value).replace(/\D/g, "");
  const expected = normalize(configured);
  const actual = normalize(sender);
  return expected.length >= 10 && actual === expected;
}

async function runCommand(input, env) {
  const [command = "", ...parts] = input.trim().split(/\s+/);
  switch (command.toUpperCase()) {
    case "HELP":
    case "MENU":
      return [
        "Boss Committee commands:",
        "REPORT — pool, approval and due summary",
        "APPROVE <REQ-NO> — approve a pending request",
        "PAID <Member Name> — record the oldest due installment",
        "REMIND ALL DUE — send due-date template reminders",
      ].join("\n");
    case "REPORT":
      return reportSummary(env);
    case "APPROVE":
      if (parts.length !== 1) return "Usage: APPROVE <REQ-NO>";
      return approveRequest(parts[0], env);
    case "PAID":
      if (!parts.length) return "Usage: PAID <Member Name>";
      return recordPayment(parts.join(" "), env);
    case "REMIND":
      if (parts.join(" ").toUpperCase() !== "ALL DUE") return "Usage: REMIND ALL DUE";
      return remindAllDue(env);
    default:
      return "Unknown command. Send HELP to see available commands.";
  }
}

async function reportSummary(env) {
  const [pools, requests, members, ledger] = await Promise.all([
    listDocuments("pools", env),
    listDocuments("committee_requests", env),
    listDocuments("members", env),
    listDocuments("ledger", env),
  ]);
  const activePools = new Set([
    ...pools.filter((doc) => doc.status === "active").map((doc) => doc.id),
    ...members.filter((doc) => doc.status === "active").map((doc) => doc.poolId),
  ]);
  const pendingApprovals = requests.filter((doc) => doc.status === "pending").length;
  const dueItems = ledger.filter((doc) => ["due", "pending", "overdue"].includes(String(doc.status).toLowerCase()));
  const totalDue = dueItems.reduce((sum, item) => sum + numberValue(item.amount), 0);

  return [
    "Boss Committee report",
    `Active pools: ${activePools.size}`,
    `Pending approvals: ${pendingApprovals}`,
    `Pending dues: ${dueItems.length} installments / ${formatRupees(totalDue)}`,
  ].join("\n");
}

async function approveRequest(requestNo, env) {
  const request = await getDocument("committee_requests", requestNo, env);
  if (!request) return `Request ${requestNo} was not found.`;
  if (request.status !== "pending") return `Request ${requestNo} is already ${request.status || "processed"}.`;

  const poolId = String(request.poolId || request.poolCode || "");
  if (!poolId) throw new Error("Request is missing poolId.");
  const cycleId = String(request.cycleId || new Date().getUTCFullYear());
  const counterId = safeDocumentId(`${poolId}-${cycleId}`);
  const counter = (await getDocument("pool_counters", counterId, env)) || {};
  const nextNumber = Math.max(1, Math.floor(numberValue(counter.nextNumber)) || 1);
  const registrationCode = `BC-${poolId}-${String(nextNumber).padStart(3, "0")}`;
  const memberId = crypto.randomUUID();
  const now = new Date().toISOString();
  const member = {
    name: request.name || "",
    fatherName: request.fatherName || "",
    mobile: request.mobile || "",
    whatsapp: request.whatsapp || "",
    poolId,
    cycleId,
    registrationCode,
    status: "active",
    monthlyInstallment: numberValue(request.monthlyInstallment || request.monthlyAmount),
    createdAt: now,
  };

  await commitApproval({
    requestNo,
    request,
    memberId,
    member,
    counterId,
    counter,
    nextNumber,
    registrationCode,
    now,
    env,
  });
  return `Approved ${requestNo}. Member code: ${registrationCode}.`;
}

async function commitApproval(details) {
  const { requestNo, request, memberId, member, counterId, counter, nextNumber, registrationCode, now, env } = details;
  const requestDoc = await getRawDocument("committee_requests", requestNo, env);
  if (!requestDoc || decodeFields(requestDoc.fields).status !== "pending") {
    throw new Error("Request is no longer pending.");
  }
  const counterDoc = await getRawDocument("pool_counters", counterId, env);
  const latestNumber = counterDoc ? numberValue(decodeFields(counterDoc.fields).nextNumber) : 1;
  if (latestNumber !== nextNumber) {
    throw new Error("Another approval used this pool code. Retry the command.");
  }

  const requestFields = {
    ...request,
    status: "approved",
    registrationCode,
    approvedAt: now,
    memberId,
  };
  const writes = [
    {
      update: {
        name: documentName("committee_requests", requestNo, env),
        fields: encodeFields(requestFields),
      },
      updateMask: { fieldPaths: Object.keys(requestFields) },
      currentDocument: { updateTime: requestDoc.updateTime },
    },
    {
      update: {
        name: documentName("pool_counters", counterId, env),
        fields: encodeFields({ nextNumber: nextNumber + 1 }),
      },
      updateMask: { fieldPaths: ["nextNumber"] },
      ...(counterDoc
        ? { currentDocument: { updateTime: counterDoc.updateTime } }
        : { currentDocument: { exists: false } }),
    },
    {
      update: {
        name: documentName("members", memberId, env),
        fields: encodeFields(member),
      },
      currentDocument: { exists: false },
    },
  ];

  const response = await firestoreRequest(
    `${documentsRoot(env)}:commit`,
    { method: "POST", body: JSON.stringify({ writes }) },
    env,
  );
  if (!response.ok) {
    const body = await response.text();
    console.error("Firestore approval commit failed:", response.status, body.slice(0, 500));
    throw new Error("Approval could not be committed. Retry the command.");
  }
}

async function recordPayment(memberName, env) {
  const members = await listDocuments("members", env);
  const matches = members.filter(
    (member) => member.status === "active" && normalizeName(member.name) === normalizeName(memberName),
  );
  if (matches.length === 0) return `No active member named "${memberName}" was found.`;
  if (matches.length > 1) {
    return `More than one member is named "${memberName}". Use a unique full name or registration code.`;
  }

  const member = matches[0];
  const dues = (await listDocuments("ledger", env))
    .filter((entry) => entry.memberId === member.id && ["due", "pending", "overdue"].includes(String(entry.status).toLowerCase()))
    .sort((a, b) => String(a.month || "").localeCompare(String(b.month || "")));
  if (!dues.length) return `No unpaid installment was found for ${member.name}.`;

  const due = dues[0];
  const now = new Date().toISOString();
  await patchDocument(
    "ledger",
    due.id,
    { status: "paid", paidAt: now, paymentSource: "whatsapp_admin" },
    env,
  );

  const receipt = `Payment received: ${member.name}, ${due.month || "installment"}, ${formatRupees(numberValue(due.amount))}.`;
  const customerNumber = member.whatsapp || member.mobile;
  let customerReceipt = " Customer receipt not sent: no WhatsApp number is on file.";
  if (customerNumber && env.WA_RECEIPT_TEMPLATE_NAME) {
    try {
      await sendTemplate(
        customerNumber,
        env.WA_RECEIPT_TEMPLATE_NAME,
        env.WA_TEMPLATE_LANGUAGE || "en",
        [String(member.name), String(due.month || ""), formatRupees(numberValue(due.amount))],
        env,
      );
      customerReceipt = " Customer receipt sent.";
    } catch (error) {
      console.error("Customer receipt template failed:", error?.message || "unknown error");
      customerReceipt = " Payment recorded, but the customer receipt could not be sent.";
    }
  } else if (customerNumber) {
    customerReceipt = " Payment recorded; set WA_RECEIPT_TEMPLATE_NAME to send the customer receipt.";
  }
  return `${receipt}${customerReceipt}`;
}

async function remindAllDue(env) {
  if (!env.WA_DUE_TEMPLATE_NAME) {
    return "Due reminders were not sent. Configure an approved WA_DUE_TEMPLATE_NAME first.";
  }
  const [members, ledger] = await Promise.all([
    listDocuments("members", env),
    listDocuments("ledger", env),
  ]);
  const memberById = new Map(members.map((member) => [member.id, member]));
  const dueByMember = new Map();
  for (const item of ledger) {
    if (!["due", "pending", "overdue"].includes(String(item.status).toLowerCase())) continue;
    if (!dueByMember.has(item.memberId)) dueByMember.set(item.memberId, item);
  }

  let sent = 0;
  let skipped = 0;
  for (const [memberId, due] of dueByMember) {
    const member = memberById.get(memberId);
    const phone = member?.whatsapp || member?.mobile;
    if (!member || !phone) {
      skipped++;
      continue;
    }
    try {
      await sendTemplate(
        phone,
        env.WA_DUE_TEMPLATE_NAME,
        env.WA_TEMPLATE_LANGUAGE || "en",
        [String(member.name || ""), String(due.month || ""), formatRupees(numberValue(due.amount))],
        env,
      );
      sent++;
    } catch (error) {
      skipped++;
      console.error("Due reminder failed for member:", memberId, error?.message || "unknown error");
    }
  }
  return `Due reminders sent: ${sent}. Skipped/failed: ${skipped}.`;
}

async function claimMessage(messageId, env) {
  const id = await sha256Hex(messageId);
  const response = await firestoreRequest(
    `${documentsRoot(env)}/processed_messages?documentId=${encodeURIComponent(id)}`,
    {
      method: "POST",
      body: JSON.stringify({
        fields: encodeFields({
          messageId,
          state: "processing",
          receivedAt: new Date().toISOString(),
        }),
      }),
    },
    env,
  );
  if (response.ok) return true;
  if (response.status === 409) return false;
  const body = await response.text();
  console.error("Could not claim webhook message:", response.status, body.slice(0, 300));
  throw new Error("Webhook idempotency check failed.");
}

async function markMessage(messageId, state, env) {
  const id = await sha256Hex(messageId);
  await patchDocument("processed_messages", id, { state, processedAt: new Date().toISOString() }, env);
}

async function listDocuments(collection, env) {
  const response = await firestoreRequest(
    `${documentsRoot(env)}:runQuery`,
    {
      method: "POST",
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: collection }],
        },
      }),
    },
    env,
  );
  if (!response.ok) throw new Error(`Firestore query failed for ${collection}.`);
  const rows = await response.json();
  return rows.filter((row) => row.document).map((row) => documentToObject(row.document));
}

async function getDocument(collection, id, env) {
  const doc = await getRawDocument(collection, id, env);
  return doc ? { id, ...decodeFields(doc.fields) } : null;
}

async function getRawDocument(collection, id, env) {
  const response = await firestoreRequest(documentName(collection, id, env), { method: "GET" }, env);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Firestore read failed for ${collection}/${id}.`);
  return response.json();
}

async function patchDocument(collection, id, changes, env) {
  const existing = await getRawDocument(collection, id, env);
  if (!existing) throw new Error(`Firestore document ${collection}/${id} was not found.`);
  const params = new URLSearchParams();
  for (const key of Object.keys(changes)) params.append("updateMask.fieldPaths", key);
  const response = await firestoreRequest(
    `${documentName(collection, id, env)}?${params.toString()}`,
    {
      method: "PATCH",
      body: JSON.stringify({ fields: encodeFields(changes) }),
    },
    env,
  );
  if (!response.ok) throw new Error(`Firestore update failed for ${collection}/${id}.`);
}

async function firestoreRequest(path, init, env) {
  const token = await getGoogleAccessToken(env);
  return fetch(`https://firestore.googleapis.com/v1/${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(init.headers || {}),
    },
  });
}

async function getGoogleAccessToken(env) {
  if (cachedAccessToken && Date.now() < cachedAccessTokenExpiresAt - 60_000) {
    return cachedAccessToken;
  }
  if (!env.GCP_SERVICE_ACCOUNT_EMAIL || !env.GCP_PRIVATE_KEY || !env.FIREBASE_PROJECT_ID) {
    throw new Error("Firestore service account configuration is incomplete.");
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: env.GCP_SERVICE_ACCOUNT_EMAIL,
      scope: "https://www.googleapis.com/auth/datastore",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  );
  const unsigned = `${header}.${claim}`;
  const key = await importPrivateKey(env.GCP_PRIVATE_KEY);
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)),
  );
  const assertion = `${unsigned}.${base64UrlEncodeBytes(signature)}`;
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!response.ok) throw new Error("Google service account authentication failed.");
  const result = await response.json();
  cachedAccessToken = result.access_token;
  cachedAccessTokenExpiresAt = Date.now() + Number(result.expires_in || 3600) * 1000;
  return cachedAccessToken;
}

async function importPrivateKey(pem) {
  const clean = pem.replace(/\\n/g, "\n").replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const binary = atob(clean);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return crypto.subtle.importKey(
    "pkcs8",
    bytes.buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function sendText(to, text, env) {
  if (!env.WA_PHONE_NUMBER_ID || !env.WA_ACCESS_TOKEN) {
    throw new Error("WhatsApp Cloud API credentials are not configured.");
  }
  return sendWhatsAppMessage(
    {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizeWhatsAppNumber(to),
      type: "text",
      text: { preview_url: false, body: text },
    },
    env,
  );
}

async function sendTemplate(to, templateName, language, parameters, env) {
  const components = parameters.length
    ? [{
        type: "body",
        parameters: parameters.map((text) => ({ type: "text", text: String(text).slice(0, 1024) })),
      }]
    : [];
  return sendWhatsAppMessage(
    {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizeWhatsAppNumber(to),
      type: "template",
      template: { name: templateName, language: { code: language }, components },
    },
    env,
  );
}

async function sendWhatsAppMessage(message, env) {
  if (!/^v\d+\.\d+$/.test(env.GRAPH_API_VERSION || "")) {
    throw new Error("Set GRAPH_API_VERSION to a currently supported Meta Graph API version.");
  }
  const response = await fetch(
    `https://graph.facebook.com/${env.GRAPH_API_VERSION}/${encodeURIComponent(env.WA_PHONE_NUMBER_ID)}/messages`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.WA_ACCESS_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(message),
    },
  );
  if (!response.ok) {
    const detail = await response.text();
    console.error("WhatsApp send failed:", response.status, detail.slice(0, 500));
    throw new Error("WhatsApp message could not be sent.");
  }
}

function normalizeWhatsAppNumber(value) {
  const digits = String(value).replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

function documentName(collection, id, env) {
  return `${documentsRoot(env)}/${collection}/${encodeURIComponent(safeDocumentId(id))}`;
}

function documentsRoot(env) {
  return `projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/databases/(default)/documents`;
}

function safeDocumentId(value) {
  return String(value).trim().replaceAll("/", "_");
}

function documentToObject(document) {
  const name = document.name.split("/").pop();
  return { id: decodeURIComponent(name), ...decodeFields(document.fields) };
}

function decodeFields(fields = {}) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decodeValue(value)]));
}

function decodeValue(value) {
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("timestampValue" in value) return value.timestampValue;
  if ("nullValue" in value) return null;
  if ("mapValue" in value) return decodeFields(value.mapValue.fields);
  if ("arrayValue" in value) return (value.arrayValue.values || []).map(decodeValue);
  return null;
}

function encodeFields(fields) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, encodeValue(value)]));
}

function encodeValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  if (typeof value === "object") return { mapValue: { fields: encodeFields(value) } };
  throw new Error("Unsupported Firestore field value.");
}

function normalizeName(value) {
  return String(value).trim().replace(/\s+/g, " ").toLocaleLowerCase("en");
}

function numberValue(value) {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

function formatRupees(amount) {
  return `₹${Math.round(amount).toLocaleString("en-IN")}`;
}

function base64UrlEncode(value) {
  return base64UrlEncodeBytes(new TextEncoder().encode(value));
}

function base64UrlEncodeBytes(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
