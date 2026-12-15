import 'dart:async';
import 'package:flutter/foundation.dart';
import 'package:firebase_database/firebase_database.dart';
import '../../auth/auth_service.dart';
import '../../child_app/core/services/rtdb_client_service.dart';
import '../models/child_device.dart';
import '../services/parent_webrtc_service.dart';

/// ViewModel managing Parent Console state, active devices, real-time Firebase RTDB sync,
/// and real WebRTC audio/video streaming sessions.
class ParentViewModel extends ChangeNotifier {
  final RtdbClientService _rtdbClient;
  final ParentWebRtcService _webRtcService;
  final String parentUid;

  final List<ChildDevice> _devices = [];
  ChildDevice? _selectedDevice;
  bool _isLoading = false;
  String? _errorMessage;
  String? _statusMessage;
  Timer? _telemetryPollingTimer;
  Timer? _parentViewingTimer;
  StreamSubscription<DatabaseEvent>? _childrenSubscription;
  final Map<String, Set<String>> _parentViewingSessions = {};

  ParentViewModel({
    RtdbClientService? rtdbClient,
    ParentWebRtcService? webRtcService,
    this.parentUid = 'parent_default_uid',
  })  : _rtdbClient = rtdbClient ?? RtdbClientService(),
        _webRtcService = webRtcService ?? ParentWebRtcService(parentUid: parentUid) {
    _webRtcService.onStreamStateChanged = () {
      _syncParentViewingSessions();
      notifyListeners();
    };
    _webRtcService.onStatusUpdate = (msg) {
      _statusMessage = msg;
      notifyListeners();
    };
    _webRtcService.onError = (err) {
      _errorMessage = err;
      notifyListeners();
    };

    _subscribeToChildren();
    _startTelemetryPolling();
  }

  List<ChildDevice> get devices => List.unmodifiable(_devices);
  ChildDevice? get selectedDevice => _selectedDevice;
  bool get isLoading => _isLoading;
  String? get errorMessage => _errorMessage;
  String? get statusMessage => _statusMessage;
  ParentWebRtcService get webRtc => _webRtcService;

  void selectDevice(ChildDevice device) {
    _selectedDevice = device;
    notifyListeners();
  }

  void _startParentViewingSession(String deviceId, String mode) {
    _parentViewingSessions.putIfAbsent(deviceId, () => <String>{}).add(mode);
    _writeParentViewingState(deviceId, true);
    _parentViewingTimer ??= Timer.periodic(const Duration(minutes: 1), (_) {
      for (final activeDeviceId in _parentViewingSessions.keys.toList()) {
        _writeParentViewingState(activeDeviceId, true);
      }
    });
  }

  void _stopParentViewingSession(String deviceId, String mode) {
    final modes = _parentViewingSessions[deviceId];
    if (modes == null) return;
    modes.remove(mode);
    if (modes.isNotEmpty) return;
    _parentViewingSessions.remove(deviceId);
    _writeParentViewingState(deviceId, false);
    if (_parentViewingSessions.isEmpty) {
      _parentViewingTimer?.cancel();
      _parentViewingTimer = null;
    }
  }

  void _syncParentViewingSessions() {
    for (final entry in _parentViewingSessions.entries.toList()) {
      final activeModes = entry.value.where((mode) {
        switch (mode) {
          case 'camera':
            return _webRtcService.isCameraConnected || _webRtcService.isCameraConnecting;
          case 'audio':
            return _webRtcService.isAudioConnected || _webRtcService.isAudioConnecting;
          case 'screen':
            return _webRtcService.isScreenConnected || _webRtcService.isScreenConnecting;
          default:
            return false;
        }
      }).toSet();
      for (final mode in entry.value.difference(activeModes).toList()) {
        _stopParentViewingSession(entry.key, mode);
      }
    }
  }

  void _stopAllParentViewingSessions(String deviceId) {
    if (_parentViewingSessions.remove(deviceId) == null) return;
    _writeParentViewingState(deviceId, false);
    if (_parentViewingSessions.isEmpty) {
      _parentViewingTimer?.cancel();
      _parentViewingTimer = null;
    }
  }

  void _writeParentViewingState(String deviceId, bool active) {
    final now = DateTime.now().millisecondsSinceEpoch;
    unawaited(() async {
      try {
        final updated = await _rtdbClient.updatePath(
          'devices/$deviceId/control',
          {
            'sessionActive': active,
            'parentViewingAt': now,
            'parentUid': parentUid,
            'deviceId': deviceId,
          },
        );
        if (!updated) {
          _statusMessage = 'Unable to refresh the live-session lease for the child device.';
          notifyListeners();
        }
      } catch (error) {
        _errorMessage = 'Unable to refresh the live-session lease: $error';
        notifyListeners();
      }
    }());
  }

