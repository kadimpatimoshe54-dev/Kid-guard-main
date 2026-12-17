import 'dart:async';

import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:firebase_database/firebase_database.dart';
import '../../child_app/core/services/rtdb_client_service.dart';
import '../../shared/ice_server_config.dart';

/// Real WebRTC Streaming & Media Rendering Service for Parent Console
/// Manages real P2P video/audio streams and RTDB signaling with the child device.
class ParentWebRtcService {
  final RtdbClientService _rtdbClient;
  final String parentUid;

  final RTCVideoRenderer cameraRenderer = RTCVideoRenderer();
  final RTCVideoRenderer screenRenderer = RTCVideoRenderer();

  RTCPeerConnection? _cameraPeerConnection;
  RTCPeerConnection? _screenPeerConnection;
  RTCPeerConnection? _audioPeerConnection;

  Timer? _cameraSignalingTimer;
  Timer? _screenSignalingTimer;
  Timer? _audioSignalingTimer;
  Timer? _cameraStreamTimeout;
  Timer? _screenStreamTimeout;

  final Set<String> _cameraChildCandidateKeys = {};
  final Set<String> _screenChildCandidateKeys = {};
  final Set<String> _audioChildCandidateKeys = {};
  int _cameraCandidateSequence = 0;
  int _audioCandidateSequence = 0;
  static const int _candidateSlotCount = 32;

  bool _isCameraConnecting = false;
  bool _isCameraConnected = false;
  bool _isScreenConnecting = false;
  bool _isScreenConnected = false;
  bool _isAudioConnecting = false;
  bool _isAudioConnected = false;

  String _currentCameraFacing = 'back';
  String? _lastError;
  bool _isInitialized = false;

  void Function(String status)? onStatusUpdate;
  void Function(String error)? onError;
  void Function()? onStreamStateChanged;

  ParentWebRtcService({
    RtdbClientService? rtdbClient,
    this.parentUid = 'parent_console_uid',
  }) : _rtdbClient = rtdbClient ?? RtdbClientService();

  bool get isCameraConnecting => _isCameraConnecting;
  bool get isCameraConnected => _isCameraConnected;
  bool get isScreenConnecting => _isScreenConnecting;
  bool get isScreenConnected => _isScreenConnected;
  bool get isAudioConnecting => _isAudioConnecting;
  bool get isAudioConnected => _isAudioConnected;
  String get currentCameraFacing => _currentCameraFacing;
  String? get lastError => _lastError;
  bool get isInitialized => _isInitialized;

  /// Initializes hardware video renderers
  Future<void> initializeRenderers() async {
    if (_isInitialized) return;
    try {
      await cameraRenderer.initialize();
      await screenRenderer.initialize();
      _isInitialized = true;
    } catch (e) {
      _lastError = 'Failed to initialize WebRTC renderers: $e';
      onError?.call(_lastError!);
    }
  }

  final Map<String, dynamic> _rtcConfiguration = {
    'iceServers': IceServerConfig.iceServers,
    'sdpSemantics': 'unified-plan',
  };

  // ========================================================================
  // 1. REAL CAMERA STREAMING (WebRTC PeerConnection over RTDB)
  // ========================================================================

