import {
  auth, database, norm, sendCmd, startStreamNode, sendSDP, watchSDP, addIce, watchIce, stopStreamNode, sanitizeForRTDB,
  registerChildSessionCleanup,
} from './firebase';
import { ref, get, onValue, update, DataSnapshot } from 'firebase/database';
import { acquireAndConfigureMediaStream } from './mediaStreamPipeline';

const STUN_SERVERS: RTCIceServer[] = [
  {
    urls: [
      'stun:stun.cloudflare.com:3478',
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
    ],
  },
];
const expressTurnUsername = import.meta.env.VITE_EXPRESSTURN_USERNAME as string | undefined;
const expressTurnPassword = import.meta.env.VITE_EXPRESSTURN_PASSWORD as string | undefined;
const EXPRESS_TURN_SERVER: RTCIceServer | null =
  expressTurnUsername && expressTurnPassword
    ? {
        urls: [
          'turn:free.expressturn.com:3478',
          'turn:free.expressturn.com:3478?transport=tcp',
        ],
        username: expressTurnUsername,
        credential: expressTurnPassword,
      }
    : null;
const FALLBACK_ICE_SERVERS: RTCIceServer[] = [
  ...STUN_SERVERS,
  ...(EXPRESS_TURN_SERVER ? [EXPRESS_TURN_SERVER] : []),
];
const ICE_SERVERS_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedIceServers: { expiresAt: number; servers: RTCIceServer[] } | null = null;
let iceServersRequest: Promise<RTCIceServer[]> | null = null;
const parentSessionGenerations = new Map<string, number>();
let nextParentSessionGeneration = 0;
let turnFallbackWarningLogged = false;

const warnTurnFallback = (reason: string) => {
  if (turnFallbackWarningLogged) return;
  turnFallbackWarningLogged = true;
  console.warn(`[KidGuard ICE] ${reason} Using configured fallback ICE servers; TURN relay may be unavailable.`);
};

export const peerConfiguration: RTCConfiguration = {
  iceServers: [...FALLBACK_ICE_SERVERS],
  iceTransportPolicy: 'all',
  bundlePolicy: 'max-bundle',
  rtcpMuxPolicy: 'require',
};

const updateParentViewingLease = (deviceId: string, parentUid: string, active: boolean) => {
  if (!database || !auth.currentUser) return;
  void update(ref(database, `devices/${deviceId}/control`), {
    sessionActive: active,
    parentViewingAt: Date.now(),
    parentUid,
    deviceId,
  }).catch((error: unknown) => {
    console.error('[KidGuard] Failed to update the child live-session lease:', error);
  });
};

export const fetchCombinedIceServers = async (): Promise<RTCIceServer[]> => {
  const now = Date.now();
  if (cachedIceServers && cachedIceServers.expiresAt > now) {
    return cachedIceServers.servers;
  }
  if (iceServersRequest) return iceServersRequest;

  const apiKey = import.meta.env.VITE_METERED_API_KEY as string | undefined;
  if (!apiKey) {
    warnTurnFallback('VITE_METERED_API_KEY is not configured.');
    return FALLBACK_ICE_SERVERS;
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 4500);
  iceServersRequest = (async (): Promise<RTCIceServer[]> => {
    try {
      const response = await fetch(
        `https://kidguard-webrtc.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(apiKey)}`,
        { signal: controller.signal }
      );
      if (!response.ok) {
        warnTurnFallback('TURN credentials were not returned.');
        return FALLBACK_ICE_SERVERS;
      }
      const fetched: unknown = await response.json();
      if (!Array.isArray(fetched)) {
        warnTurnFallback('TURN credentials were not returned in the expected format.');
        return FALLBACK_ICE_SERVERS;
      }

      const meteredTurnServers = fetched.flatMap((server): RTCIceServer[] => {
        if (typeof server !== 'object' || server === null) return [];
        const entry = server as Record<string, unknown>;
        const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
        const turnUrls = urls.filter(
          (url): url is string => typeof url === 'string' && /^turns?:/i.test(url)
        );
        if (turnUrls.length === 0) return [];

        return [{
          urls: turnUrls,
          ...(typeof entry.username === 'string' ? { username: entry.username } : {}),
          ...(typeof entry.credential === 'string' ? { credential: entry.credential } : {}),
          ...(entry.credentialType === 'password' ? { credentialType: 'password' as const } : {}),
        }];
      });
      const servers = [...FALLBACK_ICE_SERVERS, ...meteredTurnServers];
      cachedIceServers = { expiresAt: Date.now() + ICE_SERVERS_CACHE_TTL_MS, servers };
      if (meteredTurnServers.length === 0) {
        warnTurnFallback('Metered returned no TURN credentials.');
      }
      return servers;
    } catch {
      warnTurnFallback('TURN credential request failed.');
      return FALLBACK_ICE_SERVERS;
    } finally {
      window.clearTimeout(timer);
      iceServersRequest = null;
    }
  })();
  return iceServersRequest;
};

