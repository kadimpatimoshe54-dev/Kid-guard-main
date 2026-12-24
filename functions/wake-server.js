const http = require("node:http");
const { cert, getApps, initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getDatabase } = require("firebase-admin/database");
const { getMessaging } = require("firebase-admin/messaging");

const DATABASE_URL =
  process.env.FIREBASE_DATABASE_URL ||
  "https://kidguard-3b499-default-rtdb.asia-southeast1.firebasedatabase.app";
const MAX_COMMAND_AGE_MS = 30 * 1000;
const MAX_FUTURE_SKEW_MS = 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;
const wakeCommands = new Set([
  "startstream", "stopstream", "startcamera", "stopcamera", "switchcamera",
  "cameraon", "cameraoff", "opencamera", "closecamera",
  "startaudio", "stopaudio", "startaudiostream", "stopaudiostream",
  "startmic", "stopmic", "audioon", "audiooff", "micon", "micoff",
  "startscreenshare", "stopscreenshare", "startscreen", "stopscreen",
  "startmirror", "stopmirror", "synclocation", "getlocation",
  "startlocation", "stoplocation",
]);

function normalizeCommand(value) {
  return String(value || "").trim().toLowerCase().replace(/[\s_-]/g, "");
}

async function clearExpiredPendingCommand(controlRef, commandId, parentUid, now) {
  await controlRef.transaction((current) => {
    if (!current || current.parentUid !== parentUid ||
        current.ack === true || current.acknowledged === true) {
      return;
    }
    const storedCommandId = String(current.commandId || current.id || "").trim();
    const requestedAt = Number(current.requestedAt || current.ts || 0);
    if (!commandId || storedCommandId !== commandId ||
        (Number.isFinite(requestedAt) && requestedAt >= now - MAX_COMMAND_AGE_MS)) {
      return;
    }
    return null;
  });
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
  }
  try {
    return JSON.parse(body);
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.statusCode = 400;
    throw error;
  }
}

function getFirebaseApp() {
  if (getApps().length) return getApps()[0];

  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!rawServiceAccount) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT is required.");
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(rawServiceAccount);
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT must contain valid JSON.");
  }
  return initializeApp({
    credential: cert(serviceAccount),
    databaseURL: DATABASE_URL,
  });
}

const firebaseApp = getFirebaseApp();

async function handleWake(request, response) {
  const authorization = request.headers.authorization || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    sendJson(response, 401, { error: "A Firebase ID token is required." });
    return;
  }

  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    sendJson(response, 400, { error: "Request body must be a JSON object." });
    return;
  }
  const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim().toUpperCase() : "";
  const commandId = typeof body.commandId === "string" ? body.commandId.trim() : "";
  const command = typeof body.command === "string" ? body.command.trim() : "";
  if (!/^[A-Z0-9_-]{4,128}$/.test(deviceId) || !commandId || commandId.length > 200 ||
      !wakeCommands.has(normalizeCommand(command))) {
    sendJson(response, 400, { error: "Invalid or unsupported wake command." });
    return;
  }

  let decodedToken;
  try {
    decodedToken = await getAuth(firebaseApp).verifyIdToken(match[1], true);
  } catch {
    sendJson(response, 401, { error: "Firebase ID token is invalid or expired." });
    return;
  }

  const database = getDatabase(firebaseApp);
  const [deviceSnapshot, controlSnapshot] = await Promise.all([
    database.ref(`devices/${deviceId}`).get(),
    database.ref(`devices/${deviceId}/control`).get(),
  ]);
  const device = deviceSnapshot.val();
  const control = controlSnapshot.val();
  if (!device || device.parentUid !== decodedToken.uid ||
      !control || control.parentUid !== decodedToken.uid) {
    sendJson(response, 403, { error: "The authenticated parent does not own this device." });
    return;
  }

  const storedCommandId = String(control.commandId || control.id || "").trim();
  const storedCommand = String(control.command || control.cmd || "").trim();
  const requestedAt = Number(control.requestedAt || control.ts || 0);
  const now = Date.now();
  const isExpired = !Number.isFinite(requestedAt) || requestedAt < now - MAX_COMMAND_AGE_MS;
  if (storedCommandId && isExpired &&
      control.ack !== true && control.acknowledged !== true) {
    await clearExpiredPendingCommand(
      database.ref(`devices/${deviceId}/control`),
      storedCommandId,
      decodedToken.uid,
      now,
    );
  }
  if (storedCommandId !== commandId ||
      normalizeCommand(storedCommand) !== normalizeCommand(command) ||
      control.ack === true || control.acknowledged === true ||
      isExpired ||
      requestedAt > now + MAX_FUTURE_SKEW_MS) {
    sendJson(response, 409, { error: "No matching, current pending command was found in RTDB." });
    return;
  }

  const tokenRecord = (await database.ref(`devices/${deviceId}/fcmToken`).get()).val();
  const fcmToken = typeof tokenRecord === "string"
    ? tokenRecord.trim()
    : typeof tokenRecord?.token === "string"
      ? tokenRecord.token.trim()
      : "";
  if (!fcmToken) {
    sendJson(response, 503, {
      status: "fcm_token_missing",
      error: "The child device has no registered FCM token and cannot be woken.",
    });
    return;
  }

  try {
    const name = await getMessaging(firebaseApp).send({
      token: fcmToken,
      data: {
        action: "WAKE_HEARTBEAT",
        deviceId,
        commandId,
        command: storedCommand,
      },
      android: {
        priority: "high",
        ttl: Math.ceil(MAX_COMMAND_AGE_MS / 1000),
      },
    });
    sendJson(response, 200, { name });
  } catch (error) {
    if (error?.code === "messaging/registration-token-not-registered") {
      await database.ref(`devices/${deviceId}/fcmToken`).remove();
    }
    console.error("FCM wake delivery failed:", error?.code || error);
    sendJson(response, 502, { error: "FCM could not deliver the child wake message." });
  }
}

const server = http.createServer(async (request, response) => {
  if (request.method === "OPTIONS") {
    sendJson(response, 204, {});
    return;
  }
  let pathname;
  try {
    pathname = new URL(request.url || "/", "http://localhost").pathname.replace(/\/+$/, "") || "/";
  } catch {
    sendJson(response, 400, { error: "Invalid request URL." });
    return;
  }
  if (request.method === "GET" && pathname === "/health") {
    sendJson(response, 200, { status: "ok" });
    return;
  }
  if (request.method !== "POST" || pathname !== "/wake") {
    sendJson(response, 404, { error: "Not found." });
    return;
  }
  try {
    await handleWake(request, response);
  } catch (error) {
    console.error("Wake request failed:", error);
    sendJson(response, error?.statusCode || 500, {
      error: error?.statusCode ? error.message : "Wake request could not be processed.",
    });
  }
});

const port = Number(process.env.PORT || 8080);
server.listen(port, "0.0.0.0", () => {
  console.log(`KidGuard wake endpoint listening on ${port}.`);
});
