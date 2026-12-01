import crypto from "crypto";
import express from "express";
import cookieParser from "cookie-parser";
import { createServer } from "http";
import { Server } from "socket.io";

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: process.env.ALLOWED_ORIGIN || true, methods: ["GET", "POST"] },
});
const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("base64url");

app.use(express.json({ limit: "16kb" }));
app.use(cookieParser());
app.use(express.static("public"));

const sessions = new Map();
const linkCodes = new Map();
const robloxPresence = new Map();
const socketsByUser = new Map();
const linkedUsers = new Map();

function sign(value, secret) {
  return `${value}.${crypto.createHmac("sha256", secret).update(value).digest("base64url")}`;
}

function verify(signed, secret) {
  if (!signed) return null;
  const separator = signed.lastIndexOf(".");
  if (separator < 0) return null;
  const value = signed.slice(0, separator);
  const signature = signed.slice(separator + 1);
  const expected = sign(value, secret).split(".")[1];
  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (signatureBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)) return null;
  return value;
}

function sessionUser(req) {
  const id = verify(req.cookies?.voice_session, sessionSecret);
  return id ? sessions.get(id) : null;
}

function socketUser(socket) {
  const cookies = socket.handshake.headers.cookie || "";
  const value = cookies.split(";").map(cookie => cookie.trim())
    .find(cookie => cookie.startsWith("voice_session="))?.slice("voice_session=".length);
  if (!value) return null;
  try {
    const id = verify(decodeURIComponent(value), sessionSecret);
    return id ? sessions.get(id) : null;
  } catch {
    return null;
  }
}

function isNearby(userId, targetUserId) {
  const ownPosition = robloxPresence.get(userId);
  const targetPosition = robloxPresence.get(targetUserId);
  const ownSocket = io.of("/").sockets.get(socketsByUser.get(userId));
  const targetSocket = io.of("/").sockets.get(socketsByUser.get(targetUserId));
  if (!ownPosition || !targetPosition ||
      Date.now() - ownPosition.updatedAt > 15000 ||
      Date.now() - targetPosition.updatedAt > 15000 ||
      !ownSocket?.data.joined || !targetSocket?.data.joined ||
      ownPosition.placeId !== ownSocket.data.placeId ||
      targetPosition.placeId !== targetSocket.data.placeId ||
      ownPosition.placeId !== targetPosition.placeId) return false;
  return Math.hypot(
    ownPosition.x - targetPosition.x,
    ownPosition.y - targetPosition.y,
    ownPosition.z - targetPosition.z,
  ) <= 30;
}

function sendToNearby(userId, event, data) {
  for (const [targetUserId, socketId] of socketsByUser) {
    if (targetUserId !== userId && nearby(userId, targetUserId)) {
      io.to(socketId).emit(event, data);
    }
  }
}

function randomCode() {
  return crypto.randomBytes(4).toString("hex").toUpperCase();
}

app.get("/health", (_req, res) => res.status(200).json({ ok: true }));

app.post("/api/link-code", (req, res) => {
  if (req.headers["x-bridge-secret"] !== process.env.ROBLOX_BRIDGE_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const userId = String(req.body.userId || "");
  if (!/^\d+$/.test(userId) || !req.body.placeId) return res.status(400).json({ error: "Invalid Roblox identity" });
  const code = randomCode();
  linkCodes.set(code, { userId, placeId: String(req.body.placeId), createdAt: Date.now() });
  res.json({ code, expiresInSeconds: 300 });
});

app.post("/api/link-code/redeem", (req, res) => {
  const code = String(req.body.code || "").trim().toUpperCase();
  const link = linkCodes.get(code);
  if (!link || Date.now() - link.createdAt > 300000) return res.status(400).json({ error: "Invalid or expired code" });
  linkCodes.delete(code);
  const sessionId = crypto.randomBytes(24).toString("base64url");
  sessions.set(sessionId, {
    robloxUserId: link.userId,
    robloxName: `Roblox ${link.userId}`,
    placeId: link.placeId,
  });
  res.cookie("voice_session", sign(sessionId, sessionSecret), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 86400000,
  });
  linkedUsers.set(link.userId, {
    robloxName: `Roblox ${link.userId}`,
    placeId: link.placeId,
    linkedAt: Date.now(),
  });
  res.json({ ok: true, robloxName: `Roblox ${link.userId}` });
});