  /// Connects to Child Camera stream via real WebRTC signaling
  Future<bool> startCameraStream({
    required String deviceId,
    String cameraFacing = 'back',
  }) async {
    final cleanDeviceId = deviceId.trim();
    if (cleanDeviceId.isEmpty) return false;

    _isCameraConnecting = true;
    _currentCameraFacing = cameraFacing;
    onStatusUpdate?.call('Initiating WebRTC camera session…');
    onStreamStateChanged?.call();

    try {
      await initializeRenderers();
      await stopCameraStream(cleanDeviceId);

      _cameraPeerConnection = await createPeerConnection(_rtcConfiguration);
      _cameraChildCandidateKeys.clear();
      _cameraCandidateSequence = 0;

      // Handle incoming remote video track from child device
      _cameraPeerConnection!.onTrack = (RTCTrackEvent event) {
        if (event.streams.isNotEmpty) {
          _cameraStreamTimeout?.cancel();
          _cameraStreamTimeout = null;
          cameraRenderer.srcObject = event.streams[0];
          _isCameraConnected = true;
          _isCameraConnecting = false;
          onStatusUpdate?.call('Live child camera feed active');
          onStreamStateChanged?.call();
        }
      };

      _cameraPeerConnection!.onConnectionState = (RTCPeerConnectionState state) {
        if (state == RTCPeerConnectionState.RTCPeerConnectionStateConnected) {
          _isCameraConnected = true;
          _isCameraConnecting = false;
          onStatusUpdate?.call('WebRTC Peer Connection Connected');
        } else if (state == RTCPeerConnectionState.RTCPeerConnectionStateFailed ||
            state == RTCPeerConnectionState.RTCPeerConnectionStateDisconnected) {
          _isCameraConnected = false;
          onStatusUpdate?.call('Camera connection $state');
        }
        onStreamStateChanged?.call();
      };

      // Listen for ICE candidates and write to RTDB
      _cameraPeerConnection!.onIceCandidate = (RTCIceCandidate candidate) async {
        final slot = _cameraCandidateSequence++ % _candidateSlotCount;
        await _rtdbClient.updatePath(
          'devices/$cleanDeviceId/stream/parentCandidates/candidate_$slot',
          {
            'candidate': candidate.candidate,
            'sdpMid': candidate.sdpMid,
            'sdpMLineIndex': candidate.sdpMLineIndex,
            'stage': 0,
            'parentUid': parentUid,
            'deviceId': cleanDeviceId,
          },
        );
      };

      // The camera signaling path only negotiates video.
      try {
        await _cameraPeerConnection!.addTransceiver(
          kind: RTCRtpMediaType.RTCRtpMediaTypeVideo,
          init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
        );
      } catch (_) {}

      // Create WebRTC Offer
      final offer = await _cameraPeerConnection!.createOffer({
        'offerToReceiveVideo': true,
      });

      // 0. Pre-emptively clear any stale signaling state to prevent "Signaling off-path" sync errors
      await _rtdbClient.updatePath('devices/$cleanDeviceId/stream', {
        'offer': null,
        'answer': null,
        'childCandidates': null,
        'parentCandidates': null,
        'status': 'initializing',
        'parentUid': parentUid,
        'deviceId': cleanDeviceId,
      });
      await _cameraPeerConnection!.setLocalDescription(offer);

      // 1. Publish offer to RTDB at `/devices/{deviceId}/stream/offer`
      await _rtdbClient.updatePath(
        'devices/$cleanDeviceId/stream',
        {
          'offer': {
            'type': offer.type,
            'sdp': offer.sdp,
            'stage': -1,
            'cameraFacing': _currentCameraFacing,
            'initiator': parentUid,
            'parentUid': parentUid,
            'deviceId': cleanDeviceId,
            'timestamp': DateTime.now().millisecondsSinceEpoch,
          },
          'answer': null,
          'status': 'offer_created',
          'parentUid': parentUid,
          'deviceId': cleanDeviceId,
        },
      );

      // Trigger child device camera start via control command
      final now = DateTime.now().millisecondsSinceEpoch;
      final commandSent = await _rtdbClient.sendControlCommand(
        cleanDeviceId,
        {
          'command': 'startStream',
          'cameraFacing': _currentCameraFacing,
          'commandId': 'cmd_${now}_cam',
          'parentUid': parentUid,
          'deviceId': cleanDeviceId,
          'requestedAt': now,
          'ack': false,
          'acknowledged': false,
        },
      );
      if (!commandSent) {
        throw StateError('The camera command was written, but the child wake request failed.');
      }

      // Start polling for Child's SDP answer & ICE candidates
      _startCameraAnswerListener(cleanDeviceId);
      _cameraStreamTimeout?.cancel();
      _cameraStreamTimeout = Timer(const Duration(seconds: 30), _expireCameraStream);
      return true;
    } catch (e) {
      _isCameraConnecting = false;
      _isCameraConnected = false;
      _lastError = 'Camera signaling failed: $e';
      onError?.call(_lastError!);
      onStreamStateChanged?.call();
      return false;
    }
  }