  void clearError() {
    _errorMessage = null;
    notifyListeners();
  }

  void _subscribeToChildren() {
    if (AuthService().currentUserId != parentUid) {
      _errorMessage = 'Parent UID must match the authenticated Firebase user.';
      return;
    }

    _childrenSubscription = FirebaseDatabase.instance
        .ref('parents/$parentUid/children')
        .onValue
        .listen((event) {
      final raw = event.snapshot.value;
      final restoredDevices = <ChildDevice>[];
      if (raw is Map) {
        for (final entry in raw.entries) {
          if (entry.value is! Map) continue;
          final data = Map<String, dynamic>.from(entry.value as Map);
          if (data['status'] == 'deleted' ||
              data['status'] == 'unpaired' ||
              data['isPaired'] == false) {
            continue;
          }
          restoredDevices.add(
            ChildDevice.fromMap(entry.key.toString(), data),
          );
        }
      }

      final selectedDeviceId = _selectedDevice?.deviceId;
      _devices
        ..clear()
        ..addAll(restoredDevices);
      _selectedDevice = null;
      for (final device in _devices) {
        if (device.deviceId == selectedDeviceId) {
          _selectedDevice = device;
          break;
        }
      }
      _selectedDevice ??= _devices.isNotEmpty ? _devices.first : null;
      notifyListeners();
    }, onError: (Object error) {
      _errorMessage = 'Could not load paired child devices: $error';
      notifyListeners();
    });
  }

  // ========================================================================
  // 1. One-time bind code verification and claim
  // ========================================================================

  /// Queries the temporary pending-bind record for an unused code.
  Future<Map<String, dynamic>> verifyPairingCode(String code) async {
    final cleanCode = code.trim().toUpperCase();
    if (!RegExp(r'^FG-[A-Z0-9]{6}$').hasMatch(cleanCode)) {
      return {'valid': false, 'error': 'Enter a valid FG-XXXXXX pairing code.'};
    }

    try {
      final rawData = await _rtdbClient.getPath('pending_binds/$cleanCode');
      if (rawData is! Map) {
        return {
          'valid': false,
          'error': 'This code is invalid, expired, or has already been used.',
        };
      }
      final data = Map<String, dynamic>.from(rawData);
      final isUnused = data['status'] == 'pending_bind';
      final isRetryForClaimingParent =
          data['status'] == 'paired' && data['parentUid'] == parentUid;
      if ((!isUnused && !isRetryForClaimingParent) ||
          data['pairingCode'] != cleanCode ||
          data['deviceId'] is! String ||
          !(data['deviceId'] as String).startsWith('DEV_') ||
          data['childUid'] is! String ||
          data['deviceId'] != 'DEV_${(data['childUid'] as String).toUpperCase()}') {
        return {
          'valid': false,
          'error': 'This code is invalid, expired, or has already been used.',
        };
      }
      return _parseVerificationData(cleanCode, data);
    } catch (e) {
      return {
        'valid': false,
        'error': 'Failed to reach Firebase RTDB: $e',
      };
    }
  }

  Map<String, dynamic> _parseVerificationData(String code, Map<String, dynamic> data) {
    const status = 'pending_bind';
    final model = data['deviceModelName']?.toString() ??
        data['deviceName']?.toString() ??
        data['telemetry']?['deviceModelName']?.toString() ??
        'Android Smartphone';
    final telemetry = data['telemetry'] as Map<String, dynamic>? ?? {};
    final batteryNode = telemetry['battery'] as Map<String, dynamic>? ?? {};
    final battery = (batteryNode['level'] as num?)?.toInt() ??
        (telemetry['batteryLevel'] as num?)?.toInt() ??
        100;

    return {
      'valid': true,
      'code': code,
      'deviceModelName': model,
      'batteryLevel': battery,
      'status': status,
      'platform': data['platform'] ?? 'android',
      'rtdbPath': '/pending_binds/$code',
    };
  }

