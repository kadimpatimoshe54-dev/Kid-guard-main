# KidGuard Kid Pro 🛡️ — Professional Parental Control Suite

KidGuard Kid Pro is a parental control and child protection suite built with **Flutter / Dart** for native mobile companions (Android 14 API 34+) and a **React + TypeScript** web dashboard. It features real-time Firebase Realtime Database synchronization, peer-to-peer WebRTC streaming, continuous telemetry, and one-time `FG-XXXXXX` pairing codes.

### 🚀 Powerful Features (FlashGet Kids Parity):
- **Child Device Presence**: The heartbeat foreground service attempts a presence sync every 15 seconds after the previous sync completes, while Android permits it. It starts on a high-priority FCM wake or while the child app is visible and uses WorkManager as a recovery fallback. Credentials are encrypted with an Android Keystore key before being stored in private SharedPreferences, and are cleared only by the explicit stop action. Android 15 limits `dataSync` foreground-service runtime, so the OS, force-stop, network loss, and manufacturer battery policies can interrupt the interval; the boot receiver schedules recovery work without directly starting media services.
- **Real-Time Screen Mirroring**: High-performance frame capture with low latency.
- **WebRTC Camera & Audio**: Encrypted, peer-to-peer environmental monitoring.
- **Capacitor Android Streaming**: Child-side camera/WebRTC and MediaProjection RTDB screen sync run under visible Android foreground notifications with a Stop action. On Android 14+, camera and microphone foreground services can only start while KidGuard is visible; background start requests are rejected. An active stream service is configured to survive Recents dismissal, but force-stop, permission revocation, OS restrictions, and device/OEM process termination can still stop a stream.
- **Child-Approved Remote Camera / Audio**: A parent start request wakes the heartbeat and displays an Allow / Decline notification. Camera or microphone streaming starts only after the child taps Allow and KidGuard is visible.
- **Account Security**: Firebase Email & Password authentication with persistent sessions and authenticated data sync.
- **Offline Persistence**: Database persistence enabled for reliable tracking in poor connectivity.

---

## Complete Onboarding & Pairing Architecture

### 1. Initial App Launch & Authentication
- **Persistent Auth Check**: On startup, KidGuard restores a persistent Email & Password Firebase session; unauthenticated users must sign in before pairing or syncing.
- **Email & Password Login / Register**: Account creation and sign-in use Firebase Email & Password credentials.
- Implemented in Flutter (`lib/auth/screens/auth_screen.dart`, `lib/auth/auth_service.dart`) and Web (`src/App.tsx`, `src/components/AuthModal.tsx`).

### 2. Device Role Selection (Parent vs. Child)
- After authentication, users configure the device role with intuitive visual selection:
  - **"I am a Parent" (Parent Console)**: Supervises family devices, views live GPS on maps, mirrors screens, streams remote cameras, inspects notifications, call logs, and screen-time analytics.
  - **"I am a Child" (Child Protection Client)**: Uses a stable `/devices/DEV_<UID>` identity for telemetry and streams, and displays a one-time `FG-XXXXXX` code only while pairing is pending.
- "Remember this choice" setting persists the device role, with seamless top-bar role switching available at any time.
- Implemented in Flutter (`lib/role_selection/screens/role_selection_screen.dart`) and Web (`src/App.tsx`).

### 3. One-Time Pairing Code Generation & Validation
- **Child Device Code Generation**:
  - Generates a cryptographically random `FG-XXXXXX` code and publishes its pending claim under `/pending_binds/{code}`.
  - Keeps live telemetry, commands, presence, and streams under `/devices/DEV_<UID>`; the temporary code is not a device path.
  - Reuses a pending code for the same child account, then removes it and its lookup mapping as part of a successful claim.
- **Parent Device Code Validation**:
  - The Parent Console provides a dedicated "Pair Device" input screen / modal.
  - The parent validates and claims the code at `/pending_binds/{code}`. The claim is one-time and removes the pending record and code lookup.
  - A successful claim links the stable device ID to the parent and establishes telemetry and remote command streaming.
- Implemented in Flutter (`lib/parent_app/views/pair_device_screen.dart`, `lib/parent_app/viewmodels/parent_view_model.dart`, `lib/child_app/views/pairing_display_screen.dart`, `lib/child_app/viewmodels/child_view_model.dart`) and Web (`src/components/AddChildModal.tsx`, `src/services/firebase.ts`, `src/App.tsx`).

---

## Flutter Architecture (`lib/`)

