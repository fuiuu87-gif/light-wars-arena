import QRCode from "qrcode";
import jsQR from "jsqr";
import "./style.css";

const $ = (id) => document.getElementById(id);
const cameraFeed = $("camera-feed");
const qrScanCanvas = document.createElement("canvas");
const qrScanContext = qrScanCanvas.getContext("2d", { willReadFrequently: true });
const notice = $("notice");
const connectionLabel = $("connection");
const room = new URLSearchParams(location.search).get("room") || "arena";
const playerName = new URLSearchParams(location.search).get("name") || `Pilot-${Math.floor(100 + Math.random() * 900)}`;
const mobileDevice = matchMedia("(any-pointer: coarse)").matches || /iPad|iPhone|Android/i.test(navigator.userAgent);
const look = { yaw: 0, pitch: 0 };
const targetMarkers = new Map();
const defaultWeaponLabels = ["PULSE RIFLE", "SCATTER BLASTER"];
const baseLockCone = 16 * Math.PI / 180;
const aimAssistMeters = 1;

let socket;
let playerId = null;
let currentState = null;
let currentTarget = null;
let lastInputSend = 0;
let lastShot = 0;
let shooting = false;
let sensitivity = 1.2;
let installPrompt = null;
let reconnectDelay = 1000;
let messageTimer;
let audioContext;
let qrScanTimer;
let cameraStream = null;
let cameraReady = false;
let cameraFacing = "environment";
let motionAim = false;
let motionCalibrated = false;
let motionYawOffset = 0;
let motionPitchOffset = 0;
let lastOrientationAt = 0;
let pendingOrientation = null;
let welcomeReceived = false;
let healthFlashTimer;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function wrapAngle(angle) {
  return Math.atan2(Math.sin(angle), Math.cos(angle));
}

function showNotice(message, duration = 3600) {
  notice.textContent = message;
  notice.classList.add("visible");
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => notice.classList.remove("visible"), duration);
}

function setConnection(status, text) {
  connectionLabel.className = `connection ${status}`;
  connectionLabel.innerHTML = `<i></i> ${text}`;
}

function connect() {
  if (!cameraReady) return;
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${scheme}//${location.host}/ws`);
  setConnection("connecting", "CONNECTING");

  socket.addEventListener("open", () => {
    reconnectDelay = 1000;
    socket.send(JSON.stringify({ type: "join", room, name: playerName }));
    setConnection("online", "ONLINE");
    $("room-name").textContent = room.slice(0, 12).toUpperCase();
    $("offline-banner").hidden = true;
  });

  socket.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch (error) {
      console.error("Could not read the multiplayer update.", error);
      showNotice("Received an invalid multiplayer update.");
      return;
    }

    if (message.type === "welcome") {
      playerId = message.id;
      currentState = message.state;
      welcomeReceived = true;
      updateHud(message.state);
    } else if (message.type === "state") {
      currentState = message.state;
      updateHud(message.state);
      updateTargets(message.state.players);
    } else if (message.type === "error") {
      showNotice(message.message || "The game server rejected that action.");
    } else if (message.type === "hit") {
      playHitSound();
      showNotice(
        message.eliminated
          ? `ELIMINATION · -${message.damage} HP`
          : `HIT ${message.targetName} · -${message.damage} HP · ${message.hp} HP LEFT`
      );
    } else if (message.type === "damaged") {
      $("health-card").classList.add("damage-flash");
      clearTimeout(healthFlashTimer);
      healthFlashTimer = setTimeout(() => $("health-card").classList.remove("damage-flash"), 550);
      showNotice(
        message.eliminated
          ? `ELIMINATED · -${message.damage} HP`
          : `YOU TOOK -${message.damage} HP · ${message.hp} HP LEFT`
      );
    }
  });

  socket.addEventListener("close", () => {
    if (!cameraReady) {
      setConnection("offline", "CAMERA REQUIRED");
      return;
    }
    setConnection("offline", "RECONNECTING");
    $("offline-banner").hidden = false;
    showNotice("Connection lost. Trying to rejoin…", 5000);
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 1.7, 12000);
    setTimeout(connect, delay);
  });

  socket.addEventListener("error", () => {
    if (socket.readyState !== WebSocket.CLOSED) socket.close();
  });
}