app.post("/api/presence", (req, res) => {
  if (req.headers["x-bridge-secret"] !== process.env.ROBLOX_BRIDGE_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const userId = String(req.body.userId || "");
  if (!/^\d+$/.test(userId)) return res.status(400).json({ error: "Invalid user" });
  robloxPresence.set(userId, {
    placeId: String(req.body.placeId || ""),
    x: Number(req.body.x) || 0,
    y: Number(req.body.y) || 0,
    z: Number(req.body.z) || 0,
    updatedAt: Date.now(),
  });
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => {
  const user = sessionUser(req);
  if (!user) return res.status(200).json({ authenticated: false });
  res.json({ authenticated: true, robloxUserId: user.robloxUserId, robloxName: user.robloxName, placeId: user.placeId || null });
});

app.get("/api/presence", (req, res) => {
  const user = sessionUser(req);
  if (!user || !user.placeId) return res.status(200).json({ users: {} });
  const users = {};
  for (const [userId, presence] of robloxPresence) {
    if (presence.placeId === user.placeId) users[userId] = presence;
  }
  res.json({ users });
});

app.get("/api/link-status/:userId", (req, res) => {
  if (req.headers["x-bridge-secret"] !== process.env.ROBLOX_BRIDGE_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const linked = linkedUsers.get(String(req.params.userId));
  res.json({ linked: Boolean(linked), robloxName: linked?.robloxName || null });
});

io.on("connection", (socket) => {
  const user = socketUser(socket);
  if (!user?.robloxUserId || !user?.placeId) {
    socket.disconnect(true);
    return;
  }
  socket.data.userId = user.robloxUserId;
  socket.data.placeId = String(user.placeId);
  socket.data.micEnabled = false;

  socket.on("voice_join", ({ userId, placeId, micEnabled }) => {
    if (String(userId) !== socket.data.userId || String(placeId) !== socket.data.placeId) return;
    socket.data.joined = true;
    socket.data.micEnabled = micEnabled === true;
    const previousSocketId = socketsByUser.get(socket.data.userId);
    socketsByUser.set(socket.data.userId, socket.id);
    if (previousSocketId && previousSocketId !== socket.id) {
      io.sockets.sockets.get(previousSocketId)?.disconnect(true);
    }
  });

  socket.on("mic_state", ({ micEnabled }) => {
    if (!socket.data.joined) return;
    socket.data.micEnabled = micEnabled === true;
    sendToNearby(socket.data.userId, "mic_state", {
      userId: socket.data.userId,
      micEnabled: socket.data.micEnabled,
    });
  });

  socket.on("voice_presence", (position) => {
    if (!socket.data.joined) return;
    robloxPresence.set(socket.data.userId, {
      placeId: socket.data.placeId,
      x: Number(position.x) || 0,
      y: Number(position.y) || 0,
      z: Number(position.z) || 0,
      updatedAt: Date.now(),
    });
  });

  socket.on("voice_signal", ({ targetUserId, data }) => {
    if (!socket.data.joined || !data ||
        !["offer", "answer", "candidate"].includes(data.type) ||
        !isNearby(socket.data.userId, String(targetUserId))) return;
    const targetSocketId = socketsByUser.get(String(targetUserId));
    const targetSocket = io.sockets.sockets.get(targetSocketId);
    if (targetSocket?.data.joined) {
      targetSocket.emit("voice_signal", { fromUserId: socket.data.userId, data });
    }
  });

  socket.on("disconnect", () => {
    if (socket.data.userId && socketsByUser.get(socket.data.userId) === socket.id) {
      sendToNearby(socket.data.userId, "mic_state", { userId: socket.data.userId, micEnabled: false });
      socketsByUser.delete(socket.data.userId);
      robloxPresence.delete(socket.data.userId);
    }
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [key, value] of robloxPresence) {
    if (now - value.updatedAt > 15000) robloxPresence.delete(key);
  }

  for (const [socketId, socket] of io.of("/").sockets) {
    if (!socket.data.joined) continue;
    const ownPosition = robloxPresence.get(socket.data.userId);
    if (!ownPosition) continue;
    const nearbyUsers = [];
    for (const [userId, position] of robloxPresence) {
      if (userId !== socket.data.userId && position.placeId === socket.data.placeId &&
          isNearby(socket.data.userId, userId)) nearbyUsers.push(userId);
    }
    socket.emit("voice_peers", nearbyUsers);
  }
}, 2000);

const port = Number(process.env.PORT || 10000);
httpServer.listen(port, () => console.log(`Voice server listening on ${port}`));
