import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { WebSocket, WebSocketServer } from "ws";

const port = Number(process.env.PORT || 3000);
const root = resolve("dist");
const rooms = new Map();
const MATCH_SECONDS = 8 * 60;
const TICK_MS = 50;
const ARENA_EDGE = 27.5;
const BASE_LOCK_CONE = 16 * Math.PI / 180;
const AIM_ASSIST_METERS = 1;

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json"
};

function serveFile(request, response) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  } catch {
    response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    response.end("Invalid request path.");
    return;
  }
  const requested = resolve(root, `.${pathname}`);
  const safePath = requested === root || requested.startsWith(`${root}${sep}`);
  const exists = safePath && existsSync(requested) && statSync(requested).isFile();
  const file = exists ? requested : extname(pathname) ? null : resolve(root, "index.html");

  if (!file || !existsSync(file)) {
    response.writeHead(file ? 503 : 404, { "content-type": "text/plain; charset=utf-8" });
    response.end(file ? "Game build not found. Run npm run build first." : "Not found.");
    return;
  }

  response.writeHead(200, {
    "content-type": mimeTypes[extname(file)] || "application/octet-stream",
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    "cache-control": file.endsWith("index.html") ? "no-cache" : "public, max-age=3600"
  });
  createReadStream(file).pipe(response);
}

const server = createServer(serveFile);
const webSockets = new WebSocketServer({
  server,
  path: "/ws",
  maxPayload: 1024,
  perMessageDeflate: false
});

function createRoom(id) {
  const room = {
    id,
    players: new Map(),
    scores: { blue: 0, red: 0 },
    startedAt: Date.now()
  };
  rooms.set(id, room);
  return room;
}

function getRoomState(room) {
  const elapsed = Math.floor((Date.now() - room.startedAt) / 1000);
  return {
    scores: room.scores,
    time: Math.max(0, MATCH_SECONDS - (elapsed % MATCH_SECONDS)),
    players: [...room.players.values()].map(({ socket, room: playerRoom, input, lastShot, reloadAt, respawnAt, verticalVelocity, inventory, onGround, ...player }) => ({
      ...player,
      reloading: reloadAt > Date.now()
    }))
  };
}

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function broadcast(room) {
  const payload = JSON.stringify({ type: "state", state: getRoomState(room) });
  for (const player of room.players.values()) {
    if (player.socket?.readyState === WebSocket.OPEN) player.socket.send(payload);
  }
}

function fail(socket, message) {
  send(socket, { type: "error", message });
}

function cleanRoomName(value) {
  return typeof value === "string" ? value.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 16) || "arena" : "arena";
}

function makePlayer(socket, room, message) {
  const counts = { blue: 0, red: 0 };
  for (const player of room.players.values()) {
    if (!player.isBot) counts[player.team] += 1;
  }
  const team = socket
    ? counts.blue <= counts.red ? "blue" : "red"
    : message.team === "red" ? "red" : "blue";
  const isBot = !socket;
  const spawnSlot = counts[team];
  const spawnColumn = spawnSlot % 3;
  const spawnRow = Math.floor(spawnSlot / 3);
  const teamSpawnX = team === "blue" ? -12 + spawnColumn * 4 : 12 - spawnColumn * 4;
  const teamSpawnZ = team === "blue" ? -22 + spawnRow * 3 : 22 - spawnRow * 3;
  const spawnX = isBot && Number.isFinite(message.x) ? message.x : teamSpawnX;
  const spawnZ = isBot && Number.isFinite(message.z) ? message.z : teamSpawnZ;
  const name = typeof message.name === "string" ? message.name.replace(/[^\w -]/g, "").trim().slice(0, 18) : "";
  const id = randomUUID();
  return {
    id,
    socket,
    room,
    isBot: !socket,
    name: name || `Pilot-${id.slice(0, 4)}`,
    team,
    x: spawnX,
    z: spawnZ,
    spawnX,
    spawnZ,
    y: 1.65,
    yaw: isBot && Number.isFinite(message.yaw) ? message.yaw : team === "blue" ? Math.PI : 0,
    pitch: 0,
    hp: 100,
    kills: 0,
    weapon: 0,
    ammo: 30,
    reserve: 180,
    inventory: [{ ammo: 30, reserve: 180 }, { ammo: 8, reserve: 48 }],
    input: { forward: false, backward: false, left: false, right: false, x: 0, y: 0 },
    verticalVelocity: 0,
    lastShot: 0,
    reloadAt: 0,
    respawnAt: 0,
    onGround: true
  };
}