function send(payload) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function updateHud(state) {
  if (!state) return;
  const me = state.players.find((player) => player.id === playerId);
  if (me) {
    $("health-number").textContent = me.hp;
    $("health-bar").style.width = `${Math.max(0, me.hp)}%`;
    $("team-name").textContent = `${me.team.toUpperCase()} TEAM`;
    $("team-name").className = `team-label ${me.team}`;
    $("kills").textContent = me.kills;
    $("weapon-name").textContent = defaultWeaponLabels[me.weapon] || "PULSE RIFLE";
    $("ammo-current").textContent = me.ammo;
    $("ammo-reserve").textContent = me.reserve;
    if (!me.dead) {
      if (!motionAim) {
        look.yaw = me.yaw;
        look.pitch = me.pitch;
      } else if (!motionCalibrated && welcomeReceived) {
        look.yaw = me.yaw;
        look.pitch = me.pitch;
        if (pendingOrientation) applyOrientation(pendingOrientation);
      }
    }
  }
  $("blue-score").textContent = state.scores.blue;
  $("red-score").textContent = state.scores.red;
  const mins = Math.floor(state.time / 60).toString().padStart(2, "0");
  const secs = Math.max(0, state.time % 60).toString().padStart(2, "0");
  $("timer").textContent = `${mins}:${secs}`;
}

function createTargetMarker() {
  const marker = document.createElement("div");
  marker.className = "target-marker";
  marker.innerHTML = '<span class="target-sight"></span><span class="target-details"><b></b><small></small></span>';
  $("target-markers").append(marker);
  return marker;
}

function updateTargets(players) {
  const me = players.find((player) => player.id === playerId);
  if (!me || me.dead) {
    for (const marker of targetMarkers.values()) marker.remove();
    targetMarkers.clear();
    currentTarget = null;
    $("target-status").hidden = Boolean(me?.dead);
    $("aim-status").textContent = me?.dead ? "RESPAWNING" : "WAITING FOR PLAYER";
    $("aim-status").className = "aim-status";
    return;
  }
  const horizontalFov = Math.PI / 2;
  const verticalFov = 70 * Math.PI / 180;
  let target = null;
  let targetAngle = Infinity;

  for (const enemy of players) {
    if (enemy.id === playerId || enemy.dead) continue;
    const dx = enemy.x - me.x;
    const dz = enemy.z - me.z;
    const distance = Math.hypot(dx, dz);
    const bearing = Math.atan2(-dx, -dz);
    const relativeYaw = wrapAngle(bearing - look.yaw);
    const targetPitch = Math.atan2(1.1 - me.y, distance);
    const relativePitch = targetPitch - look.pitch;
    if (distance > 42 || Math.abs(relativeYaw) > horizontalFov / 2) continue;
    const angle = Math.hypot(relativeYaw, relativePitch);
    if (angle < targetAngle) {
      target = { enemy, distance, relativeYaw, relativePitch };
      targetAngle = angle;
    }
  }

  for (const [id, marker] of targetMarkers) {
    if (!target || id !== target.enemy.id) {
      marker.remove();
      targetMarkers.delete(id);
    }
  }
  if (!target) {
    currentTarget = null;
    $("target-status").hidden = false;
    $("aim-status").textContent = "NO PLAYER IN VIEW";
    $("aim-status").className = "aim-status";
    return;
  }
  const { enemy, distance, relativeYaw, relativePitch } = target;
  const lockAngle = baseLockCone + Math.atan2(aimAssistMeters, distance);
  const locked = Math.abs(relativeYaw) <= lockAngle && Math.abs(relativePitch) <= lockAngle;
  currentTarget = { id: enemy.id, locked };
  $("target-status").hidden = true;
  $("aim-status").textContent = locked ? "LOCKED · 1M AIM ASSIST · SHOOT" : "AIM NEAR THE PLAYER TO LOCK";
  $("aim-status").className = `aim-status ${locked ? "locked" : ""}`;
  let marker = targetMarkers.get(enemy.id);
  if (!marker) {
    marker = createTargetMarker();
    targetMarkers.set(enemy.id, marker);
  }
  marker.className = `target-marker ${enemy.team} ${locked ? "locked" : ""}`;
  marker.style.left = `${50 + relativeYaw / horizontalFov * 100}%`;
  marker.style.top = `${clamp(50 - relativePitch / verticalFov * 100, 25, 70)}%`;
  marker.querySelector("b").textContent = enemy.name;
  marker.querySelector("small").textContent = locked
    ? `LOCKED · ${enemy.hp} HP · ${Math.round(distance)} m`
    : `${enemy.hp} HP · ${Math.round(distance)} m · AIM CLOSER`;
}

