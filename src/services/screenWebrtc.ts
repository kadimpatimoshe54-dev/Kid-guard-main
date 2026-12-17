import { onValue, ref, runTransaction, update } from "firebase/database";
import { database, ensureAuthenticatedUser, norm } from "./firebase";
import { getPeerConfiguration } from "./webrtc";

const ICE_SLOT_COUNT = 32;
const validId = /^[A-Za-z0-9_-]{1,128}$/;

export type ScreenWebRtcRole = "child" | "parent";
export type ScreenWebRtcState = "pending" | "active" | "stopped";

export interface ScreenWebRtcConsent {
  featureSwitchEnabled: boolean;
  explicitlyApproved: boolean;
  foregroundNotificationActive: boolean;
}

export interface ScreenWebRtcOptions {
  deviceId: string;
  sectionId: string;
  role: ScreenWebRtcRole;
  localStream?: MediaStream;
  consent?: ScreenWebRtcConsent;
  onStream?: (stream: MediaStream) => void;
  onStateChange?: (state: RTCPeerConnectionState) => void;
  onError?: (error: Error) => void;
}

export interface ScreenWebRtcSession {
  peerConnection: RTCPeerConnection;
  stop: () => Promise<void>;
}

const sectionPath = (deviceId: string, sectionId: string) =>
  `devices/${deviceId}/screen_webrtc/${sectionId}`;

const exchangeId = () =>
  `${Date.now()}_${Math.random().toString(36).slice(2)}`;

const asError = (error: unknown) =>
  error instanceof Error ? error : new Error(String(error));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const setScreenWebRtcState = async (
  deviceId: string,
  sectionId: string,
  state: ScreenWebRtcState
) => {
  await ensureAuthenticatedUser();
  const cleanDeviceId = norm(deviceId);
  if (!validId.test(cleanDeviceId) || !validId.test(sectionId)) {
    throw new Error("A valid deviceId and sectionId are required.");
  }
  await update(ref(database, sectionPath(cleanDeviceId, sectionId)), {
    state,
    updatedAt: Date.now(),
  });
};

