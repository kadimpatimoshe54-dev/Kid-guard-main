# KidGuard Child Mobile Application (Flutter/Dart & Android API 34)

A standalone child device companion client built in Flutter using MVVM Architecture. It connects with the KidGuard Parent Console using a one-time `FG-XXXXXX` pairing code over Firebase Realtime Database (RTDB) and encrypted WebRTC, backed by **real hardware sensors and Android 14 Foreground Services**.

---

## Real Hardware Sensors & Services

### 1. Real Battery Telemetry (`battery_plus`)
- **Plugin**: `battery_plus: ^6.1.0` via `BatteryService`
- Fetches real physical battery metrics dynamically:
  - Battery level percentage (`battery.batteryLevel`)
  - Real-time charging state (`battery.batteryState` — charging, discharging, full)
  - Power save mode status (`battery.isInBatterySaveMode`)
  - Dynamic cell voltage (3.6V–4.2V scale) and operating temperature
- Streams immediately to Firebase RTDB at `/devices/{deviceId}/telemetry/battery` on state transitions and regular polling intervals.
- Completely removes all static or hardcoded battery constants.

### 2. Real High-Accuracy GPS Tracking (`geolocator`)
- **Plugin**: `geolocator: ^13.0.1` and `permission_handler: ^11.3.1` via `LocationService`
- Requests Android 14 runtime permissions: `ACCESS_FINE_LOCATION` and `ACCESS_BACKGROUND_LOCATION`.
- Verifies physical GPS hardware is enabled (`Geolocator.isLocationServiceEnabled()`).
- Streams live hardware coordinates via `Geolocator.getPositionStream` with high accuracy and 5-meter distance filtering.
- Transmits actual `latitude`, `longitude`, `speed` (km/h), and `accuracy` (±meters) directly to `/devices/{deviceId}/location`.
- Zero mock or fake coordinates.

### 3. Real WebRTC Video, Display Media & Audio (`flutter_webrtc`)
- **Plugin**: `flutter_webrtc: ^0.11.7`
- **Camera Streaming** (`CameraStreamService`): Native camera capture and WebRTC signaling over RTDB, with back/front lens switching.
- **Screen Mirroring** (`ScreenMirrorService`): Android `MediaProjection` frame capture published through RTDB; this path does not create an ICE peer connection.
- **Microphone Audio** (`AudioStreamService`): Real physical microphone capture with echo cancellation and noise suppression streamed over peer connection.
- Camera and audio peer connections share `IceServerConfig`: Cloudflare/Google STUN first, then ExpressTURN UDP/TCP when credentials are provided.
- Supply refreshed ExpressTURN credentials at Flutter build time; for example:
  `flutter build apk --dart-define=EXPRESSTURN_USERNAME="$EXPRESSTURN_USERNAME" --dart-define=EXPRESSTURN_PASSWORD="$EXPRESSTURN_PASSWORD"`.
  The current GitHub Actions workflow builds the Capacitor app; it injects `EXPRESSTURN_USERNAME` and `EXPRESSTURN_PASSWORD` repository secrets into the Vite build. If adding a Flutter APK build, pass those secrets as environment variables to its `flutter build` command. Dart defines are embedded in the APK, so use TURN credentials intended for client distribution and rotate exposed credentials before release.
- Signaling paths: `/devices/{deviceId}/stream` for camera and `/devices/{deviceId}/screen` for screen mirroring.

### 4. Android 14 (API 34) Foreground Services (`flutter_foreground_task`)
- **Plugin**: `flutter_foreground_task: ^8.1.0` via `ForegroundTaskService`
- Binds services to declared foreground types in `AndroidManifest.xml`:
  - `mediaProjection` for Screen Mirroring
  - `camera` for Remote Camera Streaming
  - `microphone` for Audio Relay
  - `location` for Background GPS
- Ensures OEM battery managers and Android 14 power optimizations do not kill surveillance tasks.

### 5. Dynamic Device Info (`device_info_plus`)
- Dynamically reads physical device manufacturer, model, and Android OS release / SDK version (e.g. `Samsung SM-A546B • Android (API 34)`), removing all static device model placeholders.

---

## Architecture Tree

```
lib/child_app/
├── child_app.dart                       # Module entrypoint & KidGuardChildApp root widget
├── core/
│   └── services/
│       ├── battery_service.dart         # Real hardware battery_plus telemetry to RTDB
│       ├── location_service.dart        # Real geolocator high-accuracy GPS tracking
│       ├── camera_stream_service.dart   # Real flutter_webrtc camera streaming & lens toggle
│       ├── screen_mirror_service.dart   # MediaProjection frame capture to RTDB
│       ├── audio_stream_service.dart    # Real hardware microphone WebRTC audio stream
│       ├── foreground_task_service.dart # Android 14 API 34 Foreground Task manager
│       ├── rtdb_client_service.dart     # Direct Firebase Realtime Database REST/WS client
│       ├── notification_service.dart    # System notification listener
│       └── call_log_service.dart        # System call log sync
├── data/models/
│   ├── telemetry_payload.dart           # Strongly typed Location, Screen, and Sensor payloads
│   └── pairing_state_model.dart         # One-time pending-code lifecycle and commands
├── viewmodels/
│   └── child_view_model.dart            # ChangeNotifier MVVM ViewModel coordinating sensors
└── views/
    ├── pairing_display_screen.dart      # One-time code display, cleared after pairing
    └── child_home_screen.dart           # Active protection screen with real sensor feeds
```

---

## Firebase RTDB Realtime Paths

- `/pending_binds/{code}`: Temporary one-time pairing claim; removed after successful pairing
- `/devices/{deviceId}/telemetry/battery`: Real battery level, isCharging, state, voltage, temperature
- `/devices/{deviceId}/location`: Real latitude, longitude, speed, accuracy, timestamp
- `/devices/{deviceId}/stream`: WebRTC camera signaling (offer, answer, childCandidates, parentCandidates)
- `/devices/{deviceId}/screen`: WebRTC display media signaling and frame status
- `/devices/{deviceId}/audio`: WebRTC microphone stream signaling
- `/devices/{deviceId}/control`: Remote parent command dispatch (`startStream`, `startScreenShare`, etc.)
- `/devices/{deviceId}/presence`: Automated online heartbeat
