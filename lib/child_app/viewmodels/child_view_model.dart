import 'dart:async';
import 'dart:math';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart' as android_plugins;
import 'package:device_info_plus/device_info_plus.dart';
import 'package:firebase_database/firebase_database.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../auth/auth_service.dart';
import '../data/models/telemetry_payload.dart';
import '../core/services/rtdb_client_service.dart';
import '../core/services/battery_service.dart';
import '../core/services/location_service.dart';
import '../core/services/notification_service.dart';
import '../core/services/call_log_service.dart';
import '../core/services/app_usage_service.dart';
import '../core/services/camera_stream_service.dart';
import '../core/services/screen_mirror_service.dart';
import '../core/services/audio_stream_service.dart';
import '../core/services/foreground_task_service.dart';

/// MVVM ViewModel coordinating Child Device real sensors, pairing lifecycle, and RTDB telemetry.
/// Strict production implementation: zero mock data, starts unpaired, reads real hardware sensors.
class ChildViewModel extends ChangeNotifier {
  final RtdbClientService _rtdbClient;
  final BatteryService batteryService;
  final LocationService locationService;
  final NotificationService notificationService;
  final CallLogService callLogService;
  final AppUsageService appUsageService;
  final CameraStreamService cameraStreamService;
  final ScreenMirrorService screenMirrorService;
  final AudioStreamService audioStreamService;
  final ForegroundTaskService foregroundTaskService;

  // State
  late String _deviceId;
  late String _pairingCode;
  bool _isPaired = false; // Strictly starts unpaired until claimed in RTDB
  Timer? _pairingCheckTimer;
  Timer? _heartbeatTimer;
  bool _heartbeatWriteInFlight = false;
  bool _handlingParentUnlink = false;
  String? _parentUid;
  String? _accountUid;
  String? _childUid;
  String? _childId;
  int _secondsRemaining = 300;
  String? _guardianEmail;
  String? _guardianName;
  String? _guardianPhone;

  // Feature Toggles
  bool _locationEnabled = true;
  bool _notificationsEnabled = true;
  bool _appUsageEnabled = true;
  bool _callLogsEnabled = true;

  // Screen Mirroring State & Error Handling
  String? _screenMirrorError;
  bool _isRequestingScreenPermission = false;

  // Real Hardware Device Telemetry
  int? _batteryLevel;
  bool _isCharging = false;
  String _batteryStateStr = 'unknown';
  String _deviceModelName = 'Android Device (API 34)';
  bool _initializationStarted = false;

  ChildViewModel({
    RtdbClientService? rtdbClient,
    BatteryService? batteryService,
    LocationService? locationService,
    NotificationService? notificationService,
    CallLogService? callLogService,
    AppUsageService? appUsageService,
    CameraStreamService? cameraStreamService,
    ScreenMirrorService? screenMirrorService,
    AudioStreamService? audioStreamService,
    ForegroundTaskService? foregroundTaskService,
  })  : _rtdbClient = rtdbClient ?? RtdbClientService(),
        batteryService = batteryService ?? BatteryService(),
        locationService = locationService ?? LocationService(),
        notificationService = notificationService ?? NotificationService(),
        callLogService = callLogService ?? CallLogService(),
        appUsageService = appUsageService ?? AppUsageService(),
        cameraStreamService = cameraStreamService ?? CameraStreamService(),
        screenMirrorService = screenMirrorService ?? ScreenMirrorService(),
        audioStreamService = audioStreamService ?? AudioStreamService(),
        foregroundTaskService = foregroundTaskService ?? ForegroundTaskService() {
    
    _pairingCode = '';

    // Wire up screen mirror callbacks
    this.screenMirrorService.onError = (err) {
      _screenMirrorError = err;
      notifyListeners();
    };
    this.screenMirrorService.onFrameDispatched = (_) {
      notifyListeners();
    };
    this.screenMirrorService.onStreamingStateChanged = (isStreaming) {
      notifyListeners();
    };

    // Wire up real battery sensor listener
    this.batteryService.onBatteryUpdated = (data) {
      _batteryLevel = data.level;
      _isCharging = data.isCharging;
      _batteryStateStr = data.state;
      this.screenMirrorService.updateBattery(data.level);
      notifyListeners();
    };

    // Wire up real location listener
    this.locationService.onLocationUpdated = (payload) {
      notifyListeners();
    };

  }

