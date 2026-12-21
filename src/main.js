import "./style.css";

const $ = (id) => document.getElementById(id);
const cameraFeed = $("camera-feed");
const notice = $("notice");
const connectionLabel = $("connection");
const room = new URLSearchParams(location.search).get("room") || "arena";
const playerName = new URLSearchParams(location.search).get("name") || `Pilot-${Math.floor(100 + Math.random() * 900)}`;
const mobileDevice = matchMedia("(any-pointer: coarse)").matches || /iPad|iPhone|Android/i.test(navigator.userAgent);
const movement = { forward: false, backward: false, left: false, right: false };
const look = { yaw: 0, pitch: 0 };
const joystick = { x: 0, y: 0, pointerId: null, originX: 0, originY: 0 };
const targetMarkers = new Map();
const defaultWeaponLabels = ["PULSE RIFLE", "SCATTER BLASTER"];

let socket;
let playerId = null;
let currentState = null;
let lastFrame = performance.now();
let lastInputSend = 0;
let lastShot = 0;
let shooting = false;
let sensitivity = 1.2;
let installPrompt = null;
let reconnectDelay = 1000;
let messageTimer;
let audioContext;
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
let localX = 0;
let localZ = 0;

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
      showNotice(message.eliminated ? "ELIMINATION" : `HIT · ${message.hp} HP`);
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
      localX = me.x;
      localZ = me.z;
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
  if (!me) return;
  const activeIds = new Set();
  const horizontalFov = Math.PI / 2;

  for (const enemy of players) {
    if (enemy.id === playerId || enemy.team === me.team || enemy.dead) continue;
    const dx = enemy.x - me.x;
    const dz = enemy.z - me.z;
    const distance = Math.hypot(dx, dz);
    const bearing = Math.atan2(-dx, -dz);
    const relativeYaw = wrapAngle(bearing - look.yaw);
    if (distance > 42 || Math.abs(relativeYaw) > horizontalFov / 2) continue;

    let marker = targetMarkers.get(enemy.id);
    if (!marker) {
      marker = createTargetMarker();
      targetMarkers.set(enemy.id, marker);
    }
    activeIds.add(enemy.id);
    marker.className = `target-marker ${enemy.team}`;
    marker.style.left = `${50 + relativeYaw / horizontalFov * 100}%`;
    marker.style.top = `${clamp(50 - (enemy.y - me.y) * 5, 25, 70)}%`;
    marker.querySelector("b").textContent = enemy.name;
    marker.querySelector("small").textContent = `${enemy.hp} HP · ${Math.round(distance)} m`;
  }

  for (const [id, marker] of targetMarkers) {
    if (!activeIds.has(id)) {
      marker.remove();
      targetMarkers.delete(id);
    }
  }
}

function updateMovement(delta) {
  const forward = Number(movement.forward) - Number(movement.backward) - joystick.y;
  const right = Number(movement.right) - Number(movement.left) + joystick.x;
  const magnitude = Math.hypot(forward, right);
  if (magnitude > 0) {
    const speed = 5.2 * delta / Math.min(1, magnitude);
    const sin = Math.sin(look.yaw);
    const cos = Math.cos(look.yaw);
    localX += (right * cos - forward * sin) * speed;
    localZ += (-right * sin - forward * cos) * speed;
  }
}

function sendInput(now) {
  if (now - lastInputSend < 45) return;
  lastInputSend = now;
  send({ type: "input", movement, x: joystick.x, y: joystick.y, yaw: look.yaw, pitch: look.pitch });
}

function fire() {
  const now = performance.now();
  const interval = currentState?.players.find((player) => player.id === playerId)?.weapon === 1 ? 580 : 115;
  if (!shooting || now - lastShot < interval) return;
  lastShot = now;
  send({ type: "shoot" });
}

function jump() {
  send({ type: "jump" });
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
  const delta = Math.min((now - lastFrame) / 1000, 0.05);
  lastFrame = now;
  updateMovement(delta);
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
  const keyMap = {
    KeyW: "forward", ArrowUp: "forward", KeyS: "backward", ArrowDown: "backward",
    KeyA: "left", ArrowLeft: "left", KeyD: "right", ArrowRight: "right"
  };
  window.addEventListener("keydown", (event) => {
    if (keyMap[event.code]) {
      movement[keyMap[event.code]] = true;
      event.preventDefault();
    } else if (event.code === "Space" && !event.repeat) {
      jump();
      event.preventDefault();
    } else if (event.code === "KeyR") {
      reload();
    } else if (event.code === "KeyQ" || event.code === "Digit1" || event.code === "Digit2") {
      switchWeapon();
    }
  });
  window.addEventListener("keyup", (event) => {
    if (keyMap[event.code]) movement[keyMap[event.code]] = false;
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
    Object.keys(movement).forEach((key) => { movement[key] = false; });
  });
}

function setupTouchControls() {
  const zone = $("joystick-zone");
  const stick = $("joystick");
  const knob = $("joystick-knob");
  const maxRadius = 45;

  zone.addEventListener("pointerdown", (event) => {
    if (joystick.pointerId !== null) return;
    joystick.pointerId = event.pointerId;
    const rect = stick.getBoundingClientRect();
    joystick.originX = rect.left + rect.width / 2;
    joystick.originY = rect.top + rect.height / 2;
    zone.setPointerCapture(event.pointerId);
    updateStick(event);
    event.preventDefault();
  });
  zone.addEventListener("pointermove", (event) => {
    if (event.pointerId === joystick.pointerId) {
      updateStick(event);
      event.preventDefault();
    }
  });
  const releaseStick = (event) => {
    if (event.pointerId !== joystick.pointerId) return;
    joystick.pointerId = null;
    joystick.x = 0;
    joystick.y = 0;
    knob.style.transform = "translate(0, 0)";
  };
  zone.addEventListener("pointerup", releaseStick);
  zone.addEventListener("pointercancel", releaseStick);

  function updateStick(event) {
    const dx = event.clientX - joystick.originX;
    const dy = event.clientY - joystick.originY;
    const length = Math.hypot(dx, dy);
    const scale = length > maxRadius ? maxRadius / length : 1;
    const x = dx * scale;
    const y = dy * scale;
    knob.style.transform = `translate(${x}px, ${y}px)`;
    joystick.x = x / maxRadius;
    joystick.y = -y / maxRadius;
  }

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
  $("jump-button").addEventListener("pointerdown", (event) => { event.preventDefault(); jump(); });
  $("reload-button").addEventListener("pointerdown", (event) => { event.preventDefault(); reload(); });
  $("switch-button").addEventListener("pointerdown", (event) => { event.preventDefault(); switchWeapon(); });
}

function setupInterface() {
  $("settings-toggle").addEventListener("click", () => { $("settings-panel").hidden = false; });
  $("settings-close").addEventListener("click", () => { $("settings-panel").hidden = true; });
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
