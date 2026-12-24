import { initializeApp, getApps } from "firebase/app";
import {
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut as fbSignOut,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence,
  type User,
} from "firebase/auth";
import {
  getDatabase,
  ref,
  set,
  update,
  onValue,
  get,
  onDisconnect,
  runTransaction,
} from "firebase/database";
import firebaseConfig from "../../firebase-applet-config.json";

const DB_URL = "https://kidguard-3b499-default-rtdb.asia-southeast1.firebasedatabase.app";
const app = getApps().length ? getApps()[0] : initializeApp({ ...firebaseConfig, databaseURL: DB_URL });

export const auth = getAuth(app);
export const db = getDatabase(app, DB_URL);
const persistenceReady = setPersistence(auth, browserLocalPersistence);
export { onAuthStateChanged };

export const isEmailPasswordUser = (user: User | null): user is User =>
  Boolean(user && !user.isAnonymous && user.providerData.some((provider) => provider.providerId === "password"));

export const waitForAuthInitialization = async () => {
  await persistenceReady;
  await auth.authStateReady();
};

export const ensureAuthenticatedUser = async () => {
  await waitForAuthInitialization();
  const user = auth.currentUser;
  if (!isEmailPasswordUser(user)) {
    throw new Error("Sign in with an Email & Password account before using KidGuard.");
  }
  return user;
};

export type StreamMode = "camera" | "audio" | "screen";
export interface StreamWriteMetadata {
  parentUid?: string | null;
  deviceId?: string;
}

export const norm = (code: string) => (code || "").replace(/\s+/g, "").toUpperCase();
export const pathRef = (code: string, sub = "") =>
  ref(db, `devices/${norm(code)}${sub ? `/${sub}` : ""}`);
const streamChannel = (mode: StreamMode) => mode === "screen" ? "screen" : mode === "audio" ? "audio" : "stream";
const streamMetadata = (code: string, metadata: StreamWriteMetadata = {}) => ({
  parentUid:
    metadata.parentUid?.trim() ||
    auth.currentUser?.uid?.trim() ||
    null,
  deviceId: metadata.deviceId?.trim() || norm(code),
});

const clean = (data: any) =>
  JSON.parse(JSON.stringify(data ?? {}, (_, v) => (typeof v === "number" && !Number.isFinite(v) ? 0 : v)));

// ---------------- AUTH ----------------
export const signInWithEmail = async (email: string, pass: string) => {
  await persistenceReady;
  const user = (await signInWithEmailAndPassword(auth, email, pass)).user;
  if (!isEmailPasswordUser(user)) {
    await fbSignOut(auth);
    throw new Error("KidGuard requires an Email & Password account.");
  }
  return user;
};

export const signUpWithEmail = async (email: string, pass: string) => {
  await persistenceReady;
  const user = (await createUserWithEmailAndPassword(auth, email, pass)).user;
  if (!isEmailPasswordUser(user)) {
    await fbSignOut(auth);
    throw new Error("KidGuard requires an Email & Password account.");
  }
  return user;
};

export const signOut = () => fbSignOut(auth);

// ---------------- PAIRING & HEARTBEAT ----------------
type PendingBinding = {
  [key: string]: unknown;
  deviceId: string;
  childId: string;
  childUid: string;
  pairingCode: string;
  status: string;
};

const isPendingBinding = (value: unknown): value is PendingBinding => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const childUid = record.childUid;
  return (
    typeof childUid === "string" &&
    childUid.length > 0 &&
    childUid.trim() === childUid &&
    record.deviceId === `DEV_${childUid.toUpperCase()}` &&
    record.childId === record.deviceId &&
    typeof record.pairingCode === "string" &&
    typeof record.status === "string"
  );
};

const isPendingExpired = (record: Record<string, unknown>, now = Date.now()): boolean => {
  const rawExpiry = record.expiresAt ?? record.expiryAt ?? record.expires_at;
  if (typeof rawExpiry === "number" && Number.isFinite(rawExpiry)) {
    const expiryMs = rawExpiry < 1_000_000_000_000 ? rawExpiry * 1000 : rawExpiry;
    return expiryMs <= now;
  }
  return false;
};