  void _startCameraAnswerListener(String deviceId) {
    _cameraSignalingTimer?.cancel();
    _cameraSignalingTimer = Timer.periodic(const Duration(milliseconds: 1200), (_) async {
      if (_cameraPeerConnection == null) return;

      try {
        final streamNode = await _rtdbClient.getPath('devices/$deviceId/stream');
        if (streamNode is Map<String, dynamic>) {
          final answer = streamNode['answer'] as Map<String, dynamic>?;

          if (answer != null &&
              _cameraPeerConnection?.signalingState ==
                  RTCSignalingState.RTCSignalingStateHaveLocalOffer) {
            final sdp = answer['sdp'] as String?;
            final type = answer['type'] as String? ?? 'answer';

            if (sdp != null && sdp.isNotEmpty) {
              await _cameraPeerConnection!.setRemoteDescription(
                RTCSessionDescription(sdp, type),
              );
              onStatusUpdate?.call('Remote answer set. Waiting for media frames…');
            }
          }

          // Ingest child ICE candidates
          final childCandidates = streamNode['childCandidates'] as Map<String, dynamic>?;
          if (childCandidates != null &&
              _cameraPeerConnection?.signalingState ==
                  RTCSignalingState.RTCSignalingStateStable) {
            for (final entry in childCandidates.entries) {
              final candItem = entry.value;
              if (candItem is Map<String, dynamic>) {
                final cand = candItem['candidate'] as String?;
                final mid = candItem['sdpMid'] as String?;
                final idx = candItem['sdpMLineIndex'] as int?;
                if (cand != null) {
                  if (!_cameraChildCandidateKeys.add(entry.key)) continue;
                  try {
                    await _cameraPeerConnection!.addCandidate(
                      RTCIceCandidate(cand, mid, idx),
                    );
                  } catch (_) {
                    _cameraChildCandidateKeys.remove(entry.key);
                    rethrow;
                  }
                }
              }
            }
          }
        }
      } catch (_) {}
    });
  }

  /// Switches camera between front and back lens
  Future<bool> switchCameraLens(String deviceId) async {
    _currentCameraFacing = _currentCameraFacing == 'front' ? 'back' : 'front';
    final now = DateTime.now().millisecondsSinceEpoch;

    final commandSent = await _rtdbClient.sendControlCommand(
      deviceId,
      {
        'command': 'switchCamera',
        'cameraFacing': _currentCameraFacing,
        'commandId': 'cmd_${now}_switchCam',
        'parentUid': parentUid,
        'deviceId': deviceId,
        'requestedAt': now,
        'ack': false,
        'acknowledged': false,
      },
    );
    if (!commandSent) {
      _lastError = 'The camera switch command was written, but the child wake request failed.';
      onError?.call(_lastError!);
      return false;
    }

    onStatusUpdate?.call('Switched lens to ${_currentCameraFacing.toUpperCase()}');
    onStreamStateChanged?.call();
    return true;
  }

  /// Stops camera stream and cleans up WebRTC peer connection
  Future<void> stopCameraStream(String deviceId) async {
    _cameraStreamTimeout?.cancel();
    _cameraStreamTimeout = null;
    _cameraSignalingTimer?.cancel();
    _cameraSignalingTimer = null;
    _isCameraConnecting = false;
    _isCameraConnected = false;

    try {
      if (_cameraPeerConnection != null) {
        await _cameraPeerConnection!.close();
        await _cameraPeerConnection!.dispose();
        _cameraPeerConnection = null;
      }
      cameraRenderer.srcObject = null;

      if (deviceId.isNotEmpty) {
        final now = DateTime.now().millisecondsSinceEpoch;
        final commandSent = await _rtdbClient.sendControlCommand(
          deviceId,
          {
            'command': 'stopStream',
            'commandId': 'cmd_${now}_stopCam',
            'parentUid': parentUid,
            'deviceId': deviceId,
            'requestedAt': now,
            'ack': false,
            'acknowledged': false,
          },
        );
        if (!commandSent) {
          throw StateError('The camera stop command was written, but the child wake request failed.');
        }
        await _rtdbClient.updatePath(
          'devices/$deviceId/stream',
          {
            'status': 'stopped',
            'stoppedAt': now,
            'parentUid': parentUid,
            'deviceId': deviceId,
          },
        );
      }
    } catch (error) {
      _lastError = 'Unable to stop camera stream: $error';
      onError?.call(_lastError!);
    }

    onStreamStateChanged?.call();
  }

