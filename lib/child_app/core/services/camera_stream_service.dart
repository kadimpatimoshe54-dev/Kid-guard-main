import 'dart:convert';
import 'package:flutter/services.dart';
import 'foreground_task_service.dart';
import '../../../shared/ice_server_config.dart';

class CameraStreamService {
  static const MethodChannel _channel =
      MethodChannel('com.kidguard.app/native_stream');

  final ForegroundTaskService _foregroundService;

  bool _isStreaming = false;
  bool _isDisposed = false;
  String _cameraFacing = 'back';
  String _currentDeviceId = '';
  String _parentUid = '';
  String? _lastError;

  void Function(bool isStreaming)? onStreamStateChanged;
  void Function(String error)? onError;

  CameraStreamService({
    ForegroundTaskService? foregroundService,
  }) : _foregroundService = foregroundService ?? ForegroundTaskService();

  bool get isStreaming => _isStreaming;
  String get cameraFacing => _cameraFacing;
  dynamic get localStream => null;
  String? get lastError => _lastError;

  Future<bool> startStream({
    required String deviceId,
    required String parentUid,
    String cameraFacing = 'back',
    String uid = '',
    String apiKey = '',
    String databaseURL = '',
    String refreshToken = '',
    List<dynamic>? iceServers,
  }) async {
    if (_isDisposed) return false;

    final cleanedDeviceId = deviceId.trim();
    if (cleanedDeviceId.isEmpty) {
      _lastError = 'Device ID is required to start camera stream.';
      if (!_isDisposed) onError?.call(_lastError!);
      return false;
    }

    _currentDeviceId = cleanedDeviceId;
    _parentUid = parentUid;
    _cameraFacing = cameraFacing;
    _lastError = null;

    try {
      final started = await _channel.invokeMethod<bool>('startCameraService', {
        'deviceId': _currentDeviceId,
        'uid': uid,
        'parentUid': _parentUid,
        'apiKey': apiKey,
        'databaseURL': databaseURL,
        'refreshToken': refreshToken,
        'iceServers': jsonEncode(
          iceServers ?? IceServerConfig.iceServers,
        ),
        'cameraFacing': _cameraFacing,
        'mode': 'camera',
      });

      if (_isDisposed) return false;

      if (started != true) {
        _lastError = 'Native camera foreground service failed to start.';
        _isStreaming = false;
        if (!_isDisposed) onError?.call(_lastError!);
        return false;
      }

      _isStreaming = true;
      try {
        await _foregroundService.updateNotification(
          title: 'KidGuard Camera Active',
          text: 'Native foreground camera stream running ($_cameraFacing)',
        );
      } catch (_) {}

      if (_isDisposed) return true;
      onStreamStateChanged?.call(true);
      return true;
    } catch (e) {
      _isStreaming = false;
      if (_isDisposed) return false;
      _lastError = 'Camera bridge error: $e';
      onError?.call(_lastError!);
      return false;
    }
  }

  Future<bool> switchCamera({
    required String deviceId,
    String? preferredFacing,
    String commandId = '',
  }) async {
    if (_isDisposed) return false;

    final cleanedDeviceId = deviceId.trim().isNotEmpty
        ? deviceId.trim()
        : _currentDeviceId.trim();
    if (cleanedDeviceId.isEmpty) {
      _lastError = 'Device ID is required to switch camera.';
      if (!_isDisposed) onError?.call(_lastError!);
      return false;
    }

    final previousFacing = _cameraFacing;
    final nextFacing =
        preferredFacing ?? (_cameraFacing == 'front' ? 'back' : 'front');

    _currentDeviceId = cleanedDeviceId;
    _cameraFacing = nextFacing;
    _lastError = null;

    try {
      final switched = await _channel.invokeMethod<bool>('switchCamera', {
        'deviceId': _currentDeviceId,
        'cameraFacing': _cameraFacing,
        'commandId': commandId.isEmpty
            ? DateTime.now().millisecondsSinceEpoch.toString()
            : commandId,
        'mode': 'camera',
      });

      if (_isDisposed) return false;

      if (switched != true) {
        _cameraFacing = previousFacing;
        _lastError = 'Native camera switch returned false.';
        onError?.call(_lastError!);
        return false;
      }

      return true;
    } catch (e) {
      _cameraFacing = previousFacing;
      if (_isDisposed) return false;
      _lastError = 'Camera switch bridge error: $e';
      onError?.call(_lastError!);
      return false;
    }
  }

  Future<bool> stopStream(String deviceId) async {
    final cleanedDeviceId = deviceId.trim().isNotEmpty
        ? deviceId.trim()
        : _currentDeviceId.trim();
    if (cleanedDeviceId.isNotEmpty) {
      _currentDeviceId = cleanedDeviceId;
    }

    final wasStreaming = _isStreaming;
    _isStreaming = false;
    _lastError = null;

    try {
      await _channel.invokeMethod<bool>('stopCameraService', {
        'deviceId': _currentDeviceId,
        'mode': 'camera',
      });
    } catch (e) {
      if (_isDisposed) return false;
      _lastError = 'Stop camera bridge error: $e';
      onError?.call(_lastError!);
      return false;
    }

    try {
      await _foregroundService.updateNotification(
        title: 'KidGuard Protection Active',
        text: 'Continuous telemetry sync active',
      );
    } catch (_) {}

    if (!_isDisposed && wasStreaming) {
      onStreamStateChanged?.call(false);
    }
    return true;
  }

  void dispose() {
    if (_isDisposed) return;
    _isDisposed = true;
  }
}