```
lib/
├── main.dart                               # App entrypoint coordinating Auth, Role, and Apps
├── auth/
│   ├── auth_service.dart                   # Persistent Email & Password Firebase session manager
│   └── screens/
│       └── auth_screen.dart                # Email/Password login and registration form
├── role_selection/
│   └── screens/
│       └── role_selection_screen.dart      # Role chooser: Parent Console vs Child Companion
├── parent_app/
│   ├── parent_app.dart                     # Parent module export
│   ├── models/
│   │   └── child_device.dart               # ChildDevice model with battery, location, presence
│   ├── viewmodels/
│   │   └── parent_view_model.dart          # RTDB polling, pairing validation & remote commands
│   └── views/
│       ├── pair_device_screen.dart         # One-time FG-XXXXXX input & pending-bind verification
│       └── parent_dashboard_screen.dart    # Full Parent Dashboard with telemetry & streaming
└── child_app/
    ├── child_app.dart                      # Child module export
    ├── core/services/
    │   ├── rtdb_client_service.dart        # Direct Firebase RTDB REST & WebSocket client
    │   ├── camera_stream_service.dart      # WebRTC camera streaming
    │   ├── location_service.dart           # Background GPS streaming
    │   ├── screen_mirror_service.dart      # Android 14 MediaProjection capture
    │   ├── notification_service.dart       # Notification sync
    │   └── call_log_service.dart           # Call history sync
    ├── data/models/
    │   ├── pairing_state_model.dart        # One-time pending-code lifecycle
    │   └── telemetry_payload.dart          # Typed telemetry payloads
    ├── viewmodels/
    │   └── child_view_model.dart           # MVVM ViewModel publishing to /devices/DEV_<UID>
    └── views/
        ├── pairing_display_screen.dart     # One-time pairing-code display
        └── child_home_screen.dart          # Active protection & background service toggles
```

---

## Web Architecture (`src/`)

- **Interactive Role Switcher**: Test both Parent Console and Child Client directly in the browser.
- **Firebase Realtime Database**: Synchronized paths:
  - `/pending_binds/{code}`: Temporary, claimable `FG-XXXXXX` records, removed after pairing
  - `/devices/DEV_<UID>`: Telemetry, battery, location, presence, control, and stream state
  - `/devices/DEV_<UID>/control`: Parent commands (`startStream`, `startScreenShare`, etc.)
  - `/devices/DEV_<UID>/screen`: Frame buffer and mirroring state
  - `/parents/{parentUid}/children`: Linked family devices

---

## Development

```bash
# Web preview & build
npm install
cp .env.example .env
# Set VITE_METERED_API_KEY in .env before starting the dev server.
# For GitHub Actions APK builds, add VITE_METERED_API_KEY as a repository Actions secret.
npm run build
npm run dev

# Standalone Flutter mobile app
flutter pub get
flutter run
```

### Child wake endpoint (Firebase Spark-compatible)

The Android FCM receiver requires the Android app configuration from Firebase Console. Register the Android application as `com.kidguard.app` and place its `google-services.json` at `android/app/google-services.json` (do not commit that file). The repository's web Firebase configuration is not an Android FCM configuration.

Deploy `functions/` as a standalone Node.js web service on Render or another Node host (Node 24): set its root directory to `functions`, install with `npm install`, and use `npm start`. Configure these server environment variables:

- `FIREBASE_SERVICE_ACCOUNT`: the full service-account JSON for project `kidguard-3b499`, stored as a host secret (never put it in app/web code or commit it).
- `FIREBASE_DATABASE_URL`: `https://kidguard-3b499-default-rtdb.asia-southeast1.firebasedatabase.app` (optional; this is the default).

The service account needs Realtime Database read access and Firebase Cloud Messaging send access; ensure the Firebase Cloud Messaging API is enabled for the project. Verify `GET https://<your-host>/health` returns `{"status":"ok"}`.

Set the parent web console's `VITE_WAKE_API_URL` to the server base URL in `.env`. For Flutter builds, pass `--dart-define=KIDGUARD_WAKE_API_URL=https://<your-host>`. The parent first writes `/devices/{deviceId}/control`, then calls `POST /wake` with its Firebase ID token. Only camera, microphone, screen-mirroring, and location commands request a wake; other control commands do not. The endpoint confirms the parent owns the paired device and that RTDB contains the same fresh, pending command before sending an FCM data message with Android high priority. A successful response contains the FCM `name`.

The FCM message has no `notification` field, so FCM itself does not display a notification. KidGuard intentionally still shows its child approval prompt for camera and microphone requests; streaming remains blocked until the child approves. If `dispatchHeartbeatWake` was previously deployed as a Cloud Function, remove that old trigger before using the endpoint to avoid duplicate wake messages.