  // ========================================================================
  // 2. REAL SCREEN MIRRORING (WebRTC DisplayMedia / Frames)
  // ========================================================================

  /// Connects to Child Screen Mirror stream
  Future<bool> startScreenMirror({required String deviceId}) async {
    final cleanDeviceId = deviceId.trim();
    if (cleanDeviceId.isEmpty) return false;

    _isScreenConnecting = true;
    onStatusUpdate?.call('Initiating screen mirror session…');
    onStreamStateChanged?.call();

    try {
      await initializeRenderers();
      await stopScreenMirror(cleanDeviceId);

      _screenPeerConnection = await createPeerConnection(_rtcConfiguration);
      _screenChildCandidateKeys.clear();

      _screenPeerConnection!.onTrack = (RTCTrackEvent event) {
        if (event.streams.isNotEmpty) {
          _screenStreamTimeout?.cancel();
          _screenStreamTimeout = null;
          screenRenderer.srcObject = event.streams[0];
          _isScreenConnected = true;
          _isScreenConnecting = false;
          onStatusUpdate?.call('Live child screen streaming (WebRTC)');
          onStreamStateChanged?.call();
        }
      };

      _screenPeerConnection!.onConnectionState = (RTCPeerConnectionState state) {
        if (state == RTCPeerConnectionState.RTCPeerConnectionStateConnected) {
          _isScreenConnected = true;
          _isScreenConnecting = false;
          onStatusUpdate?.call('Screen mirror connected');
        } else if (state == RTCPeerConnectionState.RTCPeerConnectionStateDisconnected ||
            state == RTCPeerConnectionState.RTCPeerConnectionStateFailed) {
          _isScreenConnected = false;
        }
        onStreamStateChanged?.call();
      };

      _screenPeerConnection!.onIceCandidate = (RTCIceCandidate candidate) async {
        final now = DateTime.now().millisecondsSinceEpoch;
        await _rtdbClient.updatePath(
          'devices/$cleanDeviceId/screen/parentCandidates/$now',
          {
            'candidate': candidate.candidate,
            'sdpMid': candidate.sdpMid,
            'sdpMLineIndex': candidate.sdpMLineIndex,
            'parentUid': parentUid,
            'deviceId': cleanDeviceId,
          },
        );
      };

      try {
        await _screenPeerConnection!.addTransceiver(
          kind: RTCRtpMediaType.RTCRtpMediaTypeVideo,
          init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
        );
      } catch (_) {}

      final offer = await _screenPeerConnection!.createOffer({
        'offerToReceiveVideo': true,
      });
      await _screenPeerConnection!.setLocalDescription(offer);

      // 0. Pre-emptively clear stale screen signaling
      await _rtdbClient.updatePath('devices/$cleanDeviceId/screen', {
        'offer': null,
        'answer': null,
        'childCandidates': null,
        'parentCandidates': null,
        'status': 'initializing',
        'parentUid': parentUid,
        'deviceId': cleanDeviceId,
      });

      await _rtdbClient.updatePath(
        'devices/$cleanDeviceId/screen',
        {
          'offer': {
            'type': offer.type,
            'sdp': offer.sdp,
            'initiator': parentUid,
            'parentUid': parentUid,
            'deviceId': cleanDeviceId,
            'timestamp': DateTime.now().millisecondsSinceEpoch,
          },
          'answer': null,
          'status': 'mirroring',
          'isSharing': true,
          'parentUid': parentUid,
          'deviceId': cleanDeviceId,
        },
      );

      final now = DateTime.now().millisecondsSinceEpoch;
      final commandSent = await _rtdbClient.sendControlCommand(
        cleanDeviceId,
        {
          'command': 'startScreenShare',
          'commandId': 'cmd_${now}_screen',
          'parentUid': parentUid,
          'deviceId': cleanDeviceId,
          'requestedAt': now,
          'ack': false,
          'acknowledged': false,
        },
      );
      if (!commandSent) {
        throw StateError('The screen command was written, but the child wake request failed.');
      }

      _startScreenAnswerListener(cleanDeviceId);
      _screenStreamTimeout?.cancel();
      _screenStreamTimeout = Timer(const Duration(seconds: 30), _expireScreenStream);
      return true;
    } catch (e) {
      _isScreenConnecting = false;
      _isScreenConnected = false;
      _lastError = 'Screen mirror signaling failed: $e';
      onError?.call(_lastError!);
      onStreamStateChanged?.call();
      return false;
    }
  }