  /// Claims child device node and adds to Parent active device list
  Future<ChildDevice> confirmPairDevice(String code, {String? customLabel}) async {
    final cleanCode = code.trim().toUpperCase();
    final user = await AuthService().ensureAuthenticatedUser();
    if (user.uid != parentUid) {
      throw StateError('Parent UID must match the authenticated Firebase user.');
    }
    _isLoading = true;
    _errorMessage = null;
    notifyListeners();

    try {
      if (!RegExp(r'^FG-[A-Z0-9]{6}$').hasMatch(cleanCode)) {
        throw StateError('Enter a valid FG-XXXXXX pairing code.');
      }
      final pendingRef = FirebaseDatabase.instance.ref('pending_binds/$cleanCode');
      final pairingSnapshot = await pendingRef.get();
      if (pairingSnapshot.value is! Map) {
        throw StateError('This pairing code is invalid or has already been used.');
      }
      final pairingData =
          Map<String, dynamic>.from(pairingSnapshot.value as Map);
      final deviceId = pairingData['deviceId']?.toString().trim();
      if (deviceId == null || deviceId.isEmpty || deviceId.contains('/')) {
        throw StateError('The pairing code is missing a valid stable deviceId.');
      }
      final childUid = pairingData['childUid']?.toString();
      final isUnused = pairingData['status'] == 'pending_bind';
      final isRetryForClaimingParent =
          pairingData['status'] == 'paired' &&
              pairingData['parentUid'] == user.uid;
      if ((!isUnused && !isRetryForClaimingParent) ||
          pairingData['pairingCode'] != cleanCode ||
          childUid == null ||
          childUid.isEmpty ||
          deviceId != 'DEV_${childUid.toUpperCase()}') {
        throw StateError('This pairing code is invalid or has already been used.');
      }

      final now = DateTime.now().millisecondsSinceEpoch;
      final payload = <String, dynamic>{
        'deviceId': deviceId,
        'childId': deviceId,
        'status': 'paired',
        'isPaired': true,
        'pairedAt': now,
        'parentUid': user.uid,
        'childUid': childUid,
        'deviceModelName': customLabel?.trim().isNotEmpty == true
            ? customLabel!.trim()
            : pairingData['deviceModelName']?.toString() ?? 'Child Device',
      };

      final alreadyClaimedByThisParent =
          pairingData['status'] == 'paired' &&
              pairingData['parentUid'] == user.uid;
      if (!alreadyClaimedByThisParent) {
        final claim = await pendingRef.runTransaction((currentValue) {
          if (currentValue is! Map) return Transaction.abort();
          final current = Map<String, dynamic>.from(currentValue);
          final stillPending = current['status'] == 'pending_bind' &&
              current['parentUid'] == null &&
              current['childUid'] == childUid &&
              current['deviceId'] == deviceId &&
              current['pairingCode'] == cleanCode;
          if (!stillPending) return Transaction.abort();
          return Transaction.success({
            ...current,
            'status': 'paired',
            'parentUid': user.uid,
            'pairedAt': now,
          });
        }, applyLocally: false);
        if (!claim.committed) {
          throw StateError('This pairing code has already been claimed.');
        }
      }

      // Enforce the existing one-device-per-parent behavior.
      final updates = <String, Object?>{};
      for (final oldDevice in _devices) {
        if (oldDevice.deviceId == deviceId) continue;
        updates['parents/$parentUid/children/${oldDevice.deviceId}'] = null;
        updates['devices/${oldDevice.deviceId}/parentUid'] = null;
        updates['devices/${oldDevice.deviceId}/status'] = 'unpaired';
        updates['devices/${oldDevice.deviceId}/isPaired'] = false;
      }
      updates['devices/$deviceId/deviceId'] = deviceId;
      updates['devices/$deviceId/childId'] = deviceId;
      updates['devices/$deviceId/childUid'] = childUid;
      updates['devices/$deviceId/parentUid'] = user.uid;
      updates['devices/$deviceId/status'] = 'paired';
      updates['devices/$deviceId/isPaired'] = true;
      updates['devices/$deviceId/pairedAt'] = now;
      updates['devices/$deviceId/deviceModelName'] = payload['deviceModelName'];
      updates['devices/$deviceId/pairingCode'] = null;
      updates['parents/${user.uid}/children/$deviceId'] = payload;
      updates['pending_binds/$cleanCode'] = null;
      updates['pairings/$cleanCode'] = null;
      updates['user_pairing_codes/$childUid'] = null;
      updates['devices/$cleanCode'] = null;
      await FirebaseDatabase.instance.ref().update(updates);

      final stableSnapshot = await FirebaseDatabase.instance.ref('devices/$deviceId').get();
      final stableData = stableSnapshot.value is Map
          ? Map<String, dynamic>.from(stableSnapshot.value as Map)
          : <String, dynamic>{};
      final newDevice = ChildDevice.fromMap(deviceId, {
        ...stableData,
        ...payload,
      });

      _devices.clear();
      _devices.add(newDevice);
      _selectedDevice = newDevice;
      _isLoading = false;
      notifyListeners();
      return newDevice;
    } catch (e) {
      _isLoading = false;
      _errorMessage = 'Pairing failed: $e';
      notifyListeners();
      rethrow;
    }
  }