function sendInput(now) {
  if (now - lastInputSend < 45) return;
  lastInputSend = now;
  send({ type: "input", yaw: look.yaw, pitch: look.pitch });
}

function fire() {
  const now = performance.now();
  const interval = currentState?.players.find((player) => player.id === playerId)?.weapon === 1 ? 580 : 115;
  if (!shooting || now - lastShot < interval) return;
  if (!currentTarget?.locked) return;
  lastShot = now;
  send({ type: "shoot", targetId: currentTarget.id });
}

function reload() {
  send({ type: "reload" });
}

function switchWeapon() {
  send({ type: "switch" });
}

function animate(now) {
  requestAnimationFrame(animate);
  if (document.hidden) return;
  sendInput(now);
  fire();
}

function playHitSound() {
  try {
    audioContext ||= new AudioContext();
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.frequency.value = 480;
    gain.gain.setValueAtTime(0.05, audioContext.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioContext.currentTime + 0.09);
    oscillator.connect(gain).connect(audioContext.destination);
    oscillator.start();
    oscillator.stop(audioContext.currentTime + 0.1);
  } catch (error) {
    console.warn("Hit sound is unavailable in this browser.", error);
  }
}

function quaternionMultiply(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]
  ];
}

function orientationAngles(event) {
  const alpha = (event.alpha || 0) * Math.PI / 180;
  const beta = (event.beta || 0) * Math.PI / 180;
  const gamma = -(event.gamma || 0) * Math.PI / 180;
  const screenAngle = (screen.orientation?.angle ?? window.orientation ?? 0) * Math.PI / 180;
  const c1 = Math.cos(beta / 2), c2 = Math.cos(alpha / 2), c3 = Math.cos(gamma / 2);
  const s1 = Math.sin(beta / 2), s2 = Math.sin(alpha / 2), s3 = Math.sin(gamma / 2);
  let quaternion = [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 - s1 * s2 * c3,
    c1 * c2 * c3 + s1 * s2 * s3
  ];
  const half = Math.SQRT1_2;
  quaternion = quaternionMultiply(quaternion, [-half, 0, 0, half]);
  quaternion = quaternionMultiply(quaternion, [0, 0, -Math.sin(screenAngle / 2), Math.cos(screenAngle / 2)]);
  const [x, y, z, w] = quaternion;
  const vector = [0, 0, -1];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const first = cross([x, y, z], vector);
  const second = cross([x, y, z], first);
  const direction = vector.map((value, index) => value + 2 * (w * first[index] + second[index]));
  return {
    yaw: Math.atan2(-direction[0], -direction[2]),
    pitch: Math.asin(clamp(direction[1], -1, 1))
  };
}

function applyOrientation(raw) {
  if (!motionCalibrated) {
    motionYawOffset = wrapAngle(look.yaw - raw.yaw);
    motionPitchOffset = look.pitch - raw.pitch;
    motionCalibrated = true;
  }
  look.yaw = wrapAngle(raw.yaw + motionYawOffset);
  look.pitch = clamp(raw.pitch + motionPitchOffset, -1.35, 1.35);
}

function handleDeviceOrientation(event) {
  if (event.alpha === null || event.beta === null || event.gamma === null) return;
  lastOrientationAt = performance.now();
  const raw = orientationAngles(event);
  pendingOrientation = raw;
  if (playerId) applyOrientation(raw);
}

async function enableMotionAim() {
  if (!("DeviceOrientationEvent" in window)) {
    showNotice("Phone motion aiming is unavailable; drag on the right side to aim.");
    return;
  }
  if (typeof DeviceOrientationEvent.requestPermission === "function") {
    try {
      const permission = await DeviceOrientationEvent.requestPermission();
      if (permission !== "granted") {
        showNotice("Motion permission was denied; drag on the right side to aim.");
        return;
      }
    } catch (error) {
      console.warn("Motion permission could not be requested.", error);
      showNotice("Motion aiming is unavailable; drag on the right side to aim.");
      return;
    }
  }
  motionAim = true;
  window.addEventListener("deviceorientation", handleDeviceOrientation, { passive: true });
  if (pendingOrientation && playerId) applyOrientation(pendingOrientation);
  setTimeout(() => {
    if (!motionAim || performance.now() - lastOrientationAt <= 1800) return;
    motionAim = false;
    motionCalibrated = false;
    window.removeEventListener("deviceorientation", handleDeviceOrientation);
    showNotice("No motion sensor data; drag on the right side to aim.");
  }, 2000);
}