export const startScreenWebRtcSession = async (
  options: ScreenWebRtcOptions
): Promise<ScreenWebRtcSession> => {
  const deviceId = norm(options.deviceId);
  const { sectionId, role } = options;
  if (!validId.test(deviceId) || !validId.test(sectionId)) {
    throw new Error("A valid deviceId and sectionId are required.");
  }
  if (role === "child") {
    const consent = options.consent;
    if (
      !options.localStream ||
      consent?.featureSwitchEnabled !== true ||
      consent.explicitlyApproved !== true ||
      consent.foregroundNotificationActive !== true
    ) {
      throw new Error(
        "Screen sharing requires the enabled screen switch, explicit approval, an active foreground notification, and a local stream."
      );
    }
  }

  await ensureAuthenticatedUser();
  const path = sectionPath(deviceId, sectionId);
  const sectionRef = ref(database, path);
  let exchange = role === "child" ? exchangeId() : "";
  let closed = false;
  let stopping: Promise<void> | null = null;
  let slotSequence = 0;
  let remoteStream: MediaStream | null = null;
  let processingSignal = false;
  let signalHandled = false;
  let sessionGeneration = 0;
  let remoteSessionId = "";
  let latestSnapshot: Record<string, unknown> | null = null;
  const pendingWrites = new Set<Promise<void>>();
  const seenSlots = new Map<string, string>();
  const candidateQueue = new Map<string, { fingerprint: string; value: RTCIceCandidateInit }>();

  const peer = new RTCPeerConnection(await getPeerConfiguration());
  const fail = (error: unknown) => {
    if (!closed) options.onError?.(asError(error));
  };
  const write = async (data: Record<string, unknown>) => {
    if (closed) return;
    await ensureAuthenticatedUser();
    if (closed) return;
    const operation = update(sectionRef, { ...data, updatedAt: Date.now() });
    pendingWrites.add(operation);
    try {
      await operation;
    } finally {
      pendingWrites.delete(operation);
    }
  };
  const writeCandidate = async (candidate: RTCIceCandidate) => {
    const slot = slotSequence++ % ICE_SLOT_COUNT;
    const key = `${role === "child" ? "child" : "parent"}/candidate_${slot}`;
    const raw = candidate.toJSON();
    await write({
      [`ice/${key}`]: {
        candidate: raw.candidate,
        ...(raw.sdpMid ? { sdpMid: raw.sdpMid } : {}),
        ...(typeof raw.sdpMLineIndex === "number" ? { sdpMLineIndex: raw.sdpMLineIndex } : {}),
        ...(raw.usernameFragment ? { usernameFragment: raw.usernameFragment } : {}),
        stage: 0,
        sessionId: exchange,
        updatedAt: Date.now(),
      },
    });
  };

  const flushCandidates = async () => {
    if (!peer.remoteDescription || closed || remoteSessionId !== exchange) return;
    for (const [slot, entry] of candidateQueue) {
      if (closed || remoteSessionId !== exchange) return;
      try {
        await peer.addIceCandidate(new RTCIceCandidate(entry.value));
        seenSlots.set(slot, entry.fingerprint);
        candidateQueue.delete(slot);
      } catch (error) {
        candidateQueue.delete(slot);
        throw error;
      }
    }
  };

  const handleSnapshot = async (value: Record<string, unknown> | null) => {
    if (!value || closed) return;
    latestSnapshot = value;
    if (
      role === "parent" &&
      typeof value.sessionId === "string" &&
      value.sessionId.length > 0 &&
      value.sessionId !== exchange
    ) {
      exchange = value.sessionId;
      sessionGeneration += 1;
      slotSequence = 0;
      signalHandled = false;
      remoteSessionId = "";
      seenSlots.clear();
      candidateQueue.clear();
    }
    if (!exchange || value.sessionId !== exchange) return;
    const snapshotGeneration = sessionGeneration;
    const remoteRole = role === "child" ? "parent" : "child";
    const signalKey = role === "child" ? "answer" : "offer";
    const signal = value[signalKey] as Record<string, unknown> | undefined;
    const expectedStage = role === "child" ? 1 : -1;
    if (
      !processingSignal &&
      !signalHandled &&
      value.state !== "stopped" &&
      signal?.sessionId === exchange &&
      signal.stage === expectedStage &&
      typeof signal.sdp === "string" &&
      signal.type === (role === "child" ? "answer" : "offer")
    ) {
      processingSignal = true;
      const signalGeneration = sessionGeneration;
      const signalSessionId = exchange;
      try {
        if (role === "parent") {
          await peer.setRemoteDescription({
            type: "offer",
            sdp: signal.sdp,
          });
          if (signalGeneration !== sessionGeneration) return;
          remoteSessionId = signalSessionId;
          await flushCandidates();
          const answer = await peer.createAnswer();
          await peer.setLocalDescription(answer);
          if (signalGeneration !== sessionGeneration) return;
          const answerSdp = peer.localDescription?.sdp ?? answer.sdp;
          if (!answerSdp) throw new Error("The WebRTC answer did not contain SDP.");
          await write({
            answer: {
              type: "answer",
              sdp: answerSdp,
              stage: 1,
              sessionId: signalSessionId,
              updatedAt: Date.now(),
            },
          });
        } else {
          await peer.setRemoteDescription({
            type: "answer",
            sdp: signal.sdp,
          });
          if (signalGeneration !== sessionGeneration) return;
          remoteSessionId = signalSessionId;
          await flushCandidates();
        }
        if (signalGeneration === sessionGeneration) signalHandled = true;
      } finally {
        processingSignal = false;
        if (
          signalGeneration !== sessionGeneration &&
          latestSnapshot?.sessionId === exchange &&
          latestSnapshot.state !== "stopped"
        ) {
          void handleSnapshot(latestSnapshot).catch(fail);
        }
      }
    }

    if (snapshotGeneration !== sessionGeneration || value.state === "stopped") return;
    const ice = value.ice as Record<string, unknown> | undefined;
    const remoteCandidates = ice?.[remoteRole];
    if (!isRecord(remoteCandidates)) return;
    for (const slot of Object.keys(remoteCandidates)) {
      const rawCandidate = remoteCandidates[slot];
      if (!isRecord(rawCandidate)) continue;
      const candidate = rawCandidate;
      if (
        !/^candidate_(?:[0-9]|[12][0-9]|3[01])$/.test(slot) ||
        candidate?.stage !== 0 ||
        candidate.sessionId !== exchange ||
        typeof candidate.candidate !== "string" ||
        !candidate.candidate
      ) continue;
      const fingerprint = `${candidate.candidate}|${String(candidate.sdpMid ?? "")}|${String(candidate.sdpMLineIndex ?? "")}`;
      if (seenSlots.get(slot) === fingerprint || candidateQueue.get(slot)?.fingerprint === fingerprint) continue;
      candidateQueue.set(slot, {
        fingerprint,
        value: {
          candidate: candidate.candidate,
          ...(typeof candidate.sdpMid === "string" ? { sdpMid: candidate.sdpMid } : {}),
          ...(typeof candidate.sdpMLineIndex === "number" ? { sdpMLineIndex: candidate.sdpMLineIndex } : {}),
          ...(typeof candidate.usernameFragment === "string" ? { usernameFragment: candidate.usernameFragment } : {}),
        },
      });
    }
    await flushCandidates();
  };

  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    closed = true;
    unsubscribe();
    peer.onicecandidate = null;
    peer.ontrack = null;
    peer.onconnectionstatechange = null;
    peer.close();
    stopping = (async () => {
      await Promise.allSettled([...pendingWrites]);
      await ensureAuthenticatedUser();
      await runTransaction(
        sectionRef,
        (current) => {
          if (!current || current.sessionId !== exchange) return;
          return { ...current, state: "stopped", updatedAt: Date.now() };
        },
        { applyLocally: false }
      );
    })();
    return stopping;
  };

  const unsubscribe = onValue(
    sectionRef,
    (snapshot) => {
      void handleSnapshot(snapshot.val() as Record<string, unknown> | null).catch(fail);
    },
    fail
  );

  peer.onicecandidate = (event) => {
    if (event.candidate && !closed) void writeCandidate(event.candidate).catch(fail);
  };
  peer.ontrack = (event) => {
    if (event.streams[0]) {
      remoteStream = event.streams[0];
    } else {
      remoteStream ??= new MediaStream();
      remoteStream.addTrack(event.track);
    }
    options.onStream?.(remoteStream);
  };
  peer.onconnectionstatechange = () => {
    options.onStateChange?.(peer.connectionState);
    if (peer.connectionState === "connected") {
      void write({ state: "active" }).catch(fail);
    }
  };

  try {
    if (role === "child") {
      options.localStream!.getTracks().forEach((track) => peer.addTrack(track, options.localStream!));
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      const offerSdp = peer.localDescription?.sdp ?? offer.sdp;
      if (!offerSdp) throw new Error("The WebRTC offer did not contain SDP.");
      await write({
        state: "pending",
        sessionId: exchange,
        offer: {
          type: "offer",
          sdp: offerSdp,
          stage: -1,
          sessionId: exchange,
          updatedAt: Date.now(),
        },
      });
    }
  } catch (error) {
    await stop().catch(fail);
    throw error;
  }

  return { peerConnection: peer, stop };
};