  // ========================================================================
  // 2. Real-time telemetry sync through the stable deviceId.
  // ========================================================================

  /// Continuously polls live telemetry for all paired devices from Firebase RTDB
  void _startTelemetryPolling() {
    _telemetryPollingTimer?.cancel();
    _telemetryPollingTimer = Timer.periodic(const Duration(milliseconds: 2500), (_) async {
      if (_devices.isEmpty) return;

      bool hasChanges = false;
      for (int i = 0; i < _devices.length; i++) {
        final dev = _devices[i];
        try {
          final data = await _rtdbClient.getPath('devices/${dev.deviceId}');
          if (data is Map<String, dynamic>) {
            final updated = ChildDevice.fromMap(dev.deviceId, data);
            _devices[i] = updated;
            if (_selectedDevice?.deviceId == dev.deviceId) {
              _selectedDevice = updated;
            }
            if (dev.isOnline && !updated.isOnline) {
              _statusMessage = 'Child device offline or heartbeat stale; active streams disconnected.';
              unawaited(Future.wait([
                _webRtcService.stopCameraStream(dev.deviceId),
                _webRtcService.stopScreenMirror(dev.deviceId),
                _webRtcService.stopAudioStream(dev.deviceId),
              ]).then((_) {}));
            }
            hasChanges = true;
          }
        } catch (_) {}
      }

      if (hasChanges) {
        notifyListeners();
      }
    });
  }

  /// Forces an immediate refresh of telemetry for the selected device
  Future<void> refreshSelectedDevice() async {
    if (_selectedDevice == null) return;
    try {
      final selected = _selectedDevice!;
      final data = await _rtdbClient.getPath('devices/${selected.deviceId}');
      if (data is Map<String, dynamic>) {
        final updated = ChildDevice.fromMap(selected.deviceId, data);
        final idx = _devices.indexWhere((d) => d.deviceId == selected.deviceId);
        if (idx >= 0) _devices[idx] = updated;
        _selectedDevice = updated;
        notifyListeners();
      }
    } catch (_) {}
  }

  // ========================================================================
  // 3. REMOTE SIGNALS & HARDWARE CONTROL OVER RTDB
  // ========================================================================

  /// Triggers immediate hardware GPS fix update from child device
  Future<bool> refreshGpsLocation(String deviceId) async {
    final now = DateTime.now().millisecondsSinceEpoch;
    final stableDeviceId = _resolveDeviceId(deviceId);
    final ok = await _rtdbClient.sendControlCommand(
      stableDeviceId,
      {
        'command': 'syncLocation',
        'commandId': 'cmd_${now}_gps',
        'parentUid': parentUid,
        'deviceId': deviceId,
        'requestedAt': now,
        'ack': false,
        'acknowledged': false,
      },
    );
    if (ok) {
      _statusMessage = 'Dispatched real-time GPS refresh request to child device';
      notifyListeners();
    } else {
      _errorMessage = 'The GPS command could not be written or the child wake request failed.';
      notifyListeners();
    }
    return ok;
  }

  /// Starts real WebRTC remote camera feed
  Future<bool> startCameraStream(String deviceId) async {
    final started = await _webRtcService.startCameraStream(deviceId: deviceId);
    if (started) _startParentViewingSession(deviceId, 'camera');
    return started;
  }

  /// Stops WebRTC remote camera feed
  Future<void> stopCameraStream(String deviceId) async {
    await _webRtcService.stopCameraStream(deviceId);
    _stopParentViewingSession(deviceId, 'camera');
  }

  /// Switches camera lens (Front/Back)
  Future<bool> switchCameraLens(String deviceId) async {
    return await _webRtcService.switchCameraLens(deviceId);
  }

  /// Starts real WebRTC screen mirror
  Future<bool> startScreenMirror(String deviceId) async {
    if (!await _isDeviceFreshlyOnline(deviceId)) {
      _statusMessage = 'Child device offline or heartbeat stale. Retry after it reconnects.';
      notifyListeners();
      return false;
    }
    final started = await _webRtcService.startScreenMirror(deviceId: deviceId);
    if (started) _startParentViewingSession(deviceId, 'screen');
    return started;
  }