function setupKeyboardAndMouse() {
  window.addEventListener("keydown", (event) => {
    if (event.code === "KeyR") {
      reload();
    } else if (event.code === "KeyQ" || event.code === "Digit1" || event.code === "Digit2") {
      switchWeapon();
    }
  });
  cameraFeed.addEventListener("click", () => {
    if (!mobileDevice && document.pointerLockElement !== cameraFeed) cameraFeed.requestPointerLock?.();
  });
  document.addEventListener("pointerlockchange", () => {
    cameraFeed.classList.toggle("locked", document.pointerLockElement === cameraFeed);
  });
  document.addEventListener("mousemove", (event) => {
    if (document.pointerLockElement !== cameraFeed) return;
    look.yaw -= event.movementX * 0.0025 * sensitivity;
    look.pitch = clamp(look.pitch - event.movementY * 0.0025 * sensitivity, -1.35, 1.35);
  });
  document.addEventListener("mousedown", (event) => {
    if (event.button === 0 && !event.target.closest("button, select") && !mobileDevice) shooting = true;
  });
  window.addEventListener("mouseup", (event) => {
    if (event.button === 0) shooting = false;
  });
  window.addEventListener("blur", () => {
    shooting = false;
  });
}

function setupTouchControls() {
  let lookPointer = null;
  let previousX = 0;
  let previousY = 0;
  const lookZone = $("look-zone");
  lookZone.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" || motionAim || lookPointer !== null) return;
    lookPointer = event.pointerId;
    previousX = event.clientX;
    previousY = event.clientY;
    lookZone.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  lookZone.addEventListener("pointermove", (event) => {
    if (event.pointerId !== lookPointer) return;
    const dx = event.clientX - previousX;
    const dy = event.clientY - previousY;
    previousX = event.clientX;
    previousY = event.clientY;
    look.yaw -= dx * 0.004 * sensitivity;
    look.pitch = clamp(look.pitch - dy * 0.004 * sensitivity, -1.35, 1.35);
    event.preventDefault();
  });
  const releaseLook = (event) => {
    if (event.pointerId === lookPointer) lookPointer = null;
  };
  lookZone.addEventListener("pointerup", releaseLook);
  lookZone.addEventListener("pointercancel", releaseLook);

  $("shoot-button").addEventListener("pointerdown", (event) => {
    event.preventDefault();
    shooting = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  });
  $("shoot-button").addEventListener("pointerup", () => { shooting = false; });
  $("shoot-button").addEventListener("pointercancel", () => { shooting = false; });
  $("reload-button").addEventListener("pointerdown", (event) => { event.preventDefault(); reload(); });
  $("switch-button").addEventListener("pointerdown", (event) => { event.preventDefault(); switchWeapon(); });
}

function setupInterface() {
  $("settings-toggle").addEventListener("click", () => { $("settings-panel").hidden = false; });
  $("settings-close").addEventListener("click", () => { $("settings-panel").hidden = true; });
  $("invite-toggle").addEventListener("click", openInvite);
  $("invite-close").addEventListener("click", closeInvite);
  $("invite-panel").addEventListener("click", (event) => {
    if (event.target === $("invite-panel")) closeInvite();
  });
  $("copy-invite").addEventListener("click", copyInvite);
  $("share-invite").addEventListener("click", shareInvite);
  $("scan-friend").addEventListener("click", startQrScan);
  $("scan-close").addEventListener("click", closeQrScan);
  $("scan-cancel").addEventListener("click", closeQrScan);
  $("scan-panel").addEventListener("click", (event) => {
    if (event.target === $("scan-panel")) closeQrScan();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeInvite();
      closeQrScan();
    }
  });
  $("sensitivity").addEventListener("input", (event) => { sensitivity = Number(event.target.value); });
  $("install").addEventListener("click", async () => {
    if (installPrompt) {
      await installPrompt.prompt();
      installPrompt = null;
    } else {
      $("install-help").hidden = !$("install-help").hidden;
    }
  });
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event;
    $("install").textContent = "INSTALL APP";
  });
  matchMedia("(orientation: portrait)").addEventListener("change", (event) => {
    $("rotate-hint").classList.toggle("visible", event.matches);
  });
  $("rotate-hint").classList.toggle("visible", matchMedia("(orientation: portrait)").matches);

  $("camera-facing-settings").addEventListener("change", async (event) => {
    try {
      await startCamera(event.target.value);
    } catch (error) {
      console.error("Could not switch the camera.", error);
      event.target.value = cameraFacing;
      showNotice(cameraErrorMessage(error));
    }
  });
}