  /// Sets the authenticated user UID from the auth service to enable account-based linking
  void setAuthenticatedUser(String uid, String email) {
    if (_initializationStarted) return;
    final authService = AuthService();
    if (!authService.isEmailPasswordAuthenticated || authService.currentUserId != uid) {
      throw StateError('Child setup requires the matching Email & Password account.');
    }
    _initializationStarted = true;
    _accountUid = uid;
    _parentUid = uid;
    _guardianEmail = email;
    _guardianName = "Account Owner";
    unawaited(_initializeDevice());
  }

  // Getters
  String get deviceId => _deviceId;
  String get pairingCode => _pairingCode;
  bool get isPaired => _isPaired;
  int get secondsRemaining => _secondsRemaining;
  bool get locationEnabled => _locationEnabled;
  bool get notificationsEnabled => _notificationsEnabled;
  bool get appUsageEnabled => _appUsageEnabled;
  bool get callLogsEnabled => _callLogsEnabled;
  int get batteryLevel => _batteryLevel ?? 0;
  bool get hasBatteryReading => _batteryLevel != null;
  bool get isCharging => _isCharging;
  String get batteryStateStr => _batteryStateStr;
  String get deviceModelName => _deviceModelName;
  String? get guardianName => _guardianName;
  String? get guardianPhone => _guardianPhone;
  String? get guardianEmail => _guardianEmail;

  // Real sensor readings (no static fake coordinates)
  double get latitude => locationService.lastLocation?.latitude ?? 0.0;
  double get longitude => locationService.lastLocation?.longitude ?? 0.0;
  double get speed => locationService.lastLocation?.speed ?? 0.0;
  double get accuracy => locationService.lastLocation?.accuracy ?? 0.0;
  String get locationAddress => locationService.lastLocation?.address ?? 'Awaiting real GPS hardware fix…';
  bool get hasValidLocationFix => locationService.hasValidFix;

  // Active Background Services Getters
  bool get isScreenMirroring => screenMirrorService.isScreenSharing;
  bool get isCameraStreaming => cameraStreamService.isStreaming;
  bool get isAudioStreaming => audioStreamService.isTransmitting;
  String get cameraFacing => cameraStreamService.cameraFacing;
  String? get screenMirrorError => _screenMirrorError;
  bool get isRequestingScreenPermission => _isRequestingScreenPermission;
  int get screenMirrorFps => screenMirrorService.targetFps;
  int get screenMirrorFrameCount => screenMirrorService.frameCount;

  /// Toggles remote camera stream (Parent-controlled)
  Future<void> toggleCameraStream() async {
    if (isCameraStreaming) {
      await cameraStreamService.stopStream(_deviceId);
    } else {
      await cameraStreamService.startStream(
        deviceId: _deviceId,
        parentUid: _parentUid ?? '',
        cameraFacing: 'back',
      );
    }
    notifyListeners();
  }

  /// Toggles one-way audio streaming
  Future<void> toggleAudioStream() async {
    await audioStreamService.toggleAudioStream(_deviceId, parentUid: _parentUid ?? '');
    notifyListeners();
  }