  /// Stops screen mirror
  Future<void> stopScreenMirror(String deviceId) async {
    await _webRtcService.stopScreenMirror(deviceId);
    _stopParentViewingSession(deviceId, 'screen');
  }

  /// Starts real one-way remote audio
  Future<bool> startAudioStream(String deviceId) async {
    final started = await _webRtcService.startAudioStream(deviceId: deviceId);
    if (started) _startParentViewingSession(deviceId, 'audio');
    return started;
  }

  String _resolveDeviceId(String id) {
    for (final device in _devices) {
      if (device.deviceId == id) {
        return device.deviceId.isNotEmpty ? device.deviceId : id;
      }
    }
    return id;
  }

  Future<bool> _isDeviceFreshlyOnline(String id) async {
    final normalizedId = id.trim();
    ChildDevice? knownDevice;
    for (final device in _devices) {
      if (device.deviceId == normalizedId) {
        knownDevice = device;
        break;
      }
    }
    final candidates = <String>{
      if (knownDevice?.deviceId.isNotEmpty == true) knownDevice!.deviceId,
      normalizedId,
    };
    for (final candidate in candidates) {
      final data = await _rtdbClient.getPath('devices/$candidate');
      if (data is Map<String, dynamic>) {
        return ChildDevice.fromMap(candidate, data).isOnline;
      }
    }
    return false;
  }

  /// Stops one-way audio
  Future<void> stopAudioStream(String deviceId) async {
    await _webRtcService.stopAudioStream(deviceId);
    _stopParentViewingSession(deviceId, 'audio');
  }

  /// Plays alarm / loud siren on child phone
  Future<bool> playSirenOnChildDevice(String deviceId) async {
    final now = DateTime.now().millisecondsSinceEpoch;
    final stableDeviceId = _resolveDeviceId(deviceId);
    return await _rtdbClient.updatePath(
      'devices/$stableDeviceId/control',
      {
        'command': 'playSiren',
        'commandId': 'cmd_${now}_siren',
        'parentUid': parentUid,
        'deviceId': deviceId,
        'requestedAt': now,
        'ack': false,
        'acknowledged': false,
      },
    );
  }

  /// Sends a generic remote command to child device
  Future<bool> sendRemoteCommand(String deviceId, String command, [Map<String, dynamic>? extra]) async {
    final now = DateTime.now().millisecondsSinceEpoch;
    final stableDeviceId = _resolveDeviceId(deviceId);
    final payload = {
      'command': command,
      'commandId': 'cmd_${now}_$command',
      'requestedAt': now,
      'ack': false,
      'acknowledged': false,
      ...?extra,
      'parentUid': parentUid,
      'deviceId': deviceId,
    };
    return await _rtdbClient.sendControlCommand(stableDeviceId, payload);
  }

  /// Unlinks child device
  Future<void> unpairDevice(String deviceId) async {
    final deviceIndex = _devices.indexWhere((d) => d.deviceId == deviceId);
    final ChildDevice? device = deviceIndex >= 0 ? _devices[deviceIndex] : null;

    final stableDeviceId = device?.deviceId ?? deviceId;
    await _webRtcService.stopCameraStream(stableDeviceId);
    await _webRtcService.stopScreenMirror(stableDeviceId);
    await _webRtcService.stopAudioStream(stableDeviceId);
    _stopAllParentViewingSessions(stableDeviceId);

    final updates = <String, Object?>{
      if (device != null) 'parents/$parentUid/children/${device.deviceId}': null,
      'devices/$stableDeviceId/parentUid': null,
      'devices/$stableDeviceId/status': 'unpaired',
      'devices/$stableDeviceId/isPaired': false,
      'devices/$stableDeviceId/pairingCode': null,
    };
    await FirebaseDatabase.instance.ref().update(updates);

    if (device != null) _devices.removeAt(deviceIndex);
    if (_selectedDevice?.deviceId == stableDeviceId) {
      _selectedDevice = _devices.isNotEmpty ? _devices.first : null;
    }
    notifyListeners();
  }

  @override
  void dispose() {
    _telemetryPollingTimer?.cancel();
    _parentViewingTimer?.cancel();
    for (final deviceId in _parentViewingSessions.keys.toList()) {
      _writeParentViewingState(deviceId, false);
    }
    _parentViewingSessions.clear();
    _childrenSubscription?.cancel();
    _webRtcService.dispose();
    super.dispose();
  }
}