export const getPeerConfiguration = async (): Promise<RTCConfiguration> => {
  return {
    iceServers: await fetchCombinedIceServers(),
    iceTransportPolicy: 'all',
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  };
};

const normalizeCode = (raw: string) => norm(raw).replace(/^DEV_|^CHILD_/i, '');
const normalizeDeviceId = (raw: string) => norm(raw);
export type WebRTCStreamMode = 'camera' | 'audio' | 'screen';

export interface PairingCodeValidationResult {
  isValid: boolean;
  isRegenerated: boolean;
  newPairingCode?: string;
  previousPairingCode?: string;
  message?: string;
}

export const checkChildPairingCodeValidity = async (
  pairingCode: string,
  deviceId?: string
): Promise<PairingCodeValidationResult> => {
  const cleanCode = normalizeCode(pairingCode);
  if (!cleanCode) return { isValid: false, isRegenerated: false, message: 'Missing pairing code' };
  try {
    const regCode =
      localStorage.getItem(`kidguard_regenerated_code_${cleanCode}`) ||
      (deviceId ? localStorage.getItem(`kidguard_regenerated_code_${deviceId}`) : null);
    if (regCode && regCode !== cleanCode) {
      return {
        isValid: false, isRegenerated: true, newPairingCode: regCode, previousPairingCode: cleanCode,
        message: `Child device regenerated pairing code. Please re-link using code ${regCode}`,
      };
    }
  } catch {}
  if (!database || !cleanCode) return { isValid: true, isRegenerated: false };
  try {
    const snap = await get(ref(database, `devices/${cleanCode}`));
    if (snap.exists()) {
      const data = snap.val();
      const newCode = data?.newPairingCode ? norm(String(data.newPairingCode)) : undefined;
      if ((newCode && newCode !== cleanCode) || data?.status === 'regenerated' || data?.status === 'expired') {
        return {
          isValid: false, isRegenerated: Boolean(newCode), newPairingCode: newCode, previousPairingCode: cleanCode,
          message: newCode
            ? `Child device regenerated pairing code. Please re-link using code ${newCode}`
            : 'Child pairing code is no longer valid',
        };
      }
    }
  } catch {}
  return { isValid: true, isRegenerated: false };
};

export const subscribeToChildPairingCodeValidity = (
  pairingCode: string,
  deviceId: string | undefined,
  _childId: string | undefined,
  onStatusChange: (result: PairingCodeValidationResult) => void
): (() => void) => {
  const cleanCode = normalizeCode(pairingCode);
  if (!database || !cleanCode) return () => {};
  let active = true;
  checkChildPairingCodeValidity(cleanCode, deviceId).then((res) => {
    if (active && !res.isValid) onStatusChange(res);
  });
  const unsub = onValue(ref(database, `devices/${cleanCode}`), (snap: DataSnapshot) => {
    if (!active || !snap.exists()) return;
    const data = snap.val();
    const newCode = data?.newPairingCode ? norm(String(data.newPairingCode)) : undefined;
    if ((newCode && newCode !== cleanCode) || data?.status === 'regenerated' || data?.status === 'expired') {
      onStatusChange({
        isValid: false, isRegenerated: Boolean(newCode), newPairingCode: newCode, previousPairingCode: cleanCode,
        message: newCode
          ? `Child device regenerated pairing code. Please re-link using code ${newCode}`
          : 'Child pairing code is no longer valid',
      });
    }
  });
  const unregisterCleanup = registerChildSessionCleanup(() => {
    active = false;
    unsub();
  });
  return () => {
    unregisterCleanup();
    active = false;
    try { unsub(); } catch {}
  };
};