  /// Initializes device ID, reads real physical hardware info, and starts foreground protection
  Future<void> _initializeDevice() async {
    final authUser = await AuthService().ensureAuthenticatedUser();
    _childUid = authUser.uid;
    _accountUid = authUser.uid;

    // 1. Fetch real physical Android hardware device model and stable ID
    await _detectPhysicalHardwareInfo();

    // Account identity is stable across sign-ins and reinstalls.
    final prefs = await SharedPreferences.getInstance();
    const deviceIdKey = 'kidguard_device_id';
    _deviceId = 'DEV_${_childUid!.toUpperCase()}';
    await prefs.setString(deviceIdKey, _deviceId);
    _childId = _deviceId;
    _pairingCode = '';

    // 3. Start Android 14 (API 34) Foreground Task Service
    await foregroundTaskService.startProtectionService(
      title: 'KidGuard Pro Protection',
      text: 'Synced with account: $_guardianEmail',
    );

    // 4. Initial Setup: Request MediaProjection & Foreground Service permissions ONCE
    await screenMirrorService.initializePermissionsOnce();

    // 5. Restore an existing parent binding before creating a pending bind.
    final deviceData = await _rtdbClient.getPath('devices/$_deviceId');
    final storedParentUid = deviceData is Map
        ? deviceData['parentUid']?.toString().trim()
        : null;
    final deviceStatus =
        deviceData is Map ? deviceData['status']?.toString() : null;

    if (storedParentUid != null &&
        storedParentUid.isNotEmpty &&
        deviceStatus != 'unpaired') {
      _parentUid = storedParentUid;
      _isPaired = true;
      _pairingCode = '';
      await _clearPairingArtifacts();
      _onPairingSuccess();
      _startPairingCheckTimer();
      notifyListeners();
    } else {
      _parentUid = null;
      _isPaired = false;
      final accountChild = await _rtdbClient.getPath(
        'parents/${_accountUid!}/children/$_deviceId',
      );
      final childParentUid = accountChild is Map
          ? accountChild['parentUid']?.toString().trim()
          : null;
      if (accountChild is Map &&
          accountChild['status'] == 'paired' &&
          childParentUid != null &&
          childParentUid.isNotEmpty) {
        _parentUid = childParentUid;
        _isPaired = true;
        _pairingCode = '';
        await _clearPairingArtifacts();
        _onPairingSuccess();
        _startPairingCheckTimer();
        notifyListeners();
      } else {
        await _publishPendingBind();
        _startPairingCheckTimer();
      }
    }

    _startHeartbeat();
    _subscribeToNativeNotifications();
  }

  /// Listens to native Android notifications via EventChannel
  void _subscribeToNativeNotifications() {
    const eventChannel = const android_plugins.EventChannel('com.kidguard.child/notifications');
    eventChannel.receiveBroadcastStream().listen((data) {
      if (!_notificationsEnabled || !_isPaired) return;
      if (data is Map) {
        final payload = NotificationPayload(
          id: '${data['packageName']}_${data['timestamp']}',
          appName: data['packageName'] ?? 'App Alert',
          title: data['title'] ?? 'No Title',
          text: data['text'] ?? 'No Text',
          packageName: data['packageName'] ?? 'unknown',
          timestamp: data['timestamp'] ?? DateTime.now().millisecondsSinceEpoch,
        );
        notificationService.pushNotification(
          deviceId: _deviceId,
          notification: payload,
        );
      }
    }, onError: (err) {
      debugPrint('Error in notification stream: $err');
    });
  }

  /// Detects real physical hardware brand and model using device_info_plus
  Future<void> _detectPhysicalHardwareInfo() async {
    try {
      final deviceInfo = DeviceInfoPlugin();
      if (!kIsWeb && defaultTargetPlatform == TargetPlatform.android) {
        final androidInfo = await deviceInfo.androidInfo;
        final brand = androidInfo.brand.isNotEmpty
            ? '${androidInfo.brand[0].toUpperCase()}${androidInfo.brand.substring(1)}'
            : 'Android';
        final sdk = androidInfo.version.sdkInt;
        final deviceModel = androidInfo.model;
        _deviceModelName = '$brand $deviceModel • Android (API $sdk)';
      } else {
        _deviceModelName = "Child's Physical Device • Android 14 (API 34)";
      }
    } catch (_) {
      _deviceModelName = 'Android Device (API 34)';
    }
    notifyListeners();
  }