const isPermissionError = (error: unknown): boolean => {
  const code = String((error as any)?.code ?? "").toLowerCase();
  const msg = String((error as any)?.message ?? "").toLowerCase();
  return code.includes("permission") || msg.includes("permission_denied") || msg.includes("permission denied");
};

export const claimCode = async (
  code: string,
  parentUid: string
): Promise<(PendingBinding & { code: string }) | null> => {
  const c = norm(code);
  const uid = (parentUid || "").trim();
  if (!c || !uid) return null;
  if (!/^FG-[A-Z0-9]{6}$/.test(c)) {
    throw new Error("Please enter a valid binding code (e.g. FG-ABCDEF).");
  }

  const user = await ensureAuthenticatedUser();
  if (uid !== user.uid) throw new Error("Pairing UID must match the authenticated user.");

  const pendingRef = ref(db, `pending_binds/${c}`);
  const pairedAt = Date.now();
  const syncClaimedBinding = async (claimed: PendingBinding) => {
    const claimedDeviceId = norm(String(claimed.deviceId));
    if (!claimedDeviceId) {
      throw new Error("This pairing code is not linked to a child device ID.");
    }
    const parentChildPath = `parents/${uid}/children/${claimedDeviceId}`;
    try {
      await update(ref(db), {
        [`pending_binds/${c}/status`]: "paired",
        [`pending_binds/${c}/parentUid`]: uid,
        [`pending_binds/${c}/pairedAt`]: pairedAt,
        [`devices/${claimedDeviceId}/parentUid`]: uid,
        [`devices/${claimedDeviceId}/pairingCode`]: c,
        [`devices/${claimedDeviceId}/pairedAt`]: pairedAt,
        [`${parentChildPath}/parentUid`]: uid,
        [`${parentChildPath}/deviceId`]: claimedDeviceId,
        [`${parentChildPath}/pairingCode`]: c,
        [`${parentChildPath}/pairedAt`]: pairedAt,
      });
    } catch (error) {
      if (isPermissionError(error)) {
        throw new Error("RTDB permission denied while claiming code. Check Firebase rules and sign-in.");
      }
      throw error;
    }
  };
  let initial: unknown;
  try {
    initial = (await get(pendingRef)).val();
  } catch (error) {
    if (isPermissionError(error)) {
      throw new Error("RTDB permission denied while claiming code. Check Firebase rules and sign-in.");
    }
    throw error;
  }
  if (
    !isPendingBinding(initial) ||
    norm(initial.pairingCode) !== c
  ) {
    throw new Error("This pairing code is invalid, expired, or already claimed by another parent.");
  }
  if (isPendingExpired(initial, pairedAt)) {
    throw new Error("This pairing code has expired. Generate a new FG- code on the child device.");
  }
  if (initial.status === "paired" && initial.parentUid === uid) {
    await syncClaimedBinding(initial);
    return { ...initial, pairingCode: c, code: c };
  }
  if (initial.status !== "pending_bind" || initial.parentUid != null) {
    throw new Error("This pairing code is invalid, expired, or already claimed by another parent.");
  }

  let binding;
  try {
    binding = await runTransaction(
      pendingRef,
      (pending) => {
        if (pending === null) return null;
        if (
          !isPendingBinding(pending) ||
          norm(pending.pairingCode) !== c ||
          pending.status !== "pending_bind" ||
          pending.parentUid != null
        ) {
          return;
        }
        if (isPendingExpired(pending, Date.now())) {
          return;
        }
        return {
          ...pending,
          pairingCode: c,
          createdAt: typeof pending.createdAt === "number" ? pending.createdAt : pairedAt,
          parentUid: uid,
          status: "paired",
          pairedAt,
        };
      },
      { applyLocally: false }
    );
  } catch (error) {
    if (isPermissionError(error)) {
      throw new Error("RTDB permission denied while claiming code. Check Firebase rules and sign-in.");
    }
    throw error;
  }
  const claimed = binding.snapshot.val();
  if (
    !binding.committed ||
    !isPendingBinding(claimed) ||
    norm(claimed.pairingCode) !== c ||
    claimed.status !== "paired" ||
    claimed.parentUid !== uid
  ) {
    throw new Error("This pairing code is invalid, expired, or already claimed by another parent.");
  }

  await syncClaimedBinding(claimed);

  return { ...claimed, pairingCode: c, code: c };
};