async function openInvite() {
  const inviteUrl = new URL(location.pathname, location.origin);
  inviteUrl.searchParams.set("room", room);
  const input = $("invite-link");
  input.value = inviteUrl.href;
  $("invite-room-name").textContent = room.slice(0, 12).toUpperCase();
  $("invite-feedback").textContent = "";
  $("invite-panel").hidden = false;
  try {
    await QRCode.toCanvas($("invite-qr"), inviteUrl.href, {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 256,
      color: { dark: "#07101d", light: "#ffffff" }
    });
  } catch (error) {
    console.error("Could not generate the room invitation QR code.", error);
    $("invite-feedback").textContent = "Could not create the QR code. Copy or share the link instead.";
  }
}

function closeInvite() {
  $("invite-panel").hidden = true;
}

async function startQrScan() {
  closeInvite();
  $("scan-panel").hidden = false;
  $("qr-scan-status").textContent = "Starting camera…";
  if (!cameraReady) {
    $("qr-scan-status").textContent = "Enable the game camera before scanning a room QR code.";
    return;
  }

  try {
    if (cameraFacing !== "environment") await startCamera("environment");
    if (!qrScanContext) throw new Error("This browser cannot create a QR scanner canvas.");
    const video = $("qr-scan-video");
    video.srcObject = cameraStream;
    await video.play();
    scanQrFrame();
  } catch (error) {
    console.error("Could not start the QR scanner.", error);
    $("qr-scan-status").textContent = cameraErrorMessage(error);
  }
}

function scanQrFrame() {
  if ($("scan-panel").hidden) return;
  const video = $("qr-scan-video");
  try {
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0) {
      const side = Math.min(video.videoWidth, video.videoHeight, 720);
      const sourceX = (video.videoWidth - side) / 2;
      const sourceY = (video.videoHeight - side) / 2;
      qrScanCanvas.width = side;
      qrScanCanvas.height = side;
      qrScanContext.drawImage(video, sourceX, sourceY, side, side, 0, 0, side, side);
      const pixels = qrScanContext.getImageData(0, 0, side, side);
      const result = jsQR(pixels.data, side, side, { inversionAttempts: "dontInvert" });
      if (result) {
        const roomCode = roomFromQr(result.data);
        if (roomCode) {
          $("qr-scan-status").textContent = "Room found. Joining…";
          const destination = new URL(location.href);
          destination.searchParams.set("room", roomCode);
          closeQrScan();
          location.assign(destination.href);
          return;
        }
        $("qr-scan-status").textContent = "That QR code is not a LIGHT WARS room invitation.";
      } else {
        $("qr-scan-status").textContent = "Hold the room QR code inside the frame.";
      }
    }
  } catch (error) {
    console.error("Could not decode a QR code from the camera frame.", error);
    $("qr-scan-status").textContent = "The scanner could not read the camera. Close it and try again.";
    return;
  }
  qrScanTimer = setTimeout(scanQrFrame, 150);
}

function roomFromQr(value) {
  try {
    const invite = new URL(value, location.origin);
    if (invite.origin !== location.origin) return null;
    const roomCode = invite.searchParams.get("room");
    return roomCode && /^[a-z0-9_-]{1,16}$/i.test(roomCode) ? roomCode.toLowerCase() : null;
  } catch (error) {
    console.warn("The QR scanner read an invalid invitation.", error);
    return null;
  }
}

function closeQrScan() {
  clearTimeout(qrScanTimer);
  $("qr-scan-video").pause();
  $("qr-scan-video").srcObject = null;
  $("scan-panel").hidden = true;
}

