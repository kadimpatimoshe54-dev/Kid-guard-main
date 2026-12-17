import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:firebase_database/firebase_database.dart';
import 'rtdb_client_service.dart';
import 'foreground_task_service.dart';
import '../../../shared/ice_server_config.dart';

/// Real Hardware Microphone Audio Streaming Service for Child Device
/// Captures physical microphone input using `flutter_webrtc` and streams over peer connection.
class AudioStreamService {
  final RtdbClientService _rtdbClient;
  final ForegroundTaskService _foregroundService;

  MediaStream? _audioStream;
  RTCPeerConnection? _peerConnection;
  StreamSubscription<DatabaseEvent>? _signalingSubscription;
  StreamSubscription<DatabaseEvent>? _iceSubscription;
  final Map<String, String> _receivedParentCandidates = {};

  bool _isTransmitting = false;
  bool _isMuted = false;
  bool _remoteDescriptionSet = false;
  int _sampleRate = 44100;
  int _candidateSequence = 0;
  static const int _candidateSlotCount = 32;
  final Map<String, Map<String, dynamic>> _parentCandidateSlots = {};
  String _currentDeviceId = '';
  String _parentUid = '';
  String? _lastError;

  void Function(bool isTransmitting)? onStateChanged;
  void Function(String error)? onError;

  AudioStreamService({
    RtdbClientService? rtdbClient,
    ForegroundTaskService? foregroundService,
  })  : _rtdbClient = rtdbClient ?? RtdbClientService(),
        _foregroundService = foregroundService ?? ForegroundTaskService();

  bool get isTransmitting => _isTransmitting;
  bool get isMuted => _isMuted;
  int get sampleRate => _sampleRate;
  String? get lastError => _lastError;

  /// Starts real hardware microphone audio transmission
  Future<bool> startAudioStream({
    required String deviceId,
    required String parentUid,
  }) async {
    _currentDeviceId = deviceId.trim();
    _parentUid = parentUid;

    try {
      await stopAudioStream(_currentDeviceId);

      // 1. Capture real physical microphone stream
      final mediaConstraints = <String, dynamic>{
        'audio': {
          'sampleRate': _sampleRate,
          'echoCancellation': true,
          'noiseSuppression': true,
          'autoGainControl': true,
        },
        'video': false,
      };

      _audioStream = await navigator.mediaDevices.getUserMedia(mediaConstraints);

      // 2. Initialize real WebRTC PeerConnection for Audio Relay
      final rtcConfig = <String, dynamic>{
        'iceServers': IceServerConfig.iceServers,
        'sdpSemantics': 'unified-plan',
      };

      _peerConnection = await createPeerConnection(rtcConfig);

      for (final track in _audioStream!.getAudioTracks()) {
        await _peerConnection!.addTrack(track, _audioStream!);
      }

      _isTransmitting = true;
      _isMuted = false;
      _candidateSequence = 0;
      _receivedParentCandidates.clear();
      _parentCandidateSlots.clear();
      _remoteDescriptionSet = false;

      // 3. Update RTDB status
      await _rtdbClient.updatePath(
        'devices/$_currentDeviceId/audio',
        {
          'status': 'transmitting',
          'isTransmitting': true,
          'sampleRate': _sampleRate,
          'codec': 'opus',
          'source': 'hardware_mic',
          'startedAt': DateTime.now().millisecondsSinceEpoch,
          'parentUid': _parentUid,
          'deviceId': _currentDeviceId,
        },
      );

      // 4. Update Android 14 Foreground Service Notification
      await _foregroundService.updateNotification(
        title: 'KidGuard Audio Active',
        text: 'One-way background microphone relay active',
      );

      _startAudioSignaling(_currentDeviceId);
      onStateChanged?.call(true);
      return true;
    } catch (e) {
      _isTransmitting = false;
      _lastError = 'Audio streaming failed: $e';
      onError?.call(_lastError!);
      return false;
    }
  }

