import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Video, Mic, Volume2, VolumeX, RefreshCw, Sun } from 'lucide-react';
import { startParentWebRTCSession, WebRTCSignalingSession } from '../services/webrtc';
import { database, registerChildSessionCleanup, sendCmd, stopStreamNode } from '../services/firebase';
import { ref, onValue } from 'firebase/database';

const INITIAL_STREAM_TIMEOUT_MS = 5 * 60 * 1000;

interface Props {
  device: any;
  parentUid: string;
  onClose: () => void;
}

export const LiveCameraModal: React.FC<Props> = ({ device, parentUid, onClose }) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [mode, setMode] = useState<'camera' | 'audio'>('camera');
  const [facing, setFacing] = useState<'front' | 'back'>('back');
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [lowLightBoost, setLowLightBoost] = useState<boolean>(false);
  const [isSwitchingLens, setIsSwitchingLens] = useState<boolean>(false);
  const [status, setStatus] = useState('Connecting to child stream...');
  const [retryTick, setRetryTick] = useState<number>(0);

  const peerSessionRef = useRef<WebRTCSignalingSession | null>(null);
  const sessionSeqRef = useRef<number>(0);
  const facingRef = useRef<'front' | 'back'>('back');
  const isSwitchingLensRef = useRef<boolean>(false);
  const isStoppedByParentRef = useRef<boolean>(false);
  const streamStartedRef = useRef<boolean>(false);
  const reconnectAttemptsRef = useRef<number>(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const disconnectTimerRef = useRef<number | null>(null);
  const stallTimerRef = useRef<number | null>(null);
  const lensGuardTimerRef = useRef<number | null>(null);

  useEffect(() => {
    facingRef.current = facing;
  }, [facing]);

  useEffect(() => {
    if (mode !== 'camera') {
      setLowLightBoost(false);
    }
  }, [mode]);

  const targetCode = String(device.deviceId || device.pairingCode || '')
    .trim()
    .toUpperCase();

  const clearStallTimer = useCallback(() => {
    if (stallTimerRef.current !== null) {
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
  }, []);

  const clearLensGuardTimer = useCallback(() => {
    if (lensGuardTimerRef.current !== null) {
      window.clearTimeout(lensGuardTimerRef.current);
      lensGuardTimerRef.current = null;
    }
  }, []);

  const syncMediaPlayback = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    const stream = el.srcObject as MediaStream | null;
    const hasLiveTrack = stream?.getTracks?.().some((track) => track.readyState === 'live') ?? false;

    if (
      hasLiveTrack &&
      !el.paused &&
      el.readyState >= 2 &&
      !isSwitchingLensRef.current &&
      !isStoppedByParentRef.current
    ) {
      clearStallTimer();
      clearLensGuardTimer();
      reconnectAttemptsRef.current = 0;
      isSwitchingLensRef.current = false;
      setIsSwitchingLens(false);
      setStatus(mode === 'audio' ? 'Live Audio Active' : 'Live Camera Active');
      return;
    }

    try {
      if (stream && el.paused) {
        el.play().catch(() => {
          if (!el.muted) {
            el.muted = true;
            setIsMuted(true);
            el.play().catch(() => {});
          }
        });
      }
    } catch {
      // ignore playback sync errors on live streams
    }
  }, [clearStallTimer, clearLensGuardTimer, mode]);

  const teardownSession = useCallback(() => {
    clearStallTimer();
    clearLensGuardTimer();
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (disconnectTimerRef.current !== null) {
      window.clearTimeout(disconnectTimerRef.current);
      disconnectTimerRef.current = null;
    }
    if (peerSessionRef.current) {
      try {
        peerSessionRef.current.cleanup();
      } catch {
        // ignore
      }
      peerSessionRef.current = null;
    }
    if (videoRef.current) {
      const el = videoRef.current;
      el.onloadedmetadata = null;
      el.oncanplay = null;
      el.onplaying = null;
      el.onstalled = null;
      el.onwaiting = null;
      const src = el.srcObject as MediaStream | null;
      if (src && typeof src.getTracks === 'function') {
        src.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
            // ignore
          }
        });
      }
      el.srcObject = null;
    }
  }, [clearStallTimer, clearLensGuardTimer]);

  useEffect(() => {
    const seq = ++sessionSeqRef.current;
    let isMounted = true;
    let streamUnsub: (() => void) | null = null;
    let controlUnsub: (() => void) | null = null;
    let initialStreamTimer: number | null = null;
    let unregisterCleanup = () => {};
    const cleanupEffect = () => {
      if (!isMounted) return;
      isMounted = false;
      if (sessionSeqRef.current === seq) {
        sessionSeqRef.current += 1;
      }
      unregisterCleanup();
      clearStallTimer();
      clearLensGuardTimer();
      if (disconnectTimerRef.current !== null) {
        window.clearTimeout(disconnectTimerRef.current);
        disconnectTimerRef.current = null;
      }
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      streamUnsub?.();
      streamUnsub = null;
      controlUnsub?.();
      controlUnsub = null;
      if (initialStreamTimer !== null) {
        window.clearTimeout(initialStreamTimer);
        initialStreamTimer = null;
      }
      teardownSession();
    };
    unregisterCleanup = registerChildSessionCleanup(cleanupEffect);
    const sessionStartedAt = Date.now();
    isStoppedByParentRef.current = false;
    streamStartedRef.current = false;
    let mediaReceived = false;
    let commandRequestId: string | null = null;
    let foregroundRequired = false;
    setStatus(mode === 'audio' ? 'Connecting live audio...' : 'Connecting live camera...');

    const scheduleReconnect = (reason: string) => {
      if (!isMounted || isStoppedByParentRef.current || foregroundRequired) return;
      if (reconnectTimerRef.current !== null) return;
      if (reconnectAttemptsRef.current >= 4) {
        setStatus(`Low signal / disconnected (${reason}). Tap Switch Lens or Live Camera to retry.`);
        return;
      }
      reconnectAttemptsRef.current += 1;
      const delay =
        reconnectAttemptsRef.current === 1
          ? 1000
          : Math.min(3000 * (reconnectAttemptsRef.current - 1), 10000);
      setStatus(`Reconnecting (${reconnectAttemptsRef.current}/4)...`);
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (isMounted && !isStoppedByParentRef.current) {
          teardownSession();
          setRetryTick((t) => t + 1);
        }
      }, delay);
    };
    const isWaitingForInitialStream = () =>
      Date.now() - sessionStartedAt < INITIAL_STREAM_TIMEOUT_MS && !mediaReceived;
    let latestConnectionState: RTCPeerConnectionState = 'new';
    const deferDisconnect = (reason: string) => {
      if (disconnectTimerRef.current !== null) {
        window.clearTimeout(disconnectTimerRef.current);
      }
      disconnectTimerRef.current = window.setTimeout(() => {
        disconnectTimerRef.current = null;
        if (!isMounted || isStoppedByParentRef.current ||
            foregroundRequired || latestConnectionState === 'connected') return;
        if (isWaitingForInitialStream()) return;
        setStatus(reason);
        scheduleReconnect(reason);
      }, 3000);
    };

    initialStreamTimer = window.setTimeout(() => {
      if (isMounted && !isStoppedByParentRef.current && !mediaReceived) {
        initialStreamTimer = null;
        isStoppedByParentRef.current = true;
        teardownSession();
        setStatus(
          'Stream timed out. Ask the child to open KidGuard and approve the request, then retry.'
        );
      }
    }, INITIAL_STREAM_TIMEOUT_MS);

    if (database && targetCode) {
      const channel = mode === 'audio' ? 'audio' : 'stream';
      const streamRef = ref(database, `devices/${targetCode}/${channel}`);
      streamUnsub = onValue(streamRef, (snap) => {
        if (!isMounted || isStoppedByParentRef.current) return;
        if (!snap.exists()) {
          if (streamStartedRef.current) {
            setStatus('Stream stopped by child device');
          }
          return;
        }
        const data = snap.val();
        if (data?.status === 'stopped') {
          if (streamStartedRef.current) {
            setStatus('Stream stopped by child device');
          }
        } else if (data?.status === 'needs_foreground') {
          isStoppedByParentRef.current = true;
          foregroundRequired = true;
          clearStallTimer();
          clearLensGuardTimer();
          if (disconnectTimerRef.current !== null) {
            window.clearTimeout(disconnectTimerRef.current);
            disconnectTimerRef.current = null;
          }
          if (initialStreamTimer !== null) {
            window.clearTimeout(initialStreamTimer);
            initialStreamTimer = null;
          }
          teardownSession();
          setStatus(
            typeof data.message === 'string' && data.message.trim()
              ? data.message
              : 'Open KidGuard on the child device to allow camera or microphone access, then retry.'
          );
        } else if (data?.status === 'active' || data?.status === 'streaming') {
          const rawStreamTime = data.updatedAt ?? data.startedAt ?? data.timestamp;
          const streamTime = typeof rawStreamTime === 'number'
            ? rawStreamTime
            : typeof rawStreamTime === 'string'
            ? Number.isFinite(Number(rawStreamTime))
              ? Number(rawStreamTime)
              : Date.parse(rawStreamTime)
            : 0;
          const streamTimeMs = streamTime < 1_000_000_000_000 ? streamTime * 1000 : streamTime;
          if (
            !Number.isFinite(streamTimeMs) ||
            streamTimeMs <= 0 ||
            Date.now() - streamTimeMs > 45000 ||
            streamTimeMs - Date.now() > 5000
          ) {
            setStatus('Child stream heartbeat is stale or disconnected.');
            return;
          }
          foregroundRequired = false;
          streamStartedRef.current = true;
          syncMediaPlayback();
          const switchingLens = isSwitchingLensRef.current;
          setStatus((prev) =>
            switchingLens ||
            isSwitchingLensRef.current ||
            /live (camera|audio) active/i.test(prev)
              ? prev
              : 'Child stream ready • Connecting media...'
          );
        }
      });
      const controlRef = ref(database, `devices/${targetCode}/control`);
      controlUnsub = onValue(controlRef, (snap) => {
        const command = snap.val();
        if (
          !isMounted ||
          isStoppedByParentRef.current ||
          !commandRequestId ||
          command?.commandId !== commandRequestId ||
          command?.ack !== true ||
          command?.acknowledged !== true
        ) {
          return;
        }
        if (command.status === 'queued_foreground') {
          isStoppedByParentRef.current = true;
          foregroundRequired = true;
          clearStallTimer();
          clearLensGuardTimer();
          if (initialStreamTimer !== null) {
            window.clearTimeout(initialStreamTimer);
            initialStreamTimer = null;
          }
          if (disconnectTimerRef.current !== null) {
            window.clearTimeout(disconnectTimerRef.current);
            disconnectTimerRef.current = null;
          }
          teardownSession();
          setStatus(
            typeof command.error === 'string' && command.error.trim()
              ? command.error
              : 'Start request is queued until KidGuard is opened on the child device.'
          );
          return;
        }
        if (command.status !== 'failed') return;

        isStoppedByParentRef.current = true;
        clearStallTimer();
        clearLensGuardTimer();
        if (initialStreamTimer !== null) {
          window.clearTimeout(initialStreamTimer);
          initialStreamTimer = null;
        }
        teardownSession();
        setStatus(
          typeof command.error === 'string' && command.error.trim()
            ? command.error
            : 'The child declined the media request.'
        );
      });
    }

    startParentWebRTCSession(device.deviceId || device.pairingCode || '', parentUid, device.childId, {
      pairingCode: device.pairingCode,
      mode,
      cameraFacing: facingRef.current,
      isCancelled: () =>
        !isMounted || isStoppedByParentRef.current || seq !== sessionSeqRef.current,
      onCommandId: (commandId) => {
        commandRequestId = commandId;
      },
      onStream: (stream) => {
        if (!isMounted || isStoppedByParentRef.current) {
          stream.getTracks?.().forEach((t) => {
            try {
              t.stop();
            } catch {
              // ignore
            }
          });
          return;
        }
        mediaReceived = true;
        foregroundRequired = false;
        if (initialStreamTimer !== null) {
          window.clearTimeout(initialStreamTimer);
          initialStreamTimer = null;
        }
        if (reconnectTimerRef.current !== null) {
          window.clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = null;
        }
        if (disconnectTimerRef.current !== null) {
          window.clearTimeout(disconnectTimerRef.current);
          disconnectTimerRef.current = null;
        }
        streamStartedRef.current = true;

        const el = videoRef.current;
        if (el) {
          const prev = el.srcObject as MediaStream | null;
          if (prev && prev !== stream && typeof prev.getTracks === 'function') {
            prev.getTracks().forEach((t) => {
              try {
                t.stop();
              } catch {
                // ignore
              }
            });
          }

          el.srcObject = stream;
          el.onloadedmetadata = syncMediaPlayback;
          el.oncanplay = syncMediaPlayback;
          el.onplaying = syncMediaPlayback;
          el.onstalled = () => {
            clearStallTimer();
            stallTimerRef.current = window.setTimeout(() => {
              if (isMounted && !isStoppedByParentRef.current && videoRef.current) {
                if (!isSwitchingLensRef.current && (videoRef.current.paused || videoRef.current.readyState < 2)) {
                  scheduleReconnect('low signal / stalled');
                }
              }
            }, 5000);
          };
          el.onwaiting = () => {
            if (isMounted && !isStoppedByParentRef.current) {
              setStatus('Buffering stream...');
            }
            syncMediaPlayback();
          };
          syncMediaPlayback();
        }
      },
      onStatusChange: (msg) => {
        if (!isMounted || isStoppedByParentRef.current || foregroundRequired) return;
        if (/disconnect|failed|closed|lost|ice failed/i.test(msg)) {
          deferDisconnect(msg);
          return;
        }
        if (/connected/i.test(msg) && disconnectTimerRef.current !== null) {
          window.clearTimeout(disconnectTimerRef.current);
          disconnectTimerRef.current = null;
        }
        setStatus(msg);
      },
      onConnectionStateChange: (state) => {
        latestConnectionState = state;
        if (state === 'connected') {
          if (disconnectTimerRef.current !== null) {
            window.clearTimeout(disconnectTimerRef.current);
            disconnectTimerRef.current = null;
          }
        } else if (state === 'disconnected' || state === 'failed') {
          deferDisconnect(`WebRTC ${state}`);
        }
      },
      onError: (err) => {
        if (!isMounted || isStoppedByParentRef.current || foregroundRequired) return;
        if (isWaitingForInitialStream()) {
          console.warn('Live stream startup error during connection grace period:', err);
          setStatus('Connecting to child stream...');
          return;
        }
        setStatus(`Stream Error: ${err.message}`);
        scheduleReconnect(err.message || 'stream error');
      },
    })
      .then((session) => {
        if (
          !isMounted ||
          isStoppedByParentRef.current ||
          seq !== sessionSeqRef.current
        ) {
          session.cleanup();
          return;
        }
        peerSessionRef.current = session;
      })
      .catch((err) => {
        if (
          !isMounted ||
          isStoppedByParentRef.current ||
          foregroundRequired ||
          seq !== sessionSeqRef.current
        ) {
          return;
        }
        const msg = err instanceof Error ? err.message : 'failed to start session';
        if (isWaitingForInitialStream()) {
          console.warn('Live stream startup error during connection grace period:', err);
          setStatus('Connecting to child stream...');
          return;
        }
        setStatus(`Stream Error: ${msg}`);
        scheduleReconnect(msg);
      });

    return cleanupEffect;
  }, [
    device.deviceId,
    device.pairingCode,
    parentUid,
    device.childId,
    mode,
    targetCode,
    retryTick,
    syncMediaPlayback,
    clearStallTimer,
    clearLensGuardTimer,
    teardownSession,
  ]);

  const handleSwitchLens = async () => {
    if (isSwitchingLens) return;
    setIsSwitchingLens(true);
    isSwitchingLensRef.current = true;
    clearLensGuardTimer();
    clearStallTimer();

    const previousFacing = facingRef.current;
    const nextFacing: 'front' | 'back' = previousFacing === 'front' ? 'back' : 'front';
    setFacing(nextFacing);
    facingRef.current = nextFacing;
    setStatus('Switching camera...');

    const recoverFromStalledSwitch = () => {
      clearLensGuardTimer();
      reconnectAttemptsRef.current = 0;
      isSwitchingLensRef.current = false;
      setIsSwitchingLens(false);
      setStatus('Camera switch stalled • Reconnecting...');
      teardownSession();
      setRetryTick((t) => t + 1);
    };
    const checkLensPlayback = (allowMoreTime: boolean) => {
      if (isStoppedByParentRef.current) return;
      const el = videoRef.current;
      const stream = el?.srcObject as MediaStream | null;
      const activeVideoTrack = stream?.getVideoTracks?.()[0];
      if (!el || !activeVideoTrack || activeVideoTrack.readyState !== 'live') {
        recoverFromStalledSwitch();
        return;
      }
      if (!el.paused && el.readyState >= 2) {
        clearLensGuardTimer();
        isSwitchingLensRef.current = false;
        setIsSwitchingLens(false);
        setStatus('Live Camera Active');
        return;
      }
      if (allowMoreTime) {
        setStatus('Camera switch is taking longer • Waiting for video...');
        lensGuardTimerRef.current = window.setTimeout(() => checkLensPlayback(false), 10000);
        return;
      }
      recoverFromStalledSwitch();
    };
    lensGuardTimerRef.current = window.setTimeout(() => checkLensPlayback(true), 5000);

    try {
      if (peerSessionRef.current) {
        await peerSessionRef.current.switchCamera(nextFacing);
      } else if (targetCode) {
        await sendCmd(targetCode, 'switchCamera', {
          cameraFacing: nextFacing,
          mode,
          parentUid,
          childId: device.childId,
        });
      } else {
        throw new Error('No device pairing code available');
      }
      syncMediaPlayback();
    } catch (error) {
      clearLensGuardTimer();
      isSwitchingLensRef.current = false;
      setIsSwitchingLens(false);
      setFacing(previousFacing);
      facingRef.current = previousFacing;
      setStatus(`Unable to switch camera: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  };

  const handleToggleMute = () => {
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    if (videoRef.current) {
      videoRef.current.muted = nextMuted;
    }
    syncMediaPlayback();
  };

  const handleClose = () => {
    isStoppedByParentRef.current = true;
    const session = peerSessionRef.current;
    teardownSession();
    if (session?.stop) {
      void session.stop().catch((error: unknown) => {
        console.error('[KidGuard] Failed to stop the child stream after closing the live view:', error);
      });
    } else if (targetCode) {
      void Promise.all([
        stopStreamNode(targetCode, mode === 'audio' ? 'audio' : 'camera', () => false, {
          parentUid,
          deviceId: targetCode,
        }),
        sendCmd(targetCode, mode === 'audio' ? 'stopAudio' : 'stopStream', {
          parentUid,
          childId: device.childId,
        }),
      ]).catch((error: unknown) => {
        console.error('[KidGuard] Failed to stop the child stream after closing the live view:', error);
      });
    }
    onClose();
  };

  const isTransientRecovery = /reconnecting|buffering|switching/i.test(status);
  const isErrorOrStopped =
    !isTransientRecovery &&
    /error|disconnect|stopped|low signal|offline|stale|timed out|needs foreground|open kidguard/i.test(status);
  const isLiveActive = !isTransientRecovery && !isErrorOrStopped && /active/i.test(status);

  return (
    <div
      onClick={syncMediaPlayback}
      className="fixed top-4 left-1/2 -translate-x-1/2 z-50 w-[94%] max-w-2xl pointer-events-auto flex flex-col items-center gap-2.5"
    >
      {/* Top White Status Banner + Green Line Indicator */}
      <div className="w-full bg-white text-neutral-900 rounded-2xl shadow-xl overflow-hidden border border-neutral-200">
        <div
          className={`h-1.5 w-full transition-colors duration-200 ${
            isErrorOrStopped ? 'bg-rose-500' : isLiveActive ? 'bg-emerald-500' : 'bg-emerald-400'
          }`}
        />
        <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="text-left">
            <p className="text-[10px] font-bold tracking-wider uppercase text-neutral-500">
              KIDGUARD LIVE STREAM
            </p>
            <p className="text-neutral-900 font-bold text-sm leading-tight">
              {mode === 'audio' ? 'Live Audio Monitoring' : 'Live Camera Monitoring'}
            </p>
            <p className="text-neutral-600 text-xs">
              {device.deviceModelName || targetCode} • {status}
            </p>
          </div>

          <div
            className={`px-3 py-1 rounded-full text-[11px] font-bold flex items-center gap-1.5 border ${
              isErrorOrStopped
                ? 'bg-rose-50 border-rose-300 text-rose-700'
                : 'bg-emerald-50 border-emerald-400 text-emerald-800'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                isErrorOrStopped ? 'bg-rose-500' : 'bg-emerald-500 animate-pulse'
              }`}
            />
            <span>{isErrorOrStopped ? 'ERROR' : isLiveActive ? 'LIVE' : 'CONNECTING'}</span>
          </div>
        </div>
      </div>

      <div className="relative w-full aspect-video bg-neutral-900 rounded-2xl overflow-hidden shadow-2xl border border-white/10 flex items-center justify-center">
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={isMuted}
          className={`w-full h-full object-contain transition-all duration-200 ${
            mode === 'audio' ? 'opacity-0 absolute inset-0 pointer-events-none' : ''
          } ${mode === 'camera' && lowLightBoost ? 'brightness-105 contrast-125 saturate-110' : ''}`}
        />
        {mode === 'audio' && (
          <div className="flex flex-col items-center gap-3 text-center px-6">
            <div className="w-20 h-20 rounded-full bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center text-emerald-400 animate-pulse">
              <Mic className="w-9 h-9" />
            </div>
            <p className="text-white font-bold text-sm">Live Audio Monitoring</p>
            <p className="text-neutral-400 text-xs">{device.deviceModelName || targetCode}</p>
          </div>
        )}
      </div>

      <div className="w-full bg-neutral-900/95 backdrop-blur-sm rounded-xl p-2 flex flex-wrap items-center justify-center gap-2 shadow-lg border border-white/10">
        {isErrorOrStopped && (
          <button
            type="button"
            onClick={() => {
              reconnectAttemptsRef.current = 0;
              setRetryTick((tick) => tick + 1);
            }}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-500/20 hover:bg-amber-500/30 text-amber-100 rounded-lg text-xs font-bold border border-amber-400/40"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Retry
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            reconnectAttemptsRef.current = 0;
            setMode('camera');
            setRetryTick((t) => t + 1);
          }}
          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-all ${
            mode === 'camera'
              ? 'bg-emerald-600 border-emerald-500 text-white'
              : 'bg-white/10 hover:bg-white/20 text-white border-white/10'
          }`}
        >
          <Video className="w-3.5 h-3.5" />
          <span>Live Camera</span>
        </button>

        <button
          type="button"
          onClick={() => {
            reconnectAttemptsRef.current = 0;
            setMode('audio');
            setRetryTick((t) => t + 1);
          }}
          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-all ${
            mode === 'audio'
              ? 'bg-emerald-600 border-emerald-500 text-white'
              : 'bg-white/10 hover:bg-white/20 text-white border-white/10'
          }`}
        >
          <Mic className="w-3.5 h-3.5" />
          <span>Live Mic</span>
        </button>

        {mode === 'camera' && (
          <button
            type="button"
            disabled={isSwitchingLens}
            onClick={handleSwitchLens}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-white/10 hover:bg-white/20 disabled:opacity-50 text-white rounded-lg transition-all text-xs font-bold border border-white/10"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isSwitchingLens ? 'animate-spin' : ''}`} />
            <span>Switch Lens ({facing})</span>
          </button>
        )}

        {mode === 'camera' && (
          <button
            type="button"
            onClick={() => setLowLightBoost((prev) => !prev)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-all ${
              lowLightBoost
                ? 'bg-amber-500/25 border-amber-400/60 text-amber-200'
                : 'bg-white/10 hover:bg-white/20 text-white border-white/10'
            }`}
          >
            <Sun className="w-3.5 h-3.5" />
            <span>{lowLightBoost ? 'Low-Light: ON' : 'Low-Light'}</span>
          </button>
        )}

        <button
          type="button"
          onClick={handleToggleMute}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-white/10 hover:bg-white/20 text-white rounded-lg transition-all text-xs font-bold border border-white/10"
        >
          {isMuted ? (
            <VolumeX className="w-3.5 h-3.5 text-rose-400" />
          ) : (
            <Volume2 className="w-3.5 h-3.5 text-emerald-400" />
          )}
          <span>{isMuted ? 'Unmute' : 'Mute'}</span>
        </button>

        <button
          type="button"
          onClick={handleClose}
          className="px-4 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg transition-all text-xs font-bold"
        >
          Stop Stream
        </button>
      </div>
    </div>
  );
};