export const startHeartbeat = (deviceId: string) => {
  const id = norm(deviceId);
  if (!id) return () => {};
  let cancelled = false;
  let authUnsubscribe: (() => void) | undefined;
  let intervalId: number | undefined;
  let onRefs: ReturnType<typeof pathRef>[] = [];
  let registeredParentUid = "";
  let inFlightBeat: Promise<void> | null = null;
  const disconnectSetupPromises = new Map<string, Promise<void>>();
  authUnsubscribe = onAuthStateChanged(auth, (user) => {
    if (cancelled) return;
    if (!isEmailPasswordUser(user)) {
      if (intervalId !== undefined) {
        window.clearInterval(intervalId);
        intervalId = undefined;
      }
      return;
    }
    if (intervalId !== undefined) window.clearInterval(intervalId);
    const presenceRef = pathRef(id, "presence/online");
    const onlineRef = pathRef(id, "online");
    onRefs = [];
    const registerDisconnect = (heartbeatRef: ReturnType<typeof pathRef>) => {
      const key = heartbeatRef.toString();
      if (!onRefs.some((existingRef) => existingRef.toString() === key)) {
        onRefs.push(heartbeatRef);
      }
      if (disconnectSetupPromises.has(key)) return;
      const setup = onDisconnect(heartbeatRef).set(false).catch((error) => {
        console.error("RTDB disconnect setup failed:", error);
        disconnectSetupPromises.delete(key);
        throw error;
      });
      disconnectSetupPromises.set(key, setup);
    };
    registerDisconnect(presenceRef);
    registerDisconnect(onlineRef);
    const beat = async () => {
      if (cancelled) return;
      const now = Date.now();
      try {
        registerDisconnect(pathRef(id, "presence/online"));
        registerDisconnect(pathRef(id, "online"));
        const deviceSnap = await get(pathRef(id));
        if (cancelled) return;
        const rawParentUid = deviceSnap.child("parentUid").val();
        const parentUid =
          typeof rawParentUid === "string" && rawParentUid ? rawParentUid : null;
        if (registeredParentUid && registeredParentUid !== parentUid) {
          const staleParentPath = `parents/${registeredParentUid}/children/${id}`;
          const staleRefs = [
            ref(db, `${staleParentPath}/presence/online`),
            ref(db, `${staleParentPath}/online`),
          ];
          await Promise.all(staleRefs.map(async (heartbeatRef) => {
            const key = heartbeatRef.toString();
            const setup = disconnectSetupPromises.get(key);
            if (setup) await setup;
            await onDisconnect(heartbeatRef).cancel();
            disconnectSetupPromises.delete(key);
          }));
          const stalePaths = new Set(staleRefs.map((heartbeatRef) => heartbeatRef.toString()));
          onRefs = onRefs.filter((heartbeatRef) => !stalePaths.has(heartbeatRef.toString()));
          registeredParentUid = "";
        }
        let childRef: ReturnType<typeof ref> | undefined;
        if (parentUid) {
          childRef = ref(db, `parents/${parentUid}/children/${id}`);
        }
        if (childRef && registeredParentUid !== parentUid) {
          const childPresenceRef = ref(db, `parents/${parentUid}/children/${id}/presence/online`);
          const childOnlineRef = ref(db, `parents/${parentUid}/children/${id}/online`);
          registerDisconnect(childPresenceRef);
          registerDisconnect(childOnlineRef);
        }
        await Promise.all(disconnectSetupPromises.values());
        if (cancelled) return;
        if (childRef && parentUid) registeredParentUid = parentUid;

        const heartbeat = {
          online: true,
          isOnline: true,
          ts: now,
          lastHeartbeat: now,
          lastSeen: now,
          presence: { online: true, heartbeatAt: now, lastSeen: now },
        };
        const updates: Record<string, unknown> = {};
        Object.entries(heartbeat).forEach(([key, value]) => {
          updates[`devices/${id}/${key}`] = value;
          if (childRef) {
            updates[`parents/${parentUid}/children/${id}/${key}`] = value;
          }
        });
        await update(ref(db), updates);
      } catch (error) {
        console.error("RTDB heartbeat failed:", error);
      }
    };
    const runBeat = () => {
      if (cancelled || inFlightBeat) return;
      inFlightBeat = beat().finally(() => {
        inFlightBeat = null;
      });
    };
    runBeat();
    intervalId = window.setInterval(runBeat, 20000);
  }, (error) => console.error("Firebase authentication failed before heartbeat:", error));
  return async () => {
    if (cancelled) {
      await inFlightBeat;
      return;
    }
    cancelled = true;
    authUnsubscribe?.();
    if (intervalId !== undefined) window.clearInterval(intervalId);
    await inFlightBeat;
    await Promise.all([...disconnectSetupPromises.values()].map((setup) =>
      setup.catch((error) => {
        console.error("RTDB disconnect setup failed during cleanup:", error);
      })
    ));
    if (auth.currentUser) {
      await Promise.all(onRefs.map((heartbeatRef) =>
        onDisconnect(heartbeatRef).cancel().catch((error) => {
          console.error("RTDB disconnect cleanup failed:", error);
        })
      ));
    }
    onRefs = [];
  };
};