async function copyInvite() {
  const input = $("invite-link");
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(input.value);
    } else {
      input.focus();
      input.select();
      if (!document.execCommand("copy")) throw new Error("Copy command was rejected.");
    }
    $("invite-feedback").textContent = "Link copied. Send it to your friend.";
  } catch (error) {
    console.error("Could not copy the invite link.", error);
    input.focus();
    input.select();
    $("invite-feedback").textContent = "Copy failed. Select the link above and copy it.";
  }
}

async function shareInvite() {
  if (!navigator.share) {
    await copyInvite();
    return;
  }
  try {
    await navigator.share({
      title: "Join my LIGHT WARS: ARENA game",
      text: `Scan the QR code or open this link to join room ${room}.`,
      url: $("invite-link").value
    });
    $("invite-feedback").textContent = "Game invitation shared.";
  } catch (error) {
    if (error.name !== "AbortError") {
      console.error("Could not share the invite link.", error);
      $("invite-feedback").textContent = "Sharing failed. Copy the room link instead.";
    }
  }
}

function cameraErrorMessage(error) {
  if (!window.isSecureContext) return "Camera access requires HTTPS. Open the game using its secure web address.";
  if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
    return "Camera permission was denied. Allow camera access in your browser settings, then try again.";
  }
  if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") {
    return "No camera was found on this device.";
  }
  if (error.name === "NotReadableError" || error.name === "TrackStartError") {
    return "The camera is busy in another app. Close that app and try again.";
  }
  return `Could not start the camera (${error.message || error.name || "unknown error"}).`;
}

async function startCamera(facing) {
  if (!window.isSecureContext) {
    throw new Error("Camera access requires HTTPS. Open the game using its secure web address.");
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("This browser does not support camera access. Try a current Safari or Chrome browser over HTTPS.");
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      facingMode: { ideal: facing },
      width: { ideal: 1280, max: 1280 },
      height: { ideal: 720, max: 720 },
      frameRate: { ideal: 24, max: 30 }
    }
  });
  const previousStream = cameraStream;
  cameraFeed.srcObject = stream;
  try {
    await cameraFeed.play();
  } catch (error) {
    cameraFeed.srcObject = previousStream;
    stream.getTracks().forEach((track) => track.stop());
    throw error;
  }

  cameraStream = stream;
  cameraFacing = facing;
  cameraReady = true;
  $("camera-gate").hidden = true;
  $("camera-error").textContent = "";
  $("camera-facing").value = facing;
  $("camera-facing-settings").value = facing;
  if (previousStream && previousStream !== stream) previousStream.getTracks().forEach((track) => track.stop());

  for (const track of stream.getVideoTracks()) {
    track.addEventListener("ended", () => {
      if (cameraStream !== stream) return;
      cameraReady = false;
      socket?.close();
      $("camera-gate").hidden = false;
      $("camera-error").textContent = "Camera disconnected. Re-enable camera access to continue playing.";
    }, { once: true });
  }
  if (!socket || socket.readyState === WebSocket.CLOSED) connect();
}

async function setupCamera() {
  $("enable-camera").addEventListener("click", async () => {
    const button = $("enable-camera");
    const requestedFacing = $("camera-facing").value;
    button.disabled = true;
    button.textContent = "REQUESTING CAMERA…";
    $("camera-error").textContent = "";
    void enableMotionAim();
    try {
      await startCamera(requestedFacing);
    } catch (error) {
      console.error("Camera access is required to join the game.", error);
      $("camera-error").textContent = cameraErrorMessage(error);
    } finally {
      button.disabled = false;
      button.textContent = cameraReady ? "CAMERA ACTIVE" : "ENABLE CAMERA & JOIN";
    }
  });
}

async function setupServiceWorker() {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  try {
    await navigator.serviceWorker.register("/sw.js");
  } catch (error) {
    console.error("Could not register the offline app shell.", error);
    showNotice("Offline installation is unavailable in this browser.");
  }
}

function start() {
  try {
    setupKeyboardAndMouse();
    setupTouchControls();
    setupInterface();
    setupCamera();
    setupServiceWorker();
    requestAnimationFrame(animate);
  } catch (error) {
    console.error("Game startup failed.", error);
    showNotice("The camera game could not start in this browser.", 10000);
  }
}

start();