  /// Publishes a one-time binding code record into /pending_binds
  /// Reuses one active code per child account, or reserves a fresh one.
  Future<void> _publishPendingBind({bool forceNewCode = false}) async {
    final childUid = _childUid;
    if (childUid == null) throw StateError('Child Firebase Auth UID is unavailable.');
    final database = FirebaseDatabase.instance;

    final stableSnapshot = await database.ref('devices/$_deviceId').get();
    final stableData = stableSnapshot.value;
    if (stableData is Map) {
      final stableParentUid = stableData['parentUid']?.toString();
      final stableStatus = stableData['status']?.toString();
      if (stableParentUid != null &&
          stableParentUid.isNotEmpty &&
          stableStatus != 'unpaired') {
        _parentUid = stableParentUid;
        _pairingCode = '';
        await _clearPairingArtifacts();
        _isPaired = true;
        _onPairingSuccess();
        notifyListeners();
        return;
      }
    }

    final pendingSnapshot = await database
        .ref('pending_binds')
        .orderByChild('childUid')
        .equalTo(childUid)
        .get();
    final pending = pendingSnapshot.value;

    if (pending is Map) {
      for (final entry in pending.entries) {
        final key = entry.key.toString();
        if (entry.value is! Map) continue;
        final record = Map<String, dynamic>.from(entry.value as Map);
        if (!forceNewCode &&
            record['status'] == 'pending_bind' &&
            record['pairingCode'] == key &&
            record['deviceId'] == _deviceId) {
          _pairingCode = key;
          await _writePendingBindRecords(record);
          notifyListeners();
          return;
        }
        if (record['childUid'] == childUid) {
          await database.ref().update({
            'pending_binds/$key': null,
            'devices/$key': null,
          });
        }
      }
    }
    final legacyPendingSnapshot = await database
        .ref('pending_binds')
        .orderByChild('parentUid')
        .equalTo(childUid)
        .get();
    final legacyPending = legacyPendingSnapshot.value;
    if (legacyPending is Map) {
      for (final entry in legacyPending.entries) {
        final key = entry.key.toString();
        if (entry.value is Map &&
            (entry.value as Map)['childUid'] == null &&
            (entry.value as Map)['deviceId'] == _deviceId) {
          await database.ref().update({
            'pending_binds/$key': null,
            'devices/$key': null,
          });
        }
      }
    }

    final previousCode = (await database.ref('user_pairing_codes/$childUid').get()).value;
    if (previousCode is String &&
        RegExp(r'^FG-[A-Z0-9]{6}$').hasMatch(previousCode)) {
      final oldDevice = (await database.ref('devices/$previousCode').get()).value;
      if (oldDevice is Map && oldDevice['childUid'] == childUid) {
        await database.ref('devices/$previousCode').remove();
      }
      await database.ref('user_pairing_codes/$childUid').remove();
    }

    for (var attempt = 0; attempt < 8; attempt++) {
      final code = _generateFlashGetCode();

      final now = DateTime.now().millisecondsSinceEpoch;
      final record = <String, dynamic>{
        'deviceId': _deviceId,
        'childId': _childId,
        'childUid': childUid,
        'pairingCode': code,
        'deviceModelName': _deviceModelName,
        'status': 'pending_bind',
        'createdAt': now,
      };
      final reservation = await database.ref('pending_binds/$code').runTransaction(
        (currentValue) => currentValue == null
            ? Transaction.success(record)
            : Transaction.abort(),
        applyLocally: false,
      );
      if (!reservation.committed) continue;

      _pairingCode = code;
      try {
        await _writePendingBindRecords(record);
        notifyListeners();
        return;
      } catch (_) {
        _pairingCode = '';
        await database.ref('pending_binds/$code').remove();
        rethrow;
      }
    }
    throw StateError('Unable to reserve a unique pairing code. Please try again.');
  }

  Future<void> _writePendingBindRecords(Map<String, dynamic> record) async {
    final code = record['pairingCode']?.toString();
    final childUid = record['childUid']?.toString();
    if (code == null || childUid == null || code != _pairingCode) {
      throw StateError('The pending pairing record is incomplete.');
    }

    await FirebaseDatabase.instance.ref().update({
      'devices/$_deviceId/deviceId': _deviceId,
      'devices/$_deviceId/childId': _childId,
      'devices/$_deviceId/childUid': childUid,
      'devices/$_deviceId/pairingCode': code,
      'devices/$_deviceId/deviceModelName': _deviceModelName,
      'devices/$_deviceId/status': 'pending_bind',
      'user_pairing_codes/$childUid': code,
    });
  }