function addTrainingBot(room, player) {
  const bot = makePlayer(null, room, {
    name: "ARENA BOT",
    team: player.team === "blue" ? "red" : "blue",
    x: player.x,
    z: player.z + (player.team === "blue" ? 14 : -14),
    yaw: player.team === "blue" ? 0 : Math.PI
  });
  bot.isBot = true;
  room.players.set(bot.id, bot);
}

function removeTrainingBots(room) {
  for (const [id, player] of room.players) {
    if (player.isBot) room.players.delete(id);
  }
}

function join(socket, message) {
  const roomId = cleanRoomName(message.room);
  const room = rooms.get(roomId) || createRoom(roomId);
  removeTrainingBots(room);
  if ([...room.players.values()].filter((player) => !player.isBot).length >= 24) {
    fail(socket, "This room is full. Try another room name.");
    socket.close(1008, "Room full");
    return;
  }
  const player = makePlayer(socket, room, message);
  socket.player = player;
  socket.room = room;
  room.players.set(player.id, player);
  const humanPlayers = [...room.players.values()].filter((current) => !current.isBot);
  if (humanPlayers.length === 1) {
    addTrainingBot(room, player);
  } else if (humanPlayers.length === 2) {
    removeTrainingBots(room);
  }
  send(socket, { type: "welcome", id: player.id, state: getRoomState(room) });
  broadcast(room);
}

function updateInput(player, message) {
  if (!player || player.dead) return;
  const input = message.movement && typeof message.movement === "object" ? message.movement : {};
  player.input.forward = input.forward === true;
  player.input.backward = input.backward === true;
  player.input.left = input.left === true;
  player.input.right = input.right === true;
  player.input.x = Number.isFinite(message.x) ? Math.max(-1, Math.min(1, message.x)) : 0;
  player.input.y = Number.isFinite(message.y) ? Math.max(-1, Math.min(1, message.y)) : 0;
  player.yaw = Number.isFinite(message.yaw) ? Math.atan2(Math.sin(message.yaw), Math.cos(message.yaw)) : player.yaw;
  player.pitch = Number.isFinite(message.pitch) ? Math.max(-1.35, Math.min(1.35, message.pitch)) : player.pitch;
}

function beginReload(player) {
  const capacity = player.weapon === 0 ? 30 : 8;
  if (player.reloadAt > Date.now() || player.ammo >= capacity || player.reserve <= 0 || player.dead) return;
  player.reloadAt = Date.now() + (player.weapon === 0 ? 1300 : 1550);
}

function finishReload(player, now) {
  if (!player.reloadAt || player.reloadAt > now) return;
  const capacity = player.weapon === 0 ? 30 : 8;
  const needed = capacity - player.ammo;
  const amount = Math.min(needed, player.reserve);
  player.ammo += amount;
  player.reserve -= amount;
  player.inventory[player.weapon] = { ammo: player.ammo, reserve: player.reserve };
  player.reloadAt = 0;
}

function switchWeapon(player) {
  if (player.dead || player.reloadAt > Date.now()) return;
  player.inventory[player.weapon] = { ammo: player.ammo, reserve: player.reserve };
  player.weapon = player.weapon === 0 ? 1 : 0;
  player.ammo = player.inventory[player.weapon].ammo;
  player.reserve = player.inventory[player.weapon].reserve;
}