  void _startScreenAnswerListener(String deviceId) {
    _screenSignalingTimer?.cancel();
    _screenSignalingTimer = Timer.periodic(const Duration(milliseconds: 1200), (_) async {
      if (_screenPeerConnection == null) return;

      try {
        final screenNode = await _rtdbClient.getPath('devices/$deviceId/screen');
        if (screenNode is Map<String, dynamic>) {
          final answer = screenNode['answer'] as Map<String, dynamic>?;

          if (answer != null &&
              _screenPeerConnection?.signalingState ==
                  RTCSignalingState.RTCSignalingStateHaveLocalOffer) {
            final sdp = answer['sdp'] as String?;
            final type = answer['type'] as String? ?? 'answer';
            if (sdp != null && sdp.isNotEmpty) {
              await _screenPeerConnection!.setRemoteDescription(
                RTCSessionDescription(sdp, type),
              );
              onStatusUpdate?.call('Screen stream established');
            }
          }

          final childCandidates = screenNode['childCandidates'] as Map<String, dynamic>?;
          if (childCandidates != null &&
              _screenPeerConnection?.signalingState ==
                  RTCSignalingState.RTCSignalingStateStable) {
            for (final entry in childCandidates.entries) {
              final candItem = entry.value;
              if (candItem is Map<String, dynamic>) {
                final cand = candItem['candidate'] as String?;
                final mid = candItem['sdpMid'] as String?;
                final idx = candItem['sdpMLineIndex'] as int?;
                if (cand != null) {
                  if (!_screenChildCandidateKeys.add(entry.key)) continue;
                  try {
                    await _screenPeerConnection!.addCandidate(
                      RTCIceCandidate(cand, mid, idx),
                    );
                  } catch (_) {
                    _screenChildCandidateKeys.remove(entry.key);
                    rethrow;
                  }
                }
              }
            }
          }
        }
      } catch (_) {}
    });
  }

  /// Stops screen mirror session
  Future<void> stopScreenMirror(String deviceId) async {
    _screenStreamTimeout?.cancel();
    _screenStreamTimeout = null;
    _screenSignalingTimer?.cancel();
    _screenSignalingTimer = null;
    _isScreenConnecting = false;
    _isScreenConnected = false;

    try {
      if (_screenPeerConnection != null) {
        await _screenPeerConnection!.close();
        await _screenPeerConnection!.dispose();
        _screenPeerConnection = null;
      }
      screenRenderer.srcObject = null;

      if (deviceId.isNotEmpty) {
        final now = DateTime.now().millisecondsSinceEpoch;
        final commandSent = await _rtdbClient.sendControlCommand(
          deviceId,
          {
            'command': 'stopScreenShare',
            'commandId': 'cmd_${now}_stopScreen',
            'parentUid': parentUid,
            'deviceId': deviceId,
            'requestedAt': now,
            'ack': false,
            'acknowledged': false,
          },
        );
        if (!commandSent) {
          throw StateError('The screen stop command was written, but the child wake request failed.');
        }
        await _rtdbClient.updatePath(
          'devices/$deviceId/screen',
          {
            'status': 'standby',
            'isSharing': false,
            'stoppedAt': now,
            'parentUid': parentUid,
            'deviceId': deviceId,
          },
        );
      }
    } catch (error) {
      _lastError = 'Unable to stop screen mirroring: $error';
      onError?.call(_lastError!);
    }

    onStreamStateChanged?.call();
  }

  // ========================================================================
  // 3. REAL ONE-WAY REMOTE AUDIO (WebRTC Audio Receiver)
  // ========================================================================