  Future<void> _clearPairingArtifacts() async {
    final childUid = _childUid;
    if (childUid == null) return;
    _pairingCode = '';

    final database = FirebaseDatabase.instance;
    final storedCode =
        (await database.ref('user_pairing_codes/$childUid').get()).value?.toString();

    final codesToClear = <String>{
      if (storedCode != null &&
          RegExp(r'^FG-[A-Z0-9]{6}$').hasMatch(storedCode))
        storedCode,
    };

    final pendingSnapshot = await database
        .ref('pending_binds')
        .orderByChild('childUid')
        .equalTo(childUid)
        .get();
    final pending = pendingSnapshot.value;
    if (pending is Map) {
      for (final entry in pending.entries) {
        final code = entry.key.toString();
        if (entry.value is Map &&
            (entry.value as Map)['childUid']?.toString() == childUid) {
          codesToClear.add(code);
        }
      }
    }

    for (final code in codesToClear) {
      try {
        await database.ref('pending_binds/$code').remove();
      } catch (e) {
        debugPrint('Could not remove pending_binds/$code: $e');
      }
      try {
        await database.ref('pairings/$code').remove();
      } catch (e) {
        debugPrint('Could not remove pairings/$code: $e');
      }
      try {
        await database.ref('devices/$code').remove();
      } catch (e) {
        debugPrint('Could not remove devices/$code: $e');
      }
    }

    try {
      await database.ref('user_pairing_codes/$childUid').remove();
    } catch (e) {
      debugPrint('Could not remove user_pairing_codes/$childUid: $e');
    }

    try {
      await database.ref('devices/$_deviceId/pairingCode').remove();
    } catch (e) {
      debugPrint('Could not remove devices/$_deviceId/pairingCode: $e');
    }
  }

  Future<void> _clearConsumedPairingCode(String code) async {
    if (!RegExp(r'^FG-[A-Z0-9]{6}$').hasMatch(code)) return;
    final database = FirebaseDatabase.instance;
    final storedCode =
        (await database.ref('user_pairing_codes/$_childUid').get()).value;
    final legacyAlias = await database.ref('devices/$code').get();
    final updates = <String, Object?>{
      'devices/$_deviceId/pairingCode': null,
    };
    if (legacyAlias.value is Map &&
        (legacyAlias.value as Map)['childUid'] == _childUid) {
      updates['devices/$code'] = null;
    }
    if (storedCode == code) {
      updates.addAll({
        'pending_binds/$code': null,
        'pairings/$code': null,
        'user_pairing_codes/$_childUid': null,
      });
    }
    await database.ref().update(updates);
  }

  /// Publishes battery and device telemetry under the paired parent's record.
  Future<void> _publishTelemetryUpdate() async {
    if (_parentUid == null || !_isPaired) return;
    
    final now = DateTime.now().millisecondsSinceEpoch;
    final telemetry = {
      'batteryLevel': _batteryLevel ?? 0,
      'isCharging': _isCharging,
      'platform': 'android',
      'deviceModelName': _deviceModelName,
      'updatedAt': now,
    };

    await _rtdbClient.updatePath('parents/$_parentUid/children/$_childId/telemetry', telemetry);
  }

