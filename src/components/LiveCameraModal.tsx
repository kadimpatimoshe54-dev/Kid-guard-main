import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Video, Mic, Volume2, VolumeX, RefreshCw, Sun } from 'lucide-react';
import { startParentWebRTCSession, WebRTCSignalingSession } from '../services/webrtc';
import { database, registerChildSessionCleanup, sendCmd } from '../services/firebase';
import { ref, onValue } from 'firebase/database';

const INITIAL_STREAM_TIMEOUT_MS = 5 * 60 * 1000;

interface Props {
  device: any;
  parentUid: string;
  onClose: () => void;
}

export const LiveCameraModal: React.FC<Props> = ({ device, parentUid, onClose }) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const mediaElRef = useRef<HTMLAudioElement | null>(null);
  const [mode, setMode] = useState<'camera' | 'audio'>('camera');
  const [facing, setFacing] = useState<'front' | 'back'>('back');
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [lowLightBoost, setLowLightBoost] = useState<boolean>(false);
  const [isSwitchingLens, setIsSwitchingLens] = useState<boolean>(false);
  const [status, setStatus] = useState('Connecting to child stream...');
  const [retryTick, setRetryTick] = useState<number>(0);

  const peerSessionRef = useRef<WebRTCSignalingSession | null>(null);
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

  const targetCode = String(device.deviceId || device.pairingCode || device.childId || '')
    .trim()
    .toUpperCase();

  const syncVideoToLiveEdge = useCallback(() => {
    const el = videoRef.current;
    if (el?.srcObject && el.paused) {
      el.play().catch(() => {});
    }

    const audio = mediaElRef.current;
    if (!audio) return;
    try {
      if (audio.srcObject && audio.paused) {
        audio.play().catch(() => {
          if (!audio.muted) {
            audio.muted = true;
            setIsMuted(true);
            audio.play().catch(() => {});
          }
        });
      }
    } catch {
      // ignore playback sync errors on live streams
    }
  }, []);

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
    if (mediaElRef.current) {
      mediaElRef.current.srcObject = null;
    }
  }, [clearStallTimer, clearLensGuardTimer]);

  useEffect(() => {
    let isMounted = true;
    let streamUnsub: (() => void) | null = null;
    let controlUnsub: (() => void) | null = null;
    let initialStreamTimer: number | null = null;
    let unregisterCleanup = () => {};
    const cleanupEffect = () => {
      if (!isMounted) return;
      isMounted = false;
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
    setStatus(
      mode === 'audio'
        ? 'Request sent. Waiting for the child to approve microphone access...'
        : 'Request sent. Waiting for the child to approve camera access...'
    );

    const scheduleReconnect = (reason: string) => {
      if (!isMounted || isStoppedByParentRef.current) return;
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
        if (!isMounted || isStoppedByParentRef.current || latestConnectionState === 'connected') return;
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
          streamStartedRef.current = true;
          syncVideoToLiveEdge();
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
          command?.acknowledged !== true ||
          command?.status !== 'failed'
        ) {
          return;
        }
        if (
          typeof command.error === 'string' &&
          command.error.includes('Could not display the child approval prompt')
        ) {
          setStatus('Connecting to child stream...');
          return;
        }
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

    startParentWebRTCSession(targetCode, parentUid, device.childId, {
      pairingCode: device.pairingCode,
      mode,
      cameraFacing: facingRef.current,
      isCancelled: () => !isMounted || isStoppedByParentRef.current,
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
          el.muted = true;
          el.onloadedmetadata = syncVideoToLiveEdge;
          el.oncanplay = syncVideoToLiveEdge;
          el.onplaying = () => {
            clearStallTimer();
            clearLensGuardTimer();
            reconnectAttemptsRef.current = 0;
            isSwitchingLensRef.current = false;
            setIsSwitchingLens(false);
            syncVideoToLiveEdge();
            if (isMounted && !isStoppedByParentRef.current) {
              setStatus(mode === 'audio' ? 'Live Audio Active' : 'Live Camera Active');
            }
          };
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
            syncVideoToLiveEdge();
          };
          syncVideoToLiveEdge();
        }
        const audio = mediaElRef.current;
        if (audio) {
          audio.srcObject = stream;
          syncVideoToLiveEdge();
        }
      },
      onStatusChange: (msg) => {
        if (!isMounted || isStoppedByParentRef.current) return;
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
        if (!isMounted || isStoppedByParentRef.current) return;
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
        if (!isMounted || isStoppedByParentRef.current) {
          session.cleanup();
          return;
        }
        peerSessionRef.current = session;
      })
      .catch((err) => {
        if (!isMounted || isStoppedByParentRef.current) return;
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
    syncVideoToLiveEdge,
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
      syncVideoToLiveEdge();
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
    if (mediaElRef.current) {
      mediaElRef.current.muted = nextMuted;
    }
    syncVideoToLiveEdge();
  };

  const handleClose = () => {
    isStoppedByParentRef.current = true;
    teardownSession();
    onClose();
  };

  const isTransientRecovery = /reconnecting|buffering|switching/i.test(status);
  const isErrorOrStopped =
    !isTransientRecovery && /error|disconnect|stopped|low signal|offline|stale|timed out/i.test(status);
  const isLiveActive = !isTransientRecovery && !isErrorOrStopped && /active/i.test(status);

  return (
    <div
      onClick={syncVideoToLiveEdge}
      className="fixed inset-0 bg-black/90 flex flex-col items-center justify-center z-50 p-4"
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className="hidden"
      />
      <audio ref={mediaElRef} autoPlay playsInline muted={isMuted} className="hidden" />

      <div className="w-full max-w-3xl rounded-2xl bg-white p-8 shadow-2xl sm:p-10">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-[0.2em] text-neutral-500">
              KidGuard Live Stream
            </p>
            <h2 className="mt-2 text-2xl font-bold text-neutral-900">
              {mode === 'audio' ? 'Live Audio Monitoring' : 'Live Camera Monitoring'}
            </h2>
            <p className="mt-1 text-sm text-neutral-500">
              {device.deviceModelName || targetCode}
            </p>
          </div>
          <div
            className={`inline-flex shrink-0 items-center gap-2 rounded-full px-3 py-1.5 text-xs font-bold ${
              isErrorOrStopped
                ? 'bg-rose-50 text-rose-700'
                : isLiveActive
                ? 'bg-emerald-50 text-emerald-700'
                : 'bg-amber-50 text-amber-700'
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                isErrorOrStopped
                  ? 'bg-rose-500'
                  : isLiveActive
                  ? 'bg-emerald-500 animate-pulse'
                  : 'bg-amber-500 animate-pulse'
              }`}
            />
            {isErrorOrStopped ? 'ATTENTION' : isLiveActive ? 'LIVE' : 'CONNECTING'}
          </div>
        </div>
        <div className="mt-8 h-1.5 w-full overflow-hidden rounded-full bg-emerald-100">
          <div
            className={`h-full rounded-full bg-emerald-500 transition-all ${
              isLiveActive ? 'w-full' : 'w-1/3 animate-pulse'
            }`}
          />
        </div>
        <p className="mt-4 text-sm font-medium text-neutral-600">{status}</p>
      </div>

      {/* Control Bar */}
      <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
        {isErrorOrStopped && (
          <button
            type="button"
            onClick={() => {
              reconnectAttemptsRef.current = 0;
              setRetryTick((tick) => tick + 1);
            }}
            className="flex items-center gap-2 px-4 py-2.5 bg-amber-500/20 hover:bg-amber-500/30 text-amber-100 rounded-xl text-xs font-bold border border-amber-400/40"
          >
            <RefreshCw className="w-4 h-4" />
            Retry Connection
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            reconnectAttemptsRef.current = 0;
            setMode('camera');
            setRetryTick((t) => t + 1);
          }}
          className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold border transition-all ${
            mode === 'camera'
              ? 'bg-emerald-600 border-emerald-500 text-white'
              : 'bg-white/10 hover:bg-white/20 text-white border-white/10'
          }`}
        >
          <Video className="w-4 h-4" />
          <span>Live Camera</span>
        </button>

        <button
          type="button"
          onClick={() => {
            reconnectAttemptsRef.current = 0;
            setMode('audio');
            setRetryTick((t) => t + 1);
          }}
          className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold border transition-all ${
            mode === 'audio'
              ? 'bg-emerald-600 border-emerald-500 text-white'
              : 'bg-white/10 hover:bg-white/20 text-white border-white/10'
          }`}
        >
          <Mic className="w-4 h-4" />
          <span>Live Mic</span>
        </button>

        {mode === 'camera' && (
          <button
            type="button"
            disabled={isSwitchingLens}
            onClick={handleSwitchLens}
            className="flex items-center gap-2 px-4 py-2.5 bg-white/10 hover:bg-white/20 disabled:opacity-50 text-white rounded-xl transition-all text-xs font-bold border border-white/10"
          >
            <RefreshCw className={`w-4 h-4 ${isSwitchingLens ? 'animate-spin' : ''}`} />
            <span>Switch Lens ({facing})</span>
          </button>
        )}

        {mode === 'camera' && (
          <button
            type="button"
            onClick={() => setLowLightBoost((prev) => !prev)}
            className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold border transition-all ${
              lowLightBoost
                ? 'bg-amber-500/25 border-amber-400/60 text-amber-200'
                : 'bg-white/10 hover:bg-white/20 text-white border-white/10'
            }`}
          >
            <Sun className="w-4 h-4" />
            <span>{lowLightBoost ? 'Low-Light: ON' : 'Low-Light'}</span>
          </button>
        )}

        <button
          type="button"
          onClick={handleToggleMute}
          className="flex items-center gap-2 px-4 py-2.5 bg-white/10 hover:bg-white/20 text-white rounded-xl transition-all text-xs font-bold border border-white/10"
        >
          {isMuted ? (
            <VolumeX className="w-4 h-4 text-rose-400" />
          ) : (
            <Volume2 className="w-4 h-4 text-emerald-400" />
          )}
          <span>{isMuted ? 'Unmute' : 'Mute'}</span>
        </button>

        <button
          type="button"
          onClick={handleClose}
          className="px-6 py-2.5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl transition-all text-xs font-bold shadow-lg shadow-rose-900/20"
        >
          Stop Stream
        </button>
      </div>
    </div>
  );
};