export interface StartWebRTCOptions {
  mode?: WebRTCStreamMode;
  parentUid?: string;
  deviceId?: string;
  existingStream?: MediaStream;
  cameraFacing?: 'front' | 'back' | 'user' | 'environment';
  isCancelled?: () => boolean;
  onStream?: (stream: MediaStream) => void | Promise<void>;
  onLocalStream?: (stream: MediaStream) => void | Promise<void>;
  onRemoteStream?: (stream: MediaStream) => void;
  onStatusChange?: (status: string) => void;
  onError?: (err: Error) => void;
  onConnectionStateChange?: (state: RTCPeerConnectionState) => void;
}

export interface ManagedWebRTCSession {
  peerConnection: RTCPeerConnection | null;
  cleanup: () => void;
}

export interface WebRTCSignalingSession extends ManagedWebRTCSession {
  reconnect: () => Promise<void>;
  switchCamera: (facing: 'front' | 'back') => Promise<void>;
  stop?: () => Promise<void>;
  commandId?: string;
  checkCodeValidity?: () => Promise<PairingCodeValidationResult>;
}

export interface ScreenFrameData {
  frame?: string;
  status?: string;
  activeApp?: string;
  timestamp?: number;
  source?: 'rtdb_frame';
  battery?: number;
  [key: string]: string | number | boolean | undefined;
}