  /// Actively checks if a parent has claimed the pairing code in RTDB
  void _startPairingCheckTimer() {
    _pairingCheckTimer?.cancel();
    _pairingCheckTimer = Timer.periodic(const Duration(seconds: 4), (_) async {
      if (_isPaired) {
        if (_handlingParentUnlink) return;
        final stableDevice = await _rtdbClient.getPath('devices/$_deviceId');
        if (stableDevice is Map &&
            stableDevice['status'] == 'unpaired' &&
            stableDevice['parentUid'] == null) {
          await _handleParentUnlink();
          return;
        }
        _listenForRemoteCommands();
        return;
      }

      final stableDevice = await _rtdbClient.getPath('devices/$_deviceId');
      final parentUid = stableDevice is Map
          ? stableDevice['parentUid']?.toString()
          : null;
      if (parentUid != null && parentUid.isNotEmpty) {
        _parentUid = parentUid;
        await _markPaired(parentUid);
        return;
      }

      final accountUid = _accountUid;
      if (accountUid == null) return;
      final deviceData = await _rtdbClient.getPath(
        'parents/$accountUid/children/$_deviceId',
      );
      if (deviceData is Map && deviceData['status'] == 'paired') {
        await _markPaired(deviceData['parentUid']?.toString() ?? accountUid);
      }
    });
  }

  Future<void> _markPaired(String parentUid) async {
    _parentUid = parentUid;
    _isPaired = true;
    _pairingCode = '';
    await _clearPairingArtifacts();
    _onPairingSuccess();
    notifyListeners();
  }

  Future<void> _handleParentUnlink() async {
    _handlingParentUnlink = true;
    locationService.stopTracking();
    batteryService.stopMonitoring();
    await cameraStreamService.stopStream(_deviceId);
    await screenMirrorService.stopScreenShare(deviceId: _deviceId);
    await audioStreamService.stopAudioStream(_deviceId);
    _parentUid = null;
    _isPaired = false;
    _pairingCode = '';
    try {
      await _publishPendingBind(forceNewCode: true);
      notifyListeners();
    } finally {
      _handlingParentUnlink = false;
    }
  }

  /// Automatically trigger services and initial telemetry sync upon real pairing
  void _onPairingSuccess() {
    if (_locationEnabled) {
      locationService.startTracking(
        deviceId: _deviceId,
        onUpdateToParent: (data) {
          if (_parentUid != null && _childId != null) {
            _rtdbClient.updatePath('parents/$_parentUid/children/$_childId/location', data);
          }
        },
      );
    }
    batteryService.startMonitoring(
      deviceId: _deviceId,
      onUpdateToParent: (data) {
        if (_parentUid != null && _childId != null) {
          _rtdbClient.updatePath('parents/$_parentUid/children/$_childId/telemetry/battery', data);
        }
      },
    );
    screenMirrorService.initializePermissionsOnce();
    screenMirrorService.startBackgroundCommandListener(_deviceId);
  }

  /// Checks for parent remote control commands under /devices/{deviceId}/control
  Future<void> _listenForRemoteCommands() async {
    final control = await _rtdbClient.getPath('devices/$_deviceId/control');
    if (control is Map<String, dynamic>) {
      final cmd = control['command'] as String?;
      final ack = control['acknowledged'] as bool? ?? false;

      if (cmd != null && !ack) {
        bool commandSuccess = true;
        String? commandError;

        try {
          final cmdLower = cmd.toLowerCase();
          if (cmdLower == 'startstream') {
            await cameraStreamService.startStream(
              deviceId: _deviceId,
              parentUid: _parentUid ?? control['parentUid']?.toString() ?? '',
            );
          } else if (cmdLower == 'stopstream') {
            await cameraStreamService.stopStream(_deviceId);
          } else if (cmdLower == 'switchcamera') {
            await cameraStreamService.switchCamera(
              deviceId: _deviceId,
              preferredFacing: control['cameraFacing'] as String?,
            );
          } else if (cmdLower == 'toggleaudiomute') {
            final updated = await audioStreamService.toggleAudioMute();
            if (!updated) {
              commandSuccess = false;
              commandError = audioStreamService.lastError ??
                  'Unable to update microphone mute state.';
            }
          } else if (cmdLower == 'startscreenshare') {
            final started = await startScreenMirror();
            if (!started) {
              commandSuccess = false;
              commandError = _screenMirrorError ?? 'MediaProjection permission denied by child';
            }
          } else if (cmdLower == 'stopscreenshare') {
            await stopScreenMirror();
          } else if (cmdLower == 'startaudio' || cmdLower == 'startaudiostream') {
            final started = await audioStreamService.startAudioStream(
              deviceId: _deviceId,
              parentUid: _parentUid ?? control['parentUid']?.toString() ?? '',
            );
            if (!started) {
              commandSuccess = false;
              commandError = audioStreamService.lastError ??
                  'Unable to start microphone streaming.';
            }
          } else if (cmdLower == 'stopaudio' || cmdLower == 'stopaudiostream') {
            final stopped = await audioStreamService.stopAudioStream(_deviceId);
            if (!stopped) {
              commandSuccess = false;
              commandError = audioStreamService.lastError ??
                  'Unable to stop microphone streaming.';
            }
          } else if (cmdLower == 'synclocation') {
            await locationService.syncCurrentLocation(_deviceId);
          }
        } catch (e) {
          commandSuccess = false;
          commandError = e.toString();
        }

        await _rtdbClient.updatePath('devices/$_deviceId/control', {
          'ack': true,
          'acknowledged': true,
          'success': commandSuccess,
          'parentUid': _parentUid ?? control['parentUid']?.toString(),
          'deviceId': _deviceId,
          if (commandError != null) 'error': commandError,
          'executedAt': DateTime.now().millisecondsSinceEpoch,
        });
        notifyListeners();
      }
    }
  }