function tryShoot(player, now, requestedTargetId) {
  if (player.dead || player.reloadAt > now) return;
  const weapon = player.isBot
    ? { interval: 900, damage: 5 }
    : player.weapon === 0
      ? { interval: 115, damage: 14 }
      : { interval: 580, damage: 35 };
  if (now - player.lastShot < weapon.interval) return;
  player.lastShot = now;
  if (player.ammo <= 0) {
    beginReload(player);
    return;
  }
  const room = player.room;
  const tracer = {
    type: "shot",
    id: player.id,
    x: player.x,
    y: player.y + 0.03,
    z: player.z,
    yaw: player.yaw,
    pitch: player.pitch,
    team: player.team
  };
  for (const other of room.players.values()) {
    if (other.socket) send(other.socket, tracer);
  }

  const dirX = -Math.sin(player.yaw) * Math.cos(player.pitch);
  const dirY = Math.sin(player.pitch);
  const dirZ = -Math.cos(player.yaw) * Math.cos(player.pitch);
  const originY = player.y + 0.03;
  let target = null;
  let nearest = Infinity;

  if (player.isBot) {
    for (const other of room.players.values()) {
      if (other.id === player.id || other.team === player.team || other.dead) continue;
      const dx = other.x - player.x;
      const dy = 1.1 - originY;
      const dz = other.z - player.z;
      const along = dx * dirX + dy * dirY + dz * dirZ;
      if (along <= 0 || along > 42 || along >= nearest) continue;
      const missX = dx - dirX * along;
      const missY = dy - dirY * along;
      const missZ = dz - dirZ * along;
      const hitRadius = Math.min(2.25, Math.max(0.75, along * Math.tan(6 * Math.PI / 180)));
      if (missX * missX + missY * missY + missZ * missZ < hitRadius * hitRadius) {
        target = other;
        nearest = along;
      }
    }
  } else if (typeof requestedTargetId === "string") {
    const requestedTarget = room.players.get(requestedTargetId);
    if (requestedTarget && requestedTarget.id !== player.id && !requestedTarget.dead) {
      const dx = requestedTarget.x - player.x;
      const dy = 1.1 - originY;
      const dz = requestedTarget.z - player.z;
      const distance = Math.hypot(dx, dz);
      const bearing = Math.atan2(-dx, -dz);
      const targetPitch = Math.atan2(dy, distance);
      const yawError = Math.atan2(Math.sin(bearing - player.yaw), Math.cos(bearing - player.yaw));
      const pitchError = targetPitch - player.pitch;
      const lockAngle = BASE_LOCK_CONE + Math.atan2(AIM_ASSIST_METERS, distance);
      if (distance <= 42 && Math.abs(yawError) <= lockAngle && Math.abs(pitchError) <= lockAngle) {
        target = requestedTarget;
        nearest = distance;
      }
    }
  }

  if (!target) return;
  player.ammo -= 1;
  player.inventory[player.weapon] = { ammo: player.ammo, reserve: player.reserve };
  const previousHp = target.hp;
  target.hp = Math.max(0, target.hp - weapon.damage);
  const damage = previousHp - target.hp;
  if (target.hp === 0) {
    target.dead = true;
    target.respawnAt = now + 2800;
    target.input = { forward: false, backward: false, left: false, right: false, x: 0, y: 0 };
    player.kills += 1;
    if (target.team !== player.team) room.scores[player.team] += 1;
  }
  if (player.socket) {
    send(player.socket, {
      type: "hit",
      damage,
      hp: target.hp,
      eliminated: target.dead,
      targetName: target.name
    });
  }
  if (target.socket) {
    send(target.socket, {
      type: "damaged",
      damage,
      hp: target.hp,
      eliminated: target.dead,
      attackerName: player.name
    });
  }
}

function respawn(player) {
  const room = player.room;
  player.dead = false;
  player.hp = 100;
  player.ammo = player.weapon === 0 ? 30 : 8;
  player.reserve = player.weapon === 0 ? 180 : 48;
  player.inventory = [{ ammo: 30, reserve: 180 }, { ammo: 8, reserve: 48 }];
  player.x = player.spawnX;
  player.z = player.spawnZ;
  player.y = 1.65;
  player.pitch = 0;
  player.yaw = player.team === "blue" ? Math.PI : 0;
  player.verticalVelocity = 0;
  player.onGround = true;
  player.reloadAt = 0;
  player.respawnAt = 0;
  player.room = room;
}