// ---------------- GENERIC PUSH & WATCH ----------------
export const pushData = (
  code: string,
  sub: string,
  data: any,
  isCancelled: () => boolean = () => false
) => {
  const c = norm(code);
  if (!c || isCancelled()) return Promise.resolve();
  return ensureAuthenticatedUser().then(() => {
    if (isCancelled()) return;
    return update(pathRef(c, sub), { ...clean(data), ts: Date.now() });
  });
};

export const watchData = (code: string, sub: string, cb: (val: any) => void) => {
  const c = norm(code);
  if (!c) return () => {};
  let cancelled = false;
  let unsubscribe: (() => void) | undefined;
  const unsubscribeAuth = onAuthStateChanged(auth, (user) => {
    if (cancelled) return;
    unsubscribe?.();
    unsubscribe = undefined;
    if (isEmailPasswordUser(user)) {
      unsubscribe = onValue(pathRef(c, sub), (snap) => cb(snap.val() ?? null));
    }
  }, (error) => console.error("Firebase authentication failed before RTDB subscription:", error));
  return () => {
    cancelled = true;
    unsubscribeAuth();
    unsubscribe?.();
  };
};

const timestampMillis = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export const isDeviceLive = (dev: any, maxAgeMs = 75000) => {
  if (!dev || (dev.online ?? dev.presence?.online) !== true) return false;
  const heartbeatAt = [
    dev.lastHeartbeat,
    dev.presence?.heartbeatAt,
    dev.ts,
    dev.presence?.lastSeen,
    dev.lastSeen,
    dev.timestamp,
  ]
    .map(timestampMillis)
    .filter((timestamp): timestamp is number => timestamp !== null)
    .reduce<number | null>((latest, timestamp) => latest === null ? timestamp : Math.max(latest, timestamp), null);
  if (heartbeatAt === null) return false;
  const age = Date.now() - heartbeatAt;
  return age >= -5000 && age <= maxAgeMs;
};

// ---------------- REMOTE COMMANDS ----------------
const wakeCommandNames = new Set([
  "startstream", "stopstream", "startcamera", "stopcamera", "switchcamera",
  "cameraon", "cameraoff", "opencamera", "closecamera",
  "startaudio", "stopaudio", "startaudiostream", "stopaudiostream",
  "startmic", "stopmic", "audioon", "audiooff", "micon", "micoff",
  "startscreenshare", "stopscreenshare", "startscreen", "stopscreen",
  "startmirror", "stopmirror", "synclocation", "getlocation",
  "startlocation", "stoplocation",
]);

const normalizeWakeCommand = (command: string) =>
  command.trim().toLowerCase().replace(/[\s_-]/g, "");

const isWakeCommand = (command: string) =>
  wakeCommandNames.has(normalizeWakeCommand(command));

const isStopWakeCommand = (command: string) =>
  normalizeWakeCommand(command).startsWith("stop");

const isWakeConflictError = (error: unknown) => {
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    message.includes("409") ||
    message.includes("conflict") ||
    message.includes("no matching, current pending command")
  );
};

const wakeConflictLogTimes = new Map<string, number>();