  /// Requests MediaProjection & Foreground Service permissions ONCE during initial setup
  Future<bool> initializeScreenMirrorPermissions() async {
    _screenMirrorError = null;
    _isRequestingScreenPermission = true;
    notifyListeners();

    final granted = await screenMirrorService.initializePermissionsOnce();
    _isRequestingScreenPermission = false;
    if (!granted) {
      _screenMirrorError = 'Screen mirror permission denied during initial setup';
    }
    notifyListeners();
    return granted;
  }

  /// Starts Screen Mirroring with full MediaProjection permission check and error handling
  Future<bool> startScreenMirror({int fps = 12}) async {
    _screenMirrorError = null;
    _isRequestingScreenPermission = true;
    notifyListeners();

    final deviceId = _deviceId.trim();
    if (deviceId.isEmpty) {
      _isRequestingScreenPermission = false;
      _screenMirrorError = 'Device ID is required to start screen share';
      notifyListeners();
      return false;
    }

    try {
      final success = await screenMirrorService.startScreenShare(
        deviceId: deviceId,
        parentUid: _parentUid ?? '',
        fps: fps,
        batteryLevel: _batteryLevel ?? 100,
        deviceModel: _deviceModelName,
      );

      _isRequestingScreenPermission = false;
      if (!success && _screenMirrorError == null) {
        _screenMirrorError = 'Screen capture could not be initiated';
      }
      notifyListeners();
      return success;
    } catch (e) {
      _isRequestingScreenPermission = false;
      _screenMirrorError = 'Screen mirror exception: $e';
      notifyListeners();
      return false;
    }
  }

  /// Stops Screen Mirroring cleanly
  Future<bool> stopScreenMirror() async {
    _isRequestingScreenPermission = false;
    final deviceId = _deviceId.trim();
    if (deviceId.isEmpty) {
      _screenMirrorError = 'Device ID is required to stop screen share';
      notifyListeners();
      return false;
    }

    final success = await screenMirrorService.stopScreenShare(
      deviceId: deviceId,
    );
    _screenMirrorError = null;
    notifyListeners();
    return success;
  }

  /// Toggles Screen Mirroring on or off
  Future<void> toggleScreenMirror() async {
    if (isScreenMirroring) {
      await stopScreenMirror();
    } else {
      await startScreenMirror();
    }
  }

  void clearScreenMirrorError() {
    _screenMirrorError = null;
    notifyListeners();
  }