export const startWebRTC = async (
  code: string,
  isChild: boolean,
  options: StartWebRTCOptions
): Promise<ManagedWebRTCSession> => {
  const cleanCode = normalizeDeviceId(code);
  const mode: WebRTCStreamMode = options.mode || 'camera';
  let pc: RTCPeerConnection | null = null;
  let localStream: MediaStream | null = null;
  let unsubs: (() => void)[] = [];
  let isCleanedUp = false;
  let unregisterChildCleanup: (() => void) | null = null;
  let disconnectStatusTimer: number | null = null;
  let routeCheckTimer: number | null = null;
  let lastReportedRoute: string | null = null;
  let routeStatsErrorLogged = false;
  let hasSentInitialOffer = false;
  let restartRequested = false;
  let restartOfferInProgress = false;
  let lastRestartAttemptAt = 0;

  const cleanup = () => {
    if (isCleanedUp) return;
    isCleanedUp = true;
    unregisterChildCleanup?.();
    unregisterChildCleanup = null;
    if (disconnectStatusTimer !== null) {
      window.clearTimeout(disconnectStatusTimer);
      disconnectStatusTimer = null;
    }
    if (routeCheckTimer !== null) {
      window.clearTimeout(routeCheckTimer);
      routeCheckTimer = null;
    }
    unsubs.splice(0).forEach((fn) => { try { fn(); } catch {} });
    if (pc) {
      try {
        pc.onicecandidate = pc.oniceconnectionstatechange = pc.ontrack = pc.onconnectionstatechange = null;
        pc.close();
      } catch {}
      pc = null;
    }
    if (!options.existingStream) localStream?.getTracks().forEach((t) => t.stop());
    localStream = null;
  };
  const isSessionInactive = () => isCleanedUp || options.isCancelled?.() === true;
  unregisterChildCleanup = registerChildSessionCleanup(() => cleanup());

  if (!cleanCode) {
    cleanup();
    options.onError?.(new Error('Missing device pairing code'));
    return { peerConnection: null, cleanup };
  }

  try {
    const config = await getPeerConfiguration();
    if (isSessionInactive()) return { peerConnection: null, cleanup };
    const peer = new RTCPeerConnection(config);
    pc = peer;
    const iceQueue: RTCIceCandidateInit[] = [];
    let settingRemote = false;
    let remoteStream: MediaStream | null = null;
    let hasNotifiedRemoteStream = false;

    const clearDisconnectStatusTimer = () => {
      if (disconnectStatusTimer !== null) {
        window.clearTimeout(disconnectStatusTimer);
        disconnectStatusTimer = null;
      }
    };
    const reportDisconnectAfterGracePeriod = () => {
      options.onStatusChange?.('Connecting…');
      if (disconnectStatusTimer !== null) return;
      disconnectStatusTimer = window.setTimeout(() => {
        disconnectStatusTimer = null;
        if (
          isSessionInactive() ||
          (peer.connectionState !== 'disconnected' && peer.iceConnectionState !== 'disconnected')
        ) return;
        options.onStatusChange?.('WebRTC disconnected');
        options.onConnectionStateChange?.('disconnected');
      }, 3000);
    };

    const flushIce = async () => {
      if (!peer.remoteDescription || settingRemote || peer.signalingState === 'closed') return;
      while (iceQueue.length && !isSessionInactive()) {
        try { await peer.addIceCandidate(new RTCIceCandidate(iceQueue.shift()!)); } catch {}
      }
    };

    peer.onicecandidate = (e) => {
      if (e.candidate && !isSessionInactive()) {
        addIce(
          cleanCode,
          mode,
          isChild ? 'childCandidates' : 'parentCandidates',
          e.candidate,
          isSessionInactive,
          { parentUid: options.parentUid, deviceId: options.deviceId || cleanCode }
        ).catch(() => {});
      }
    };

    peer.onnegotiationneeded = () => {
      if (
        isChild ||
        !hasSentInitialOffer ||
        !restartRequested ||
        restartOfferInProgress ||
        isSessionInactive() ||
        peer.signalingState !== 'stable'
      ) return;

      restartOfferInProgress = true;
      void (async () => {
        try {
          const offer = await peer.createOffer({ iceRestart: true });
          if (isSessionInactive() || peer.signalingState === 'closed') return;
          await peer.setLocalDescription(offer);
          if (isSessionInactive()) return;
          await sendSDP(
            cleanCode,
            mode,
            'offer',
            peer.localDescription || offer,
            isSessionInactive,
            { parentUid: options.parentUid, deviceId: options.deviceId || cleanCode }
          );
        } catch (error) {
          restartRequested = false;
          const restartError = error instanceof Error ? error : new Error(String(error));
          console.error('[KidGuard ICE] ICE restart negotiation failed:', restartError);
          options.onError?.(restartError);
        } finally {
          restartOfferInProgress = false;
        }
      })();
    };

    peer.oniceconnectionstatechange = () => {
      if (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed') {
        restartRequested = false;
        clearDisconnectStatusTimer();
        if (routeCheckTimer !== null) window.clearTimeout(routeCheckTimer);
        routeCheckTimer = window.setTimeout(async () => {
          routeCheckTimer = null;
          if (isSessionInactive() || peer.connectionState === 'closed') return;
          try {
            const stats = await peer.getStats();
            const reports = [...stats.values()];
            const selectedPair = reports.find(
              (report) => report.type === 'candidate-pair' &&
                (report as RTCIceCandidatePairStats & { selected?: boolean }).selected
            ) as RTCIceCandidatePairStats | undefined;
            const pair = selectedPair || reports.find(
              (report) => report.type === 'candidate-pair' &&
                (report as RTCIceCandidatePairStats).nominated &&
                (report as RTCIceCandidatePairStats).state === 'succeeded'
            ) as RTCIceCandidatePairStats | undefined || reports.find(
              (report) => report.type === 'candidate-pair' &&
                (report as RTCIceCandidatePairStats).state === 'succeeded'
            ) as RTCIceCandidatePairStats | undefined;
            if (!pair) return;
            const localType = pair ? stats.get(pair.localCandidateId)?.candidateType || 'unknown' : 'unknown';
            const remoteType = pair ? stats.get(pair.remoteCandidateId)?.candidateType || 'unknown' : 'unknown';
            if (localType === 'unknown' || remoteType === 'unknown') return;
            const route = `${localType}->${remoteType}`;
            if (route === lastReportedRoute) return;
            lastReportedRoute = route;
            const isRelay = localType === 'relay' || remoteType === 'relay';
            console.info(`[KidGuard Route] ${isRelay ? 'TURN Relay' : 'P2P Direct'} (${localType} -> ${remoteType})`);
          } catch (err) {
            if (!routeStatsErrorLogged) {
              routeStatsErrorLogged = true;
              console.warn('[KidGuard Route] Failed to determine connection route', err);
            }
          }
        }, 400);
      }
      if (isSessionInactive()) return;
      if (peer.iceConnectionState === 'disconnected') {
        reportDisconnectAfterGracePeriod();
      } else if (peer.iceConnectionState === 'failed') {
        clearDisconnectStatusTimer();
        options.onStatusChange?.('ICE connection failed');
        const now = Date.now();
        if (!isChild && !restartOfferInProgress && now - lastRestartAttemptAt >= 3000) {
          lastRestartAttemptAt = now;
          restartRequested = true;
          try {
            peer.restartIce();
          } catch (error) {
            restartRequested = false;
            const restartError = error instanceof Error ? error : new Error(String(error));
            console.error('[KidGuard ICE] Failed to restart ICE:', restartError);
            options.onError?.(restartError);
          }
        }
      }
    };

    peer.ontrack = (e) => {
      if (isSessionInactive() || isChild) return;
      remoteStream ??= e.streams?.[0] || new MediaStream();
      if (e.track && !remoteStream.getTracks().some((track) => track.id === e.track.id)) {
        remoteStream.addTrack(e.track);
      }
      if (!remoteStream.getTracks().length || hasNotifiedRemoteStream) return;

      hasNotifiedRemoteStream = true;
      options.onRemoteStream?.(remoteStream);
      options.onStream?.(remoteStream);
    };

    peer.onconnectionstatechange = () => {
      if (isSessionInactive()) return;
      if (peer.connectionState === 'connected') {
        restartRequested = false;
        clearDisconnectStatusTimer();
        options.onConnectionStateChange?.(peer.connectionState);
        options.onStatusChange?.(`Live ${mode} connected`);
      } else if (peer.connectionState === 'disconnected') {
        reportDisconnectAfterGracePeriod();
      } else {
        options.onConnectionStateChange?.(peer.connectionState);
        if (peer.connectionState === 'connecting') options.onStatusChange?.('Connecting…');
      }
      if (peer.connectionState === 'failed') {
        clearDisconnectStatusTimer();
        options.onConnectionStateChange?.(peer.connectionState);
        options.onStatusChange?.(`WebRTC ${peer.connectionState}`);
      }
    };

    unsubs.push(
      watchIce(cleanCode, mode, isChild ? 'parentCandidates' : 'childCandidates', async (c) => {
        if (isSessionInactive() || peer.signalingState === 'closed') return;
        if (peer.remoteDescription && !settingRemote) {
          try { await peer.addIceCandidate(new RTCIceCandidate(c)); } catch {}
        } else {
          iceQueue.push(c);
        }
      })
    );

    const metadata = { parentUid: options.parentUid, deviceId: options.deviceId || cleanCode };
    if (isChild) {
      await startStreamNode(cleanCode, mode, isSessionInactive, metadata);
      if (isSessionInactive()) {
        cleanup();
        return { peerConnection: null, cleanup };
      }
      unsubs.push(
        watchSDP(cleanCode, mode, 'offer', async (offer) => {
          if (
            isSessionInactive() ||
            peer.signalingState !== 'stable' ||
            peer.currentRemoteDescription?.sdp === offer.sdp ||
            settingRemote
          ) return;
          settingRemote = true;
          try {
            await peer.setRemoteDescription(new RTCSessionDescription(offer));
            if (isSessionInactive()) return;
            if (!localStream) {
              const { stream } = await acquireAndConfigureMediaStream(peer, {
                mode, cameraFacing: options.cameraFacing, existingStream: options.existingStream,
                isCleanedUp: isSessionInactive, onStatusChange: options.onStatusChange,
                onLocalStream: options.onLocalStream, onStream: options.onStream, onError: options.onError,
              });
              if (!stream || isSessionInactive()) {
                if (!options.existingStream) stream?.getTracks().forEach((track) => track.stop());
                cleanup();
                return;
              }
              localStream = stream;
            }
            const answer = await peer.createAnswer();
            if (isSessionInactive()) return;
            await peer.setLocalDescription(answer);
            if (isSessionInactive()) return;
            await sendSDP(cleanCode, mode, 'answer', answer, isSessionInactive, metadata);
          } catch (error) {
            cleanup();
            options.onError?.(error instanceof Error ? error : new Error(String(error)));
            return;
          } finally {
            settingRemote = false;
          }
          await flushIce();
        })
      );
    } else {
      if (mode === 'audio') {
        peer.addTransceiver('audio', { direction: 'recvonly' });
      } else {
        peer.addTransceiver('video', { direction: 'recvonly' });
        peer.addTransceiver('audio', { direction: 'recvonly' });
      }

      const channel = mode === 'screen' ? 'screen' : mode === 'audio' ? 'audio' : 'stream';
      const previousAnswer = await get(ref(database, `devices/${cleanCode}/${channel}/answer`));
      const previousAnswerSdp = previousAnswer.child('sdp').val();
      if (isSessionInactive()) {
        cleanup();
        return { peerConnection: null, cleanup };
      }

      unsubs.push(
        watchSDP(cleanCode, mode, 'answer', async (answer) => {
          if (
            isSessionInactive() ||
            peer.signalingState !== 'have-local-offer' ||
            answer.sdp === previousAnswerSdp ||
            peer.currentRemoteDescription?.sdp === answer.sdp ||
            settingRemote
          ) return;
          settingRemote = true;
          try {
            await peer.setRemoteDescription(new RTCSessionDescription(answer));
          } catch (error) {
            cleanup();
            options.onError?.(error instanceof Error ? error : new Error(String(error)));
            return;
          } finally {
            settingRemote = false;
          }
          await flushIce();
        })
      );

      const offer = await peer.createOffer();
      if (isSessionInactive() || peer.signalingState === 'closed') {
        cleanup();
        return { peerConnection: null, cleanup };
      }
      await peer.setLocalDescription(offer);
      if (isSessionInactive()) {
        cleanup();
        return { peerConnection: null, cleanup };
      }
      await sendSDP(cleanCode, mode, 'offer', offer, isSessionInactive, metadata);
      hasSentInitialOffer = true;
    }
  } catch (err: any) {
    cleanup();
    options.onError?.(err);
  }

  return { get peerConnection() { return pc; }, cleanup };
};