function updateBot(room, bot, now) {
  if (bot.dead || bot.reloadAt > now) return;
  let target = null;
  let nearest = Infinity;
  for (const player of room.players.values()) {
    if (player.isBot || player.dead || player.team === bot.team) continue;
    const distance = Math.hypot(player.x - bot.x, player.z - bot.z);
    if (distance < nearest) {
      nearest = distance;
      target = player;
    }
  }
  if (!target || nearest > 35) return;
  const dx = target.x - bot.x;
  const dz = target.z - bot.z;
  bot.yaw = Math.atan2(-dx, -dz);
  bot.pitch = Math.atan2(target.y - bot.y, nearest);
  if (nearest > 11) {
    bot.input.forward = true;
  } else {
    bot.input.forward = false;
    tryShoot(bot, now);
  }
}

function tick() {
  const now = Date.now();
  const dt = TICK_MS / 1000;
  for (const room of rooms.values()) {
    for (const player of room.players.values()) {
      finishReload(player, now);
      if (player.dead) {
        if (player.respawnAt <= now) respawn(player);
        continue;
      }

      if (player.isBot) updateBot(room, player, now);
      const { input } = player;
      let forward = Number(input.forward) - Number(input.backward) + input.y;
      let right = Number(input.right) - Number(input.left) + input.x;
      const magnitude = Math.hypot(forward, right);
      if (magnitude > 1) {
        forward /= magnitude;
        right /= magnitude;
      }
      const speed = 5.2 * dt;
      player.x += (right * Math.cos(player.yaw) - forward * Math.sin(player.yaw)) * speed;
      player.z += (-right * Math.sin(player.yaw) - forward * Math.cos(player.yaw)) * speed;
      player.x = Math.max(-ARENA_EDGE, Math.min(ARENA_EDGE, player.x));
      player.z = Math.max(-ARENA_EDGE, Math.min(ARENA_EDGE, player.z));

      player.verticalVelocity -= 18 * dt;
      player.y += player.verticalVelocity * dt;
      if (player.y <= 1.65) {
        player.y = 1.65;
        player.verticalVelocity = 0;
        player.onGround = true;
      }
    }
    broadcast(room);
  }
}

webSockets.on("connection", (socket) => {
  socket.isAlive = true;
  socket.on("pong", () => { socket.isAlive = true; });
  socket.on("error", (error) => console.error("WebSocket client error:", error.message));
  socket.on("message", (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      fail(socket, "Invalid message format.");
      return;
    }
    if (!message || typeof message.type !== "string") {
      fail(socket, "Invalid game action.");
      return;
    }
    if (message.type === "join") {
      if (socket.player) {
        fail(socket, "You are already in a room.");
        return;
      }
      join(socket, message);
      return;
    }

    const player = socket.player;
    if (!player) {
      fail(socket, "Join a room before sending game actions.");
      return;
    }
    if (message.type === "input") updateInput(player, message);
    else if (message.type === "shoot") tryShoot(player, Date.now(), message.targetId);
    else if (message.type === "reload") beginReload(player);
    else if (message.type === "switch") switchWeapon(player);
    else if (message.type === "jump" && !player.dead && player.onGround) {
      player.verticalVelocity = 7.2;
      player.onGround = false;
    } else fail(socket, "Unknown game action.");
  });

  socket.on("close", () => {
    const player = socket.player;
    if (!player) return;
    const room = socket.room;
    room.players.delete(player.id);
    const humans = [...room.players.values()].filter((current) => !current.isBot);
    if (humans.length === 0) rooms.delete(room.id);
    else {
      if (humans.length === 1) addTrainingBot(room, humans[0]);
      broadcast(room);
    }
  });
});

const heartbeat = setInterval(() => {
  for (const socket of webSockets.clients) {
    if (socket.isAlive === false) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, 25000);

setInterval(tick, TICK_MS);
server.listen(port, "0.0.0.0", () => {
  console.log(`LIGHT WARS: ARENA server listening on port ${port}`);
});

function shutdown() {
  clearInterval(heartbeat);
  for (const socket of webSockets.clients) socket.close(1001, "Server shutting down");
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