  /// Publishes one epoch-millisecond heartbeat to the device and paired-parent records.
  void _startHeartbeat() {
    _heartbeatTimer?.cancel();
    Future<void> publishHeartbeat() async {
      if (_heartbeatWriteInFlight) return;
      _heartbeatWriteInFlight = true;
      final now = DateTime.now().millisecondsSinceEpoch;
      final heartbeat = <String, Object?>{
        'online': true,
        'isOnline': true,
        'lastHeartbeat': now,
        'lastSeen': now,
        'ts': now,
        'presence': {
          'online': true,
          'heartbeatAt': now,
          'lastSeen': now,
        },
      };
      final updates = <String, Object?>{};
      heartbeat.forEach((key, value) {
        updates['devices/$_deviceId/$key'] = value;
      });
      if (_isPaired && _parentUid != null && _childId != null) {
        heartbeat.forEach((key, value) {
          updates['parents/$_parentUid/children/$_childId/$key'] = value;
        });
      }

      try {
        await FirebaseDatabase.instance.ref().update(updates);
      } catch (error) {
        debugPrint('RTDB heartbeat update failed: $error');
      } finally {
        _heartbeatWriteInFlight = false;
      }
    }

    unawaited(publishHeartbeat());
    _heartbeatTimer = Timer.periodic(
      const Duration(seconds: 30),
      (_) => unawaited(publishHeartbeat()),
    );
  }

  // Feature Toggle Handlers
  void toggleLocation(bool value) {
    _locationEnabled = value;
    if (_locationEnabled && _isPaired) {
      locationService.startTracking(deviceId: _deviceId);
    } else {
      locationService.stopTracking();
    }
    notifyListeners();
  }

  void toggleNotifications(bool value) {
    _notificationsEnabled = value;
    notifyListeners();
  }

  void toggleAppUsage(bool value) {
    _appUsageEnabled = value;
    notifyListeners();
  }

  void toggleCallLogs(bool value) {
    _callLogsEnabled = value;
    notifyListeners();
  }

  /// Unlinks the child device and publishes a fresh one-time pairing code.
  Future<void> unlinkDevice() async {
    locationService.stopTracking();
    batteryService.stopMonitoring();
    cameraStreamService.stopStream(_deviceId);
    final deviceId = _deviceId.trim();
    if (deviceId.isNotEmpty) {
      await screenMirrorService.stopScreenShare(deviceId: deviceId);
    }
    await audioStreamService.stopAudioStream(_deviceId);

    final oldParentUid = _parentUid;
    await FirebaseDatabase.instance.ref().update({
      if (oldParentUid != null)
        'parents/$oldParentUid/children/$_deviceId': null,
      'devices/$_deviceId/parentUid': null,
      'devices/$_deviceId/status': 'unpaired',
      'devices/$_deviceId/isPaired': false,
      'devices/$_deviceId/pairingCode': null,
    });

    _parentUid = null;
    _isPaired = false;
    await _publishPendingBind();
    _startPairingCheckTimer();
    notifyListeners();
  }

  /// Clears the pairing without deleting the stable account device record.
  Future<void> deleteChildDevice(String deviceCode) async {
    if (deviceCode != _deviceId && deviceCode != _pairingCode) {
      throw ArgumentError.value(deviceCode, 'deviceCode', 'Not this child device.');
    }
    await unlinkDevice();
  }

  /// Resets transient session state before signing out or switching accounts.
  void resetSessionForSignOut() {
    _pairingCheckTimer?.cancel();
    _heartbeatTimer?.cancel();
    _pairingCheckTimer = null;
    _heartbeatTimer = null;
    _heartbeatWriteInFlight = false;
    _handlingParentUnlink = false;
    _initializationStarted = false;
    _isPaired = false;
    _pairingCode = '';
    _parentUid = null;
    _childUid = null;
    _childId = null;
    _accountUid = null;
    notifyListeners();
  }

  String _generateFlashGetCode() {
    const chars = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    final rand = Random.secure();
    final randomPart = List.generate(6, (index) => chars[rand.nextInt(chars.length)]).join();
    return 'FG-$randomPart';
  }

  @override
  void dispose() {
    _pairingCheckTimer?.cancel();
    _heartbeatTimer?.cancel();
    batteryService.dispose();
    locationService.dispose();
    screenMirrorService.dispose();
    cameraStreamService.dispose();
    audioStreamService.dispose();
    super.dispose();
  }
}