  void _startAudioSignaling(String deviceId) {
    _signalingSubscription?.cancel();
    _iceSubscription?.cancel();

    final db = FirebaseDatabase.instance;
    final audioRef = db.ref('devices/$deviceId/audio');

    // 1. Listen for SDP Offers/Answers
    _signalingSubscription = audioRef.onValue.listen((event) async {
      if (!_isTransmitting || _peerConnection == null) return;

      final data = event.snapshot.value;
      if (data is Map) {
        final offer = data['offer'];
        final answer = data['answer'];

        // Child side: If there is an offer from parent and we haven't answered yet
        if (offer != null && answer == null) {
          final sdp = offer['sdp'] as String?;
          final type = offer['type'] as String? ?? 'offer';

          if (sdp != null && _peerConnection?.signalingState == RTCSignalingState.RTCSignalingStateStable) {
            try {
              _remoteDescriptionSet = false;
              _receivedParentCandidates.clear();
              await _peerConnection!.setRemoteDescription(RTCSessionDescription(sdp, type));
              _remoteDescriptionSet = true;
              await _applyParentCandidates();
              final createdAnswer = await _peerConnection!.createAnswer();
              await _peerConnection!.setLocalDescription(createdAnswer);

              await audioRef.update({
                'answer': {
                  'type': createdAnswer.type,
                  'sdp': createdAnswer.sdp,
                  'stage': 1,
                  'answeredAt': ServerValue.timestamp,
                  'parentUid': _parentUid,
                  'deviceId': _currentDeviceId,
                }
              });
            } catch (e) {
              debugPrint('WebRTC Answer Error: $e');
            }
          }
        }
      }
    });

    // 2. Listen for Parent ICE Candidates
    _iceSubscription =
        db.ref('devices/$deviceId/audio/parentCandidates').onValue.listen(
      (event) async {
        final candidates = event.snapshot.value;
        if (candidates is Map) {
          _parentCandidateSlots.clear();
          for (final entry in candidates.entries) {
            final candidateData = entry.value;
            if (candidateData is Map) {
              _parentCandidateSlots[entry.key.toString()] =
                  Map<String, dynamic>.from(candidateData);
            }
          }
          await _applyParentCandidates();
        }
      },
    );

    // 3. Generate and push Child ICE Candidates
    _peerConnection!.onIceCandidate = (candidate) async {
      if (candidate.candidate != null) {
        final slot = _candidateSequence++ % _candidateSlotCount;
        await db
            .ref('devices/$deviceId/audio/childCandidates/candidate_$slot')
            .set({
          'candidate': candidate.candidate,
          'sdpMid': candidate.sdpMid,
          'sdpMLineIndex': candidate.sdpMLineIndex,
          'stage': 0,
          'timestamp': ServerValue.timestamp,
          'parentUid': _parentUid,
          'deviceId': _currentDeviceId,
        });
      }
    };
  }

  Future<void> _applyParentCandidates() async {
    final peer = _peerConnection;
    if (!_remoteDescriptionSet || peer == null) return;

    for (final entry in _parentCandidateSlots.entries) {
      final candidateValue = entry.value.toString();
      if (_receivedParentCandidates[entry.key] == candidateValue) continue;
      try {
        await peer.addCandidate(RTCIceCandidate(
          entry.value['candidate'],
          entry.value['sdpMid'],
          entry.value['sdpMLineIndex'],
        ));
        _receivedParentCandidates[entry.key] = candidateValue;
      } catch (e) {
        debugPrint('Error adding ICE candidate: $e');
      }
    }
  }

  Future<bool> toggleAudioMute() async {
    final tracks = _audioStream?.getAudioTracks() ?? [];
    if (tracks.isEmpty) {
      _lastError = 'Microphone audio is not active.';
      onError?.call(_lastError!);
      return false;
    }

    final nextMuted = !_isMuted;
    for (final track in tracks) {
      track.enabled = !nextMuted;
    }

    try {
      if (_currentDeviceId.isNotEmpty) {
        await _rtdbClient.updatePath(
          'devices/$_currentDeviceId/audio',
          {
            'muted': nextMuted,
            'parentUid': _parentUid,
            'deviceId': _currentDeviceId,
          },
        );
      }
      _isMuted = nextMuted;
      return true;
    } catch (e) {
      for (final track in tracks) {
        track.enabled = _isMuted;
      }
      _lastError = 'Audio mute update failed: $e';
      onError?.call(_lastError!);
      return false;
    }
  }

  /// Stops physical microphone streaming
  Future<bool> stopAudioStream(String deviceId) async {
    if (deviceId.isNotEmpty) _currentDeviceId = deviceId.trim();
    _isTransmitting = false;
    _signalingSubscription?.cancel();
    _iceSubscription?.cancel();

    try {
      if (_audioStream != null) {
        for (final track in _audioStream!.getTracks()) {
          track.stop();
        }
        await _audioStream!.dispose();
        _audioStream = null;
      }

      if (_peerConnection != null) {
        await _peerConnection!.close();
        await _peerConnection!.dispose();
        _peerConnection = null;
      }

      if (_currentDeviceId.isNotEmpty) {
        await _rtdbClient.updatePath(
          'devices/$_currentDeviceId/audio',
          {
            'status': 'standby',
            'isTransmitting': false,
            'stoppedAt': DateTime.now().millisecondsSinceEpoch,
            'parentUid': _parentUid,
            'deviceId': _currentDeviceId,
          },
        );
      }

      onStateChanged?.call(false);
      return true;
    } catch (e) {
      _lastError = 'Unable to stop audio stream: $e';
      onError?.call(_lastError!);
      return false;
    }
  }

  Future<bool> toggleAudioStream(String deviceId, {required String parentUid}) async {
    if (_isTransmitting) {
      return await stopAudioStream(deviceId);
    } else {
      return await startAudioStream(deviceId: deviceId, parentUid: parentUid);
    }
  }

  void dispose() {}
}
