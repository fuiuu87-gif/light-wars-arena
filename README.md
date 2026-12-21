# LIGHT WARS: ARENA

A browser-based, real-time team arena shooter with a full-screen live camera view, a lightweight HUD, touch and desktop controls, and an installable PWA shell. The 3D arena has been removed. Online play requires an internet connection and a running game server; the offline page does not provide offline multiplayer.

Camera permission is required before joining. The rear camera is selected by default and can be changed to the front camera in settings. Phone motion aims when the browser grants motion-sensor access; otherwise, drag the right side to aim. The camera feed stays on the device and is never sent to the game server; only player actions and match state are synchronized. Camera access requires HTTPS (localhost is also supported).

## Run locally

Requires Node.js 20.19+ or 22.12+.

```sh
npm install
npm run dev
```

Open the Vite URL printed in the terminal (normally `http://localhost:5173`). The game server listens on port 3000 and the development server proxies its WebSocket connection. For a production build:

```sh
npm run build
npm start
```

The production server listens on port 3000 by default; set `PORT` to change it. For remote play, deploy the built app and WebSocket server behind the same HTTPS origin. Phones and tablets must use HTTPS (or localhost) for PWA installation and service workers.

## Play

Open the same URL on multiple devices to join the `arena` room. Rooms can be selected with `?room=your-room`; an optional display name can be set with `?name=Pilot`.

- **Touch:** rotate the phone to aim at another player's marker. The green **LOCKED · 1M AIM ASSIST · SHOOT** label confirms a shot will hit; then hold SHOOT. Players can damage any other player, including teammates; damage is applied to the player who is hit. The 1-meter assist is entirely within the game and does not detect or target real people. If motion aiming is unavailable, drag the right half to aim. Use RELOAD and SWAP as needed; there is no movement joystick.
- **Desktop:** click the camera view to capture the mouse; move the mouse to aim; hold the left mouse button to fire; R reloads and Q switches weapons.
- The settings panel offers adjustable aim sensitivity and front/rear camera selection. Other players appear as lightweight 2D HUD markers over the live camera view.
- **Invite friends:** tap the QR-code button in the top-right corner to show a scannable link for the current room. Friends can scan it or use **Copy Link** / **Share** to join that same room. Use **Scan a Friend's QR** in the invite panel to scan their room code with your back camera and switch rooms in-game.

The server assigns teams, validates shots and damage, tracks ammunition, deaths, respawns, eliminations, and team score. A training bot joins rooms with one human player, so solo players have an enemy to shoot; it is removed when another human joins. A player can join a room by sharing its URL.

## Install as an app

The PWA manifest and service worker provide a cached app shell and offline loading page. On iPhone or iPad, use Safari's **Share → Add to Home Screen**. On Android, use the browser menu's **Install app** or **Add to Home screen** action. The service worker caches pages and assets after they have loaded; online matchmaking and multiplayer combat always require a network connection.

## Publish a public game link

1. Select the **Deploy to Render** button below and sign in to Render.
2. Approve access to this GitHub repository and click **Apply** to create the web service.
3. Wait until Render reports the service is live, then share its `https://...onrender.com` address with friends. Everyone using the same address joins the same `arena` room. The browser asks each player for camera permission; the camera feed stays on their device.

The blueprint selects Render's free service. Free services can sleep when idle and take a little time to wake up; use an always-on paid service if you need the game continuously available.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https%3A%2F%2Fgithub.com%2Ffuiuu87-gif%2Flight-wars-arena)

## Browser and device checks

The interface supports responsive landscape tablet/phone layouts, portrait play with a rotation suggestion, safe-area insets, front/rear camera switching, device-motion aiming where permitted, and touch-drag fallback. The HUD shows one virtual player marker at a time and confirms when it is locked; the server validates locked targets with a 1-meter virtual aim-assist zone, and hit notifications display damage dealt and remaining HP. The camera feed is not used to detect or target real people. Damage received is shown over the player's health bar. Verify actual iOS Safari, Android Chrome/Samsung Internet, and two-device play with physical cameras on hosted HTTPS before release; physical devices are not available in this development environment.