  Future<bool> startAudioStream({required String deviceId}) async {
    final cleanDeviceId = deviceId.trim();
    if (cleanDeviceId.isEmpty) return false;

    _isAudioConnecting = true;
    onStreamStateChanged?.call();

    try {
      await stopAudioStream(cleanDeviceId);

      _audioPeerConnection = await createPeerConnection(_rtcConfiguration);
      _audioChildCandidateKeys.clear();
      _audioCandidateSequence = 0;
      _audioPeerConnection!.onTrack = (_) {
        _isAudioConnected = true;
        _isAudioConnecting = false;
        onStreamStateChanged?.call();
      };
      _audioPeerConnection!.onConnectionState = (RTCPeerConnectionState state) {
        if (state == RTCPeerConnectionState.RTCPeerConnectionStateConnected) {
          _isAudioConnected = true;
          _isAudioConnecting = false;
        } else if (state == RTCPeerConnectionState.RTCPeerConnectionStateFailed ||
            state == RTCPeerConnectionState.RTCPeerConnectionStateDisconnected ||
            state == RTCPeerConnectionState.RTCPeerConnectionStateClosed) {
          _isAudioConnected = false;
          _isAudioConnecting = false;
        }
        onStreamStateChanged?.call();
      };
      _audioPeerConnection!.onIceCandidate = (RTCIceCandidate candidate) async {
        final slot = _audioCandidateSequence++ % _candidateSlotCount;
        await _rtdbClient.updatePath(
          'devices/$cleanDeviceId/audio/parentCandidates/candidate_$slot',
          {
            'candidate': candidate.candidate,
            'sdpMid': candidate.sdpMid,
            'sdpMLineIndex': candidate.sdpMLineIndex,
            'stage': 0,
            'parentUid': parentUid,
            'deviceId': cleanDeviceId,
          },
        );
      };

      try {
        await _audioPeerConnection!.addTransceiver(
          kind: RTCRtpMediaType.RTCRtpMediaTypeAudio,
          init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
        );
      } catch (_) {}

      final offer = await _audioPeerConnection!.createOffer({
        'offerToReceiveAudio': true,
      });
      await _rtdbClient.updatePath(
        'devices/$cleanDeviceId/audio',
        {
          'offer': null,
          'answer': null,
          'childCandidates': null,
          'parentCandidates': null,
          'status': 'initializing',
          'parentUid': parentUid,
          'deviceId': cleanDeviceId,
        },
      );
      await _audioPeerConnection!.setLocalDescription(offer);

      await _rtdbClient.updatePath(
        'devices/$cleanDeviceId/audio',
        {
          'offer': {
            'type': offer.type,
            'sdp': offer.sdp,
            'stage': -1,
            'parentUid': parentUid,
            'deviceId': cleanDeviceId,
            'timestamp': DateTime.now().millisecondsSinceEpoch,
          },
          'answer': null,
          'status': 'transmitting',
          'parentUid': parentUid,
          'deviceId': cleanDeviceId,
        },
      );

      final now = DateTime.now().millisecondsSinceEpoch;
      final commandSent = await _rtdbClient.sendControlCommand(
        cleanDeviceId,
        {
          'command': 'startAudio',
          'commandId': 'cmd_${now}_audio',
          'parentUid': parentUid,
          'deviceId': cleanDeviceId,
          'requestedAt': now,
          'ack': false,
          'acknowledged': false,
        },
      );
      if (!commandSent) {
        throw StateError('The microphone command was written, but the child wake request failed.');
      }

      _startAudioAnswerListener(cleanDeviceId);
      onStreamStateChanged?.call();
      return true;
    } catch (e) {
      _isAudioConnecting = false;
      _isAudioConnected = false;
      _lastError = 'Audio signaling error: $e';
      onError?.call(_lastError!);
      onStreamStateChanged?.call();
      return false;
    }
  }