export const startParentWebRTCSession = async (
  deviceId: string, parentUid: string, childId: string,
  options: {
    mode?: 'camera' | 'audio'; cameraFacing?: 'front' | 'back'; pairingCode?: string;
    isCancelled?: () => boolean;
    onCommandId?: (commandId: string) => void;
    onStream: (s: MediaStream) => void; onStatusChange?: (m: string) => void;
    onError?: (e: Error) => void; onConnectionStateChange?: (s: RTCPeerConnectionState) => void;
  }
) => {
  const code = normalizeDeviceId(deviceId);
  const mode = options.mode || 'camera';
  const sessionKey = `${code}/${mode}`;
  const sessionGeneration = ++nextParentSessionGeneration;
  parentSessionGenerations.set(sessionKey, sessionGeneration);
  let facing = options.cameraFacing || 'back';
  let active: ManagedWebRTCSession | null = null;
  let cleanupTimer: number | null = null;
  let parentViewingTimer: number | null = null;
  let latestCommandId = '';
  let closed = false;
  let initGeneration = 0;
  let explicitStopPromise: Promise<void> | null = null;

  const init = async () => {
    const currentInitGeneration = ++initGeneration;
    const isSessionCancelled = () =>
      closed || auth.currentUser === null || options.isCancelled?.() === true ||
      parentSessionGenerations.get(sessionKey) !== sessionGeneration ||
      initGeneration !== currentInitGeneration;
    if (cleanupTimer !== null) { clearTimeout(cleanupTimer); cleanupTimer = null; }
    active?.cleanup(); active = null;
    if (isSessionCancelled()) return;

    const session = await startWebRTC(code, false, {
      mode, parentUid, deviceId: code, cameraFacing: facing, onRemoteStream: options.onStream,
      onStatusChange: options.onStatusChange, onError: options.onError,
      onConnectionStateChange: options.onConnectionStateChange,
      isCancelled: isSessionCancelled,
    });
    if (isSessionCancelled()) {
      session.cleanup();
      return;
    }
    active = session;
    try {
      latestCommandId = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      options.onCommandId?.(latestCommandId);
      await sendCmd(code, mode === 'audio' ? 'startAudio' : 'startCamera', {
        command: mode === 'audio' ? 'startAudio' : 'startStream',
        commandId: latestCommandId,
        parentUid,
        childId,
        cameraFacing: facing,
      }, isSessionCancelled);
      if (isSessionCancelled()) return;
      updateParentViewingLease(code, parentUid, true);
      if (parentViewingTimer === null) {
        parentViewingTimer = window.setInterval(
          () => updateParentViewingLease(code, parentUid, true),
          60_000
        );
      }
    } catch (err: any) {
      if (isSessionCancelled()) return;
      options.onError?.(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  };

  await init();

  return {
    get peerConnection() { return active?.peerConnection || null; },
    get commandId() { return latestCommandId; },
    reconnect: init,
    stop: () => {
      if (explicitStopPromise) return explicitStopPromise;
      updateParentViewingLease(code, parentUid, false);
      explicitStopPromise = Promise.all([
        stopStreamNode(code, mode, () => !auth.currentUser, { parentUid, deviceId: code }),
        sendCmd(
          code,
          mode === 'audio' ? 'stopAudio' : 'stopStream',
          { parentUid, childId },
          () => !auth.currentUser
        ),
      ]).then(() => {});
      return explicitStopPromise;
    },
    switchCamera: async (next: 'front' | 'back') => {
      try {
        await sendCmd(code, 'switchCamera', { parentUid, childId, cameraFacing: next }, () =>
          closed || auth.currentUser === null ||
          parentSessionGenerations.get(sessionKey) !== sessionGeneration
        );
        facing = next;
      } catch (err: unknown) {
        options.onError?.(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }
    },
    cleanup: () => {
      if (closed) return;
      closed = true;
      initGeneration += 1;
      if (cleanupTimer !== null) { clearTimeout(cleanupTimer); cleanupTimer = null; }
      if (parentViewingTimer !== null) {
        window.clearInterval(parentViewingTimer);
        parentViewingTimer = null;
      }
      active?.cleanup(); active = null;
      cleanupTimer = window.setTimeout(() => {
        cleanupTimer = null;
        const isCurrentSession = () => parentSessionGenerations.get(sessionKey) === sessionGeneration;
        if (!isCurrentSession()) return;
        parentSessionGenerations.delete(sessionKey);
      }, 0);
    },
  };
};

export const startParentScreenShareSession = async (
  deviceId: string, parentUid: string, childId: string,
  options: {
    pairingCode?: string;
    isCancelled?: () => boolean;
    onStream: (s: MediaStream) => void; onStatusChange?: (m: string) => void;
    onError?: (e: Error) => void; onConnectionStateChange?: (s: RTCPeerConnectionState) => void;
  }
) => {
  const code = normalizeDeviceId(deviceId);
  const sessionKey = `${code}/screen`;
  const sessionGeneration = ++nextParentSessionGeneration;
  parentSessionGenerations.set(sessionKey, sessionGeneration);
  let active: ManagedWebRTCSession | null = null;
  let stopTimer: any = null;
  let closed = false;

  const init = async () => {
    if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
    active?.cleanup(); active = null;
    const isSessionCancelled = () =>
      closed || auth.currentUser === null || options.isCancelled?.() === true ||
      parentSessionGenerations.get(sessionKey) !== sessionGeneration;
    if (isSessionCancelled()) return;
    await stopStreamNode(code, 'screen', isSessionCancelled, { parentUid, deviceId: code }).catch(() => {});
    if (isSessionCancelled()) return;

    const sessionPromise = startWebRTC(code, false, {
      mode: 'screen', parentUid, deviceId: code, onRemoteStream: options.onStream,
      onStatusChange: options.onStatusChange, onError: options.onError,
      onConnectionStateChange: options.onConnectionStateChange,
      isCancelled: isSessionCancelled,
    });

    if (isSessionCancelled()) {
      (await sessionPromise).cleanup();
      return;
    }
    try {
      if (isSessionCancelled()) {
        (await sessionPromise).cleanup();
        return;
      }
      await sendCmd(code, 'startScreenShare', { parentUid, childId }, isSessionCancelled);
    } catch (err: any) {
      (await sessionPromise).cleanup();
      options.onError?.(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
    active = await sessionPromise;
  };

  await init();

  return {
    get peerConnection() { return active?.peerConnection || null; },
    reconnect: init,
    switchCamera: async () => {},
    cleanup: () => {
      if (closed) return;
      closed = true;
      if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
      active?.cleanup(); active = null;
      stopTimer = setTimeout(() => {
        if (parentSessionGenerations.get(sessionKey) === sessionGeneration) {
          parentSessionGenerations.delete(sessionKey);
        }
      }, 0);
    },
  };
};

export const startChildWebRTCSession = (
  pairingCode: string,
  options: { mode?: 'camera' | 'audio'; parentUid?: string; cameraFacing?: 'front' | 'back' | 'user' | 'environment'; isCancelled?: () => boolean; onStream: (s: MediaStream) => void | Promise<void>; onStatusChange?: (m: string) => void; onError?: (e: Error) => void; onConnectionStateChange?: (s: RTCPeerConnectionState) => void; }
) => startWebRTC(pairingCode, true, { ...options, mode: options.mode || 'camera', onLocalStream: options.onStream });

export const startChildScreenShareSession = (
  pairingCode: string,
  options: { existingStream?: MediaStream; parentUid?: string; isCancelled?: () => boolean; onStream: (s: MediaStream) => void; onStatusChange?: (m: string) => void; onError?: (e: Error) => void; onConnectionStateChange?: (s: RTCPeerConnectionState) => void; }
) => startWebRTC(pairingCode, true, { ...options, mode: 'screen', onLocalStream: options.onStream });

export const subscribeToDeviceScreen = (code: string, cb: (d: any) => void, onError?: (e: Error) => void) => {
  const c = normalizeDeviceId(code);
  if (!database || !c) return () => {};
  const unsubscribe = onValue(
    ref(database, `devices/${c}/screen`),
    (s: DataSnapshot) => s.exists() && cb({ ...s.val(), source: 'rtdb_frame' }),
    onError
  );
  const unregisterCleanup = registerChildSessionCleanup(() => unsubscribe());
  return () => {
    unregisterCleanup();
    unsubscribe();
  };
};

export const updateDeviceScreen = async (code: string, data: Record<string, any>) => {
  const c = normalizeDeviceId(code);
  if (!database || !c) return;
  await update(ref(database, `devices/${c}/screen`), { ...sanitizeForRTDB(data), updatedAt: Date.now() });
};