const wakeChildDevice = async (deviceId: string, command: string, commandId: string) => {
  const rawUrl = import.meta.env.VITE_WAKE_API_URL?.trim();
  if (!rawUrl) {
    throw new Error("VITE_WAKE_API_URL must be configured to wake child devices.");
  }
  const baseUrl = rawUrl.replace(/\/+$/, "").replace(/\/wake$/i, "");
  const wakeUrl = `${baseUrl}/wake`;

  const user = await ensureAuthenticatedUser();
  const idToken = await user.getIdToken();
  const response = await fetch(wakeUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ deviceId, command, commandId }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || typeof result?.name !== "string" || !result.name) {
    const message = typeof result?.error === "string" ? result.error : `HTTP ${response.status}`;
    throw new Error(`Child wake request failed: ${message}`);
  }
};

export const sendCmd = async (
  code: string,
  cmd: string,
  extra: Record<string, any> = {},
  isCancelled: () => boolean = () => false
) => {
  const deviceId = norm(code);
  if (!deviceId || isCancelled()) return;
  const commandId = String(extra.commandId || extra.id || `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
  const { skipWake = false, ...restExtra } = extra;
  const payload = {
    id: commandId,
    commandId,
    ack: false,
    acknowledged: false,
    status: "pending",
    error: null,
    lastError: null,
    ...restExtra,
    cmd,
    command: cmd,
    parentUid: restExtra.parentUid ?? auth.currentUser?.uid ?? null,
    deviceId,
  };
  const wakeCommand = String(restExtra.command ?? cmd);
  await pushData(deviceId, "control", payload, isCancelled);
  const isStopStreamCommand = normalizeWakeCommand(wakeCommand) === "stopstream";
  if (!skipWake && isWakeCommand(wakeCommand) &&
      (!isStopWakeCommand(wakeCommand) || isStopStreamCommand)) {
    try {
      await wakeChildDevice(deviceId, wakeCommand, commandId);
    } catch (error) {
      if (isWakeConflictError(error)) {
        const now = Date.now();
        const previousLogAt = wakeConflictLogTimes.get(deviceId) || 0;
        if (now - previousLogAt >= 15_000) {
          console.warn("Wake 409 conflict; command already pending/active in RTDB:", commandId);
          wakeConflictLogTimes.set(deviceId, now);
        }
        return;
      }
      throw error;
    }
  }
};

export const watchCmd = (code: string, cb: (cmd: any) => void | Promise<void>) => {
  let lastId = "";
  return watchData(code, "control", (c) => {
    if (!c?.cmd || c.ack !== false) return;
    const id = String(c.id || c.ts || `${c.cmd}_${c.requestedAt ?? "default"}`);
    if (id !== lastId) {
      lastId = id;
      void Promise.resolve(cb(c)).catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error("[KidGuard] Remote command failed:", message);
        try {
          await runTransaction(pathRef(code, "control"), (current) => {
            if (!current ||
                String(current.commandId || current.id || "").trim() !== id ||
                current.ack === true || current.acknowledged === true) {
              return;
            }
            return {
              ...current,
              ack: true,
              acknowledged: true,
              status: "failed",
              error: message,
              lastError: message,
              ackAt: Date.now(),
            };
          });
        } catch (ackError) {
          console.error("[KidGuard] Failed to acknowledge the failed remote command:", ackError);
        }
      });
    }
  });
};

export const ackCmd = async (
  code: string,
  isCancelled: () => boolean = () => false,
  metadata: StreamWriteMetadata = {}
) => {
  if (isCancelled()) return;
  await ensureAuthenticatedUser();
  if (isCancelled()) return;
  return update(pathRef(code, "control"), {
    ack: true,
    acknowledged: true,
    status: "completed",
    error: null,
    lastError: null,
    ackAt: Date.now(),
    ...streamMetadata(code, metadata),
  });
};

// ---------------- WEBRTC SIGNALING ----------------
export const startStreamNode = async (
  code: string,
  mode: StreamMode,
  isCancelled: () => boolean = () => false,
  metadata: StreamWriteMetadata = {}
) => {
  if (isCancelled()) return;
  await ensureAuthenticatedUser();
  if (isCancelled()) return;
  const now = Date.now();
  return update(pathRef(code, streamChannel(mode)), {
    mode,
    status: "active",
    startedAt: now,
    updatedAt: now,
    offer: null,
    answer: null,
    childCandidates: null,
    parentCandidates: null,
    ...streamMetadata(code, metadata),
  });
};

export const updateStreamStatus = async (
  code: string,
  mode: StreamMode,
  status: "active" | "stopped" | "error",
  metadata: StreamWriteMetadata = {}
) => {
  await ensureAuthenticatedUser();
  return update(pathRef(code, streamChannel(mode)), {
    status,
    updatedAt: Date.now(),
    ...streamMetadata(code, metadata),
  });
};

let iceSlotCounter = 0;

export const sendSDP = async (
  code: string,
  mode: StreamMode,
  type: "offer" | "answer",
  sdp: RTCSessionDescriptionInit,
  isCancelled: () => boolean = () => false,
  metadata: StreamWriteMetadata = {}
) => {
  if (isCancelled()) return;
  if (
    !sdp ||
    sdp.type !== type ||
    typeof sdp.sdp !== "string" ||
    !sdp.sdp.trim()
  ) {
    throw new Error(`Cannot write an empty or mismatched WebRTC ${type}.`);
  }
  await ensureAuthenticatedUser();
  if (isCancelled()) return;
  return set(pathRef(code, `${streamChannel(mode)}/${type}`), clean({
    type: sdp.type,
    sdp: sdp.sdp,
    stage: type === "offer" ? -1 : 1,
    updatedAt: Date.now(),
    ...streamMetadata(code, metadata),
  }));
};

export const watchSDP = (
  code: string,
  mode: StreamMode,
  type: "offer" | "answer",
  cb: (sdp: RTCSessionDescriptionInit) => void
) =>
  watchData(code, `${streamChannel(mode)}/${type}`, (val) => {
    if (val?.sdp && val?.type) cb(val);
  });

export const addIce = (
  code: string,
  mode: StreamMode,
  side: "childCandidates" | "parentCandidates",
  candidate: RTCIceCandidateInit,
  isCancelled: () => boolean = () => false,
  metadata: StreamWriteMetadata = {}
) => {
  const c = norm(code);
  if (!c || !candidate || isCancelled()) return Promise.resolve();
  const raw = typeof (candidate as any).toJSON === "function" ? (candidate as any).toJSON() : candidate;
  const slotIndex = (iceSlotCounter++) % 32;
  return ensureAuthenticatedUser().then(() => {
    if (isCancelled()) return;
    return set(pathRef(c, `${streamChannel(mode)}/${side}/candidate_${slotIndex}`), clean({
      ...raw,
      stage: 0,
      updatedAt: Date.now(),
      ...streamMetadata(c, metadata),
    }));
  });
};

export const watchIce = (
  code: string,
  mode: StreamMode,
  side: "childCandidates" | "parentCandidates",
  cb: (candidate: RTCIceCandidateInit) => void
) => {
  const c = norm(code);
  if (!c) return () => {};
  const seenCandidates = new Map<string, string>();
  return watchData(code, `${streamChannel(mode)}/${side}`, (value) => {
    if (!value || typeof value !== "object") return;

    Object.entries(value).forEach(([slot, candidate]) => {
      if (!candidate || typeof candidate !== "object") return;
      const iceCandidate = candidate as RTCIceCandidateInit & { sdpMLineIndex?: number | null };
      const candidateValue = String(iceCandidate.candidate ?? "");
      const sdpMid = String(iceCandidate.sdpMid ?? "");
      const sdpMLineIndex = iceCandidate.sdpMLineIndex ?? "";
      const fingerprint = `${candidateValue}|${sdpMid}|${String(sdpMLineIndex)}`;

      if (!candidateValue || seenCandidates.get(slot) === fingerprint) return;
      seenCandidates.set(slot, fingerprint);
      cb(iceCandidate);
    });
  });
};

export const stopStreamNode = async (
  code: string,
  mode: StreamMode = "camera",
  isCancelled: () => boolean = () => false,
  metadata: StreamWriteMetadata = {}
) => {
  if (isCancelled()) return;
  await ensureAuthenticatedUser();
  if (isCancelled()) return;
  return update(pathRef(code, streamChannel(mode)), {
    status: "stopped",
    updatedAt: Date.now(),
    offer: null,
    answer: null,
    childCandidates: null,
    parentCandidates: null,
    ...streamMetadata(code, metadata),
  });
};