  void _startAudioAnswerListener(String deviceId) {
    _audioSignalingTimer?.cancel();
    _audioSignalingTimer = Timer.periodic(const Duration(milliseconds: 1500), (_) async {
      if (_audioPeerConnection == null) return;
      try {
        final audioNode = await _rtdbClient.getPath('devices/$deviceId/audio');
        if (audioNode is Map<String, dynamic>) {
          final answer = audioNode['answer'] as Map<String, dynamic>?;
          if (answer != null &&
              _audioPeerConnection?.signalingState ==
                  RTCSignalingState.RTCSignalingStateHaveLocalOffer) {
            final sdp = answer['sdp'] as String?;
            final type = answer['type'] as String? ?? 'answer';
            if (sdp != null) {
              await _audioPeerConnection!.setRemoteDescription(
                RTCSessionDescription(sdp, type),
              );
            }
          }

          final childCandidates = audioNode['childCandidates'] as Map<String, dynamic>?;
          if (childCandidates != null &&
              _audioPeerConnection?.signalingState ==
                  RTCSignalingState.RTCSignalingStateStable) {
            for (final entry in childCandidates.entries) {
              final candidateData = entry.value;
              if (candidateData is Map<String, dynamic>) {
                final candidate = candidateData['candidate'] as String?;
                final mid = candidateData['sdpMid'] as String?;
                final index = candidateData['sdpMLineIndex'] as int?;
                if (candidate != null) {
                  if (!_audioChildCandidateKeys.add(entry.key)) continue;
                  try {
                    await _audioPeerConnection!.addCandidate(
                      RTCIceCandidate(candidate, mid, index),
                    );
                  } catch (_) {
                    _audioChildCandidateKeys.remove(entry.key);
                    rethrow;
                  }
                }
              }
            }
          }
        }
      } catch (_) {}
    });
  }

  Future<void> stopAudioStream(String deviceId) async {
    _audioSignalingTimer?.cancel();
    _audioSignalingTimer = null;
    _isAudioConnecting = false;
    _isAudioConnected = false;

    try {
      if (_audioPeerConnection != null) {
        await _audioPeerConnection!.close();
        await _audioPeerConnection!.dispose();
        _audioPeerConnection = null;
      }

      if (deviceId.isNotEmpty) {
        final now = DateTime.now().millisecondsSinceEpoch;
        final commandSent = await _rtdbClient.sendControlCommand(
          deviceId,
          {
            'command': 'stopAudio',
            'commandId': 'cmd_${now}_stopAudio',
            'parentUid': parentUid,
            'deviceId': deviceId,
            'requestedAt': now,
            'ack': false,
            'acknowledged': false,
          },
        );
        if (!commandSent) {
          throw StateError('The microphone stop command was written, but the child wake request failed.');
        }
        await _rtdbClient.updatePath(
          'devices/$deviceId/audio',
          {
            'status': 'standby',
            'isTransmitting': false,
            'stoppedAt': now,
            'parentUid': parentUid,
            'deviceId': deviceId,
          },
        );
      }
    } catch (error) {
      _lastError = 'Unable to stop audio stream: $error';
      onError?.call(_lastError!);
    }

    onStreamStateChanged?.call();
  }

  void dispose() {
    _cameraStreamTimeout?.cancel();
    _screenStreamTimeout?.cancel();
    _cameraSignalingTimer?.cancel();
    _screenSignalingTimer?.cancel();
    _audioSignalingTimer?.cancel();
    _cameraPeerConnection?.dispose();
    _screenPeerConnection?.dispose();
    _audioPeerConnection?.dispose();
    cameraRenderer.dispose();
    screenRenderer.dispose();
  }

  void _expireCameraStream() {
    _cameraStreamTimeout = null;
    if (cameraRenderer.srcObject != null) return;
    _cameraSignalingTimer?.cancel();
    _cameraSignalingTimer = null;
    final peer = _cameraPeerConnection;
    _cameraPeerConnection = null;
    if (peer != null) {
      unawaited(peer.close().then((_) => peer.dispose()));
    }
    _isCameraConnecting = false;
    _isCameraConnected = false;
    cameraRenderer.srcObject = null;
    onStatusUpdate?.call('Child camera offline or no fresh stream. Retry or close.');
    onStreamStateChanged?.call();
  }

  void _expireScreenStream() {
    _screenStreamTimeout = null;
    if (screenRenderer.srcObject != null) return;
    _screenSignalingTimer?.cancel();
    _screenSignalingTimer = null;
    final peer = _screenPeerConnection;
    _screenPeerConnection = null;
    if (peer != null) {
      unawaited(peer.close().then((_) => peer.dispose()));
    }
    _isScreenConnecting = false;
    _isScreenConnected = false;
    screenRenderer.srcObject = null;
    onStatusUpdate?.call('Child screen offline or no fresh stream. Retry or close.');
    onStreamStateChanged?.call();
  }
}
