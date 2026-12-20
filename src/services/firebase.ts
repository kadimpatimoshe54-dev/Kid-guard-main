import { sendEmailVerification } from "firebase/auth";
import {
  ref,
  set,
  update,
  onValue,
  get,
  remove,
  runTransaction,
  query,
  orderByChild,
  equalTo,
} from "firebase/database";
import firebaseConfig from "../../firebase-applet-config.json";
import {
  auth,
  db,
  ensureAuthenticatedUser,
  isEmailPasswordUser,
  waitForAuthInitialization,
  onAuthStateChanged,
  norm,
  pathRef,
  signInWithEmail,
  signUpWithEmail,
  signOut,
  claimCode,
  startHeartbeat,
  pushData,
  watchData,
  isDeviceLive,
  sendCmd,
  watchCmd,
  ackCmd,
  startStreamNode,
  updateStreamStatus,
  sendSDP,
  watchSDP,
  addIce,
  watchIce,
  stopStreamNode,
  type StreamMode,
} from "./rtdb";

export {
  auth,
  db,
  ensureAuthenticatedUser,
  isEmailPasswordUser,
  waitForAuthInitialization,
  onAuthStateChanged,
  sendEmailVerification,
  norm,
  pathRef,
  signInWithEmail,
  signUpWithEmail,
  signOut,
  claimCode,
  startHeartbeat,
  pushData,
  watchData,
  isDeviceLive,
  sendCmd,
  watchCmd,
  ackCmd,
  startStreamNode,
  updateStreamStatus,
  sendSDP,
  watchSDP,
  addIce,
  watchIce,
  stopStreamNode,
  type StreamMode,
};
export { detectDeviceName, syncDeviceName } from "./deviceName";

export const database = db;

export interface ChildSessionTeardownOptions {
  markOfflineInRtdb: boolean;
  clearSession: boolean;
}

export class ChildPresenceUpdateError extends Error {
  constructor() {
    super("Child presence could not be marked offline before sign-out.");
    this.name = "ChildPresenceUpdateError";
  }
}

interface ChildPresenceContext {
  deviceId: string;
  parentUid?: string;
}

const childSessionCleanups = new Set<
  (options: ChildSessionTeardownOptions) => void | Promise<void>
>();
let childPresenceContext: ChildPresenceContext | null = null;
let childTeardownPromise: Promise<void> | null = null;

export const registerChildSessionCleanup = (
  cleanup: (options: ChildSessionTeardownOptions) => void | Promise<void>
) => {
  childSessionCleanups.add(cleanup);
  return () => {
    childSessionCleanups.delete(cleanup);
  };
};

export const setChildPresenceContext = (context: ChildPresenceContext | null) => {
  childPresenceContext = context;
};

export const stopAllChildMonitoringAndStreams = (
  options: ChildSessionTeardownOptions
): Promise<void> => {
  if (childTeardownPromise) return childTeardownPromise;

  const context = childPresenceContext;
  const cleanups = Array.from(childSessionCleanups);
  childSessionCleanups.clear();
  childPresenceContext = null;
  const cleanupTasks = cleanups.map((cleanup) => {
    try {
      return Promise.resolve(cleanup(options));
    } catch (error) {
      return Promise.reject(error);
    }
  });

  childTeardownPromise = (async () => {
    if (options.clearSession && typeof localStorage !== "undefined") {
      localStorage.removeItem("kidguard_user");
    }

    const cleanupResults = await Promise.allSettled(cleanupTasks);
    const cleanupFailure = cleanupResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected"
    );

    let presenceFailure: unknown;
    const teardownUser = auth.currentUser;
    if (options.markOfflineInRtdb && context?.deviceId && isEmailPasswordUser(teardownUser)) {
      const deviceId = norm(context.deviceId);
      try {
        const deviceSnap = await get(pathRef(deviceId));
        if (isEmailPasswordUser(auth.currentUser) && auth.currentUser.uid === teardownUser.uid) {
          const device = deviceSnap.val() || {};
          const lastHeartbeat =
            device.lastHeartbeat ?? device.presence?.heartbeatAt ?? 0;
          const now = Date.now();
          const updates: Record<string, unknown> = {
            [`devices/${deviceId}/online`]: false,
            [`devices/${deviceId}/isOnline`]: false,
            [`devices/${deviceId}/lastSeen`]: now,
            [`devices/${deviceId}/presence/online`]: false,
            [`devices/${deviceId}/presence/lastSeen`]: now,
            [`devices/${deviceId}/presence/heartbeatAt`]: lastHeartbeat,
          };
          const parentUid = context.parentUid || device.parentUid;
          if (typeof parentUid === "string" && parentUid) {
            updates[`parents/${parentUid}/children/${deviceId}/online`] = false;
            updates[`parents/${parentUid}/children/${deviceId}/isOnline`] = false;
            updates[`parents/${parentUid}/children/${deviceId}/lastSeen`] = now;
            updates[`parents/${parentUid}/children/${deviceId}/presence/online`] = false;
            updates[`parents/${parentUid}/children/${deviceId}/presence/lastSeen`] = now;
            updates[`parents/${parentUid}/children/${deviceId}/presence/heartbeatAt`] = lastHeartbeat;
          }
          await update(ref(db), updates);
        } else {
          throw new Error("Firebase user changed during child sign-out cleanup.");
        }
      } catch (error) {
        console.error("Child presence could not be marked offline before sign-out:", error);
        presenceFailure = error;
      }
    }

    cleanupResults.forEach((result) => {
      if (result.status === "rejected") {
        console.error("Child session teardown failed:", result.reason);
      }
    });
    if (presenceFailure) {
      childPresenceContext = context;
      throw new ChildPresenceUpdateError();
    }
    if (cleanupFailure) throw cleanupFailure.reason;
  })().finally(() => {
    childTeardownPromise = null;
  });

  return childTeardownPromise;
};

export const getNativeStreamingCredentials = async () => {
  const user = await ensureAuthenticatedUser();
  const serializedUser: unknown = user.toJSON();
  if (!serializedUser || typeof serializedUser !== "object") {
    throw new Error("Firebase did not provide native streaming credentials.");
  }
  const tokenManager = (serializedUser as Record<string, unknown>).stsTokenManager;
  if (!tokenManager || typeof tokenManager !== "object") {
    throw new Error("Firebase refresh credentials are unavailable for native streaming.");
  }
  const refreshToken = (tokenManager as Record<string, unknown>).refreshToken;
  if (typeof refreshToken !== "string" || !refreshToken) {
    throw new Error("Firebase refresh credentials are unavailable for native streaming.");
  }
  const idToken = await user.getIdToken();
  if (!idToken) throw new Error("Firebase ID token is unavailable for native streaming.");
  const databaseURL = db.app.options.databaseURL;
  if (!databaseURL) throw new Error("Firebase Realtime Database URL is unavailable for native streaming.");
  if (!firebaseConfig.apiKey) throw new Error("Firebase API key is unavailable for native streaming.");

  return {
    uid: user.uid,
    idToken,
    refreshToken,
    apiKey: firebaseConfig.apiKey,
    databaseURL,
  };
};

export const sanitizeForRTDB = (data: any) =>
  JSON.parse(JSON.stringify(data ?? {}, (_, v) => (typeof v === "number" && !Number.isFinite(v) ? 0 : v)));

const subscribeAfterAuthentication = (subscribe: () => () => void) => {
  let cancelled = false;
  let unsubscribe: (() => void) | undefined;
  let unsubscribeAuth: (() => void) | undefined;
  unsubscribeAuth = onAuthStateChanged(auth, (user) => {
    if (cancelled) return;
    unsubscribe?.();
    unsubscribe = undefined;
    if (isEmailPasswordUser(user)) {
      unsubscribe = subscribe();
    }
  }, (error) => {
    console.error("Firebase authentication failed before RTDB subscription:", error);
  });
  const unregisterCleanup = registerChildSessionCleanup(() => {
    cancelled = true;
    unsubscribeAuth?.();
    unsubscribe?.();
    unsubscribe = undefined;
  });
  return () => {
    cancelled = true;
    unsubscribeAuth?.();
    unsubscribe?.();
    unsubscribe = undefined;
    unregisterCleanup();
  };
};

const toList = (v: any) => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []);

const makeCode = () => {
  const chars = "0123456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const limit = Math.floor(256 / chars.length) * chars.length;
  const digits: string[] = [];
  while (digits.length < 6) {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte < limit) digits.push(chars[byte % chars.length]);
      if (digits.length === 6) break;
    }
  }
  return `FG-${digits.join("")}`;
};

const getSavedUid = (): string | undefined => {
  if (auth.currentUser?.uid) return auth.currentUser.uid;
  try {
    return JSON.parse(localStorage.getItem("kidguard_user") || "{}")?.uid;
  } catch {
    return undefined;
  }
};

export const saveParentSession = (user: { uid: string; email: string }) =>
  localStorage.setItem("kidguard_user", JSON.stringify(user));

export const sendRemoteCommand = (code: string, command: string, extra: Record<string, any> = {}) =>
  sendCmd(code, command, { command, requestedAt: Date.now(), ...extra });

// ---------------- CONSOLE HELPERS (BUILT ON ./rtdb) ----------------
export interface DeviceVerificationResult {
  code: string;
  existsInRTDB: boolean;
  rtdbPath: string;
  deviceModelName: string;
  status: "online" | "ready" | "pending" | "paired" | "synced";
  platform: string;
  batteryLevel: number;
  lastSeen?: string;
  verified: boolean;
  rawData?: any;
}

export const getOrCreateChildPairingCode = async (
  uid: string,
  deviceId: string,
  modelName = "Child Device"
): Promise<string | null> => {
  const user = await ensureAuthenticatedUser();
  if (uid !== user.uid) throw new Error("Child UID must match the authenticated user.");
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem(`kidguard_locked_pairing_code_${user.uid}`);
  }
  const stableDeviceId = norm(deviceId);
  const expectedDeviceId = `DEV_${user.uid.toUpperCase()}`;
  if (stableDeviceId !== expectedDeviceId) {
    throw new Error("Child device ID must be derived from the authenticated account UID.");
  }

  const stableRef = ref(db, `devices/${stableDeviceId}`);
  const stableRecord = (await get(stableRef)).val() || {};
  if (stableRecord.childUid && stableRecord.childUid !== user.uid) {
    throw new Error("This device ID is already bound to another child account.");
  }
  if (
    stableRecord.parentUid &&
    stableRecord.isPaired !== false &&
    stableRecord.status !== "unpaired"
  ) {
    const parentChildSnap = await get(
      ref(db, `parents/${stableRecord.parentUid}/children/${stableDeviceId}`)
    );
    if (parentChildSnap.exists()) {
      return null;
    }
  }

  const pendingQuery = query(
    ref(db, "pending_binds"),
    orderByChild("childUid"),
    equalTo(user.uid)
  );
  const pendingRecords = (await get(pendingQuery)).val() || {};
  const entries = Object.entries(pendingRecords) as [string, any][];

  const existing = entries.find(([code, record]) =>
    /^FG-[A-Z0-9]{6}$/.test(code) &&
    record?.pairingCode === code &&
    record?.deviceId === stableDeviceId &&
    record?.status === "pending_bind" &&
    !record?.parentUid
  );
  const code = existing?.[0] || makeCode();
  const now = Date.now();
  const updates: Record<string, unknown> = {
    [`user_pairing_codes/${user.uid}`]: code,
    [`devices/${stableDeviceId}/deviceId`]: stableDeviceId,
    [`devices/${stableDeviceId}/childId`]: stableDeviceId,
    [`devices/${stableDeviceId}/childUid`]: user.uid,
    [`devices/${stableDeviceId}/pairingCode`]: code,
    [`devices/${stableDeviceId}/deviceModelName`]: modelName,
    [`devices/${stableDeviceId}/status`]: "pending_bind",
    [`devices/${stableDeviceId}/isPaired`]: false,
  };
  for (const [staleCode, record] of entries) {
    if (
      staleCode !== code &&
      /^FG-[A-Z0-9]{6}$/.test(staleCode) &&
      record?.status === "pending_bind"
    ) {
      updates[`pending_binds/${staleCode}`] = null;
      updates[`pairings/${staleCode}`] = null;
      const legacyAlias = await get(ref(db, `devices/${staleCode}`));
      if (legacyAlias.val()?.childUid === user.uid) {
        updates[`devices/${staleCode}`] = null;
      }
    }
  }
  if (!existing) {
    updates[`pending_binds/${code}`] = {
      deviceId: stableDeviceId,
      childId: stableDeviceId,
      pairingCode: code,
      childUid: user.uid,
      deviceModelName: modelName,
      status: "pending_bind",
      createdAt: now,
    };
  }
  await update(ref(db), updates);
  return code;
};

export const searchAndVerifyChildDevice = async (code: string): Promise<DeviceVerificationResult> => {
  const user = await ensureAuthenticatedUser();
  const c = norm(code);
  if (!/^FG-[A-Z0-9]{6}$/.test(c)) {
    throw new Error("Please enter a valid binding code (e.g. FG-ABCDEF).");
  }
  const pendingSnap = await get(ref(db, `pending_binds/${c}`));
  const foundPending = pendingSnap.exists() ? pendingSnap.val() : null;
  const foundData =
    foundPending?.status === "pending_bind" ||
    (foundPending?.status === "paired" && foundPending?.parentUid === user.uid)
      ? foundPending
      : null;

  return {
    code: c,
    existsInRTDB: Boolean(foundData),
    rtdbPath: `/pending_binds/${c}`,
    deviceModelName: foundData?.deviceModelName || foundData?.modelName || `Device ${c}`,
    status: foundData?.status === "paired" || foundData?.status === "synced" ? "synced" : "ready",
    platform: foundData?.platform || "android",
    batteryLevel: foundData?.telemetry?.batteryLevel ?? foundData?.batteryLevel ?? 85,
    lastSeen: foundData?.lastSeen ? String(foundData.lastSeen) : new Date().toISOString(),
    verified: Boolean(foundData),
    rawData: foundData,
  };
};

export const pairChildDevice = async (parentUid: string, code: string, customModelName?: string) => {
  const user = await ensureAuthenticatedUser();
  if (parentUid !== user.uid) throw new Error("Parent UID must match the authenticated user.");
  const c = norm(code);
  if (!c) throw new Error("Invalid pairing code");
  const existing = await claimCode(c, parentUid);
  if (!existing) throw new Error("Invalid pairing code");
  const deviceIdValue = existing.deviceId;
  if (typeof deviceIdValue !== "string" || !deviceIdValue.trim()) {
    throw new Error("This pairing code is not linked to a child device ID. Reopen the child app and refresh its pairing code.");
  }
  const deviceId = norm(deviceIdValue);
  const childUid = existing.childUid;
  if (typeof childUid !== "string" || !childUid.trim() || deviceId !== `DEV_${childUid.toUpperCase()}`) {
    throw new Error("The pairing record does not contain a valid stable child device identity.");
  }
  const childId = deviceId;
  const storedModelName =
    typeof existing.deviceModelName === "string" ? existing.deviceModelName : "";
  const deviceModelName = customModelName?.trim() || storedModelName || `Device ${c}`;
  const now = Date.now();
  const deviceRecord = sanitizeForRTDB({
    childId,
    deviceId,
    childUid,
    parentUid,
    pairingCode: null,
    deviceModelName,
    status: "paired",
    isPaired: true,
    online: false,
    isOnline: false,
    lastSeen: now,
    presence: { online: false, heartbeatAt: 0, lastSeen: now },
    ts: now,
  });
  await update(ref(db), {
    [`parents/${parentUid}/children/${deviceId}`]: deviceRecord,
    [`devices/${deviceId}/deviceId`]: deviceId,
    [`devices/${deviceId}/childId`]: childId,
    [`devices/${deviceId}/childUid`]: childUid,
    [`devices/${deviceId}/parentUid`]: parentUid,
    [`devices/${deviceId}/pairingCode`]: null,
    [`devices/${deviceId}/deviceModelName`]: deviceModelName,
    [`devices/${deviceId}/status`]: "paired",
    [`devices/${deviceId}/isPaired`]: true,
    [`devices/${deviceId}/online`]: false,
    [`devices/${deviceId}/isOnline`]: false,
    [`devices/${deviceId}/lastSeen`]: now,
    [`devices/${deviceId}/presence`]: deviceRecord.presence,
    [`devices/${deviceId}/ts`]: now,
  });

  await Promise.all([
    remove(ref(db, `pairings/${c}`)).catch(() => {}),
    remove(ref(db, `devices/${c}`)).catch(() => {}),
    remove(ref(db, `user_pairing_codes/${childUid}`)).catch(() => {}),
    remove(ref(db, `devices/${deviceId}/pairingCode`)).catch(() => {}),
  ]);
  await remove(ref(db, `pending_binds/${c}`));

  return { ...deviceRecord, pairingCode: null } as any;
};

export const deleteChildDevice = async (
  codeOrId: string,
  childId?: string,
  parentUid?: string
) => {
  const user = await ensureAuthenticatedUser();
  const requestedId = norm(codeOrId);
  const uid = parentUid || getSavedUid();
  if (!uid) return false;
  if (uid !== user.uid) throw new Error("Parent UID must match the authenticated user.");

  const childrenSnap = await get(ref(db, `parents/${uid}/children`));
  const children = (childrenSnap.val() || {}) as Record<string, any>;
  const childStableId = norm(childId || "");
  const matchingChild = Object.entries(children).find(([key, value]) =>
    (childStableId && key === childStableId) ||
    key === requestedId ||
    norm(value?.deviceId || "") === requestedId ||
    (childStableId && norm(value?.deviceId || value?.childId || "") === childStableId)
  );
  const deviceId =
    matchingChild?.[0] ||
    (/^DEV_/.test(requestedId) ? requestedId : "") ||
    (/^DEV_/.test(norm(childId || "")) ? norm(childId || "") : "");
  if (!deviceId) return false;
  const updates: Record<string, null | string | boolean> = {};

  const pendingQueries = [
    query(ref(db, "pending_binds"), orderByChild("parentUid"), equalTo(uid)),
    query(ref(db, "pending_binds"), orderByChild("deviceId"), equalTo(norm(deviceId))),
  ];
  const pendingSnaps = await Promise.all(pendingQueries.map((pendingQuery) => get(pendingQuery)));
  for (const pendingSnap of pendingSnaps) {
    const pendingRecords = (pendingSnap.val() || {}) as Record<string, any>;
    for (const [code, record] of Object.entries(pendingRecords)) {
      if (norm(record?.deviceId || "") === norm(deviceId)) {
        updates[`pending_binds/${code}`] = null;
      }
    }
  }

  updates[`parents/${uid}/children/${deviceId}`] = null;
  updates[`devices/${deviceId}/parentUid`] = null;
  updates[`devices/${deviceId}/pairingCode`] = null;
  updates[`devices/${deviceId}/status`] = "unpaired";
  updates[`devices/${deviceId}/isPaired`] = false;

  if (Object.keys(updates).length) await update(ref(db), updates);
  return true;
};

export const handleResetConsoleData = async (parentUid: string) => {
  const user = await ensureAuthenticatedUser();
  if (parentUid !== user.uid) throw new Error("Parent UID must match the authenticated user.");
  const childrenSnap = await get(ref(db, `parents/${parentUid}/children`));
  const children = (childrenSnap.val() || {}) as Record<string, any>;
  const updates: Record<string, null | string | boolean> = {};

  const deviceIdsToClear = new Set(
    Object.entries(children).map(([key, device]) => norm(device?.deviceId || key))
  );
  const pendingQueries = [
    query(ref(db, "pending_binds"), orderByChild("parentUid"), equalTo(parentUid)),
    ...Array.from(deviceIdsToClear, (deviceId) =>
      query(ref(db, "pending_binds"), orderByChild("deviceId"), equalTo(deviceId))
    ),
  ];
  const pendingSnaps = await Promise.all(pendingQueries.map((pendingQuery) => get(pendingQuery)));
  for (const pendingSnap of pendingSnaps) {
    const pendingRecords = (pendingSnap.val() || {}) as Record<string, any>;
    for (const [code, record] of Object.entries(pendingRecords)) {
      const recDeviceId = norm(record?.deviceId || "");
      if (record?.parentUid === parentUid || deviceIdsToClear.has(recDeviceId)) {
        updates[`pending_binds/${code}`] = null;
      }
    }
  }

  for (const [key, device] of Object.entries(children)) {
    const deviceId = norm(device?.deviceId || key);
    updates[`parents/${parentUid}/children/${key}`] = null;
    updates[`devices/${deviceId}/parentUid`] = null;
    updates[`devices/${deviceId}/pairingCode`] = null;
    updates[`devices/${deviceId}/status`] = "unpaired";
    updates[`devices/${deviceId}/isPaired`] = false;
  }

  if (Object.keys(updates).length) await update(ref(db), updates);
};

export const subscribeToChildDevices = (
  parentUid: string,
  cb: (list: any[]) => void,
  onError?: (err: Error) => void
) =>
  subscribeAfterAuthentication(() => {
    const migratingKeys = new Set<string>();
    return onValue(
      ref(db, `parents/${parentUid}/children`),
      (snap) => {
        const val = snap.val();
        if (!val) {
          cb([]);
          return;
        }

        const entries = Object.entries(val) as [string, any][];
        entries.forEach(([key, device]) => {
          const deviceId = norm(device?.deviceId || "");
          if (!deviceId || key === deviceId || migratingKeys.has(key)) return;
          migratingKeys.add(key);
          void get(ref(db, `parents/${parentUid}/children/${deviceId}`)).then((stableSnap) => {
            const migrated = {
              ...device,
              ...(stableSnap.val() || {}),
              childId: deviceId,
              deviceId,
              parentUid,
              pairingCode: null,
            };
            const updates: Record<string, unknown> = {
              [`parents/${parentUid}/children/${deviceId}`]: migrated,
              [`parents/${parentUid}/children/${key}`]: null,
              [`devices/${deviceId}`]: migrated,
            };
            return update(ref(db), updates);
          }).catch((error) => {
            console.error("Child device record migration failed:", error);
          }).finally(() => migratingKeys.delete(key));
        });

        cb(entries.map(([key, device]) => {
          const deviceId = norm(device?.deviceId || device?.pairingCode || key);
          const record = { ...device, childId: deviceId, deviceId, pairingCode: deviceId };
          return { ...record, isOnline: isDeviceLive(record) };
        }));
      },
      onError
    );
  });

export const subscribeToChildDeviceTelemetry = (
  code: string,
  cb: (data: any) => void,
  onError?: (err: Error) => void
) => {
  const c = norm(code);
  if (!c) return () => {};
  return subscribeAfterAuthentication(() => onValue(
    pathRef(c),
    (snap) => {
      const v = snap.val();
      cb(v ? { ...v, pairingCode: c, isOnline: isDeviceLive(v) } : null);
    },
    onError
  ));
};

export const subscribeToChildLocation = (
  code: string,
  cb: (loc: any) => void,
  onError?: (err: Error) => void
) => {
  const c = norm(code);
  if (!c) return () => {};
  return subscribeAfterAuthentication(() => onValue(
    pathRef(c, "location"),
    (snap) => {
      const v = snap.val();
      if (!v || typeof v !== "object") {
        cb(null);
        return;
      }
      const lat = Number(v.latitude ?? v.lat);
      const lng = Number(v.longitude ?? v.lng ?? v.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        cb(null);
        return;
      }
      const acc = Math.round(Number(v.accuracy ?? v.acc) || 10);
      cb({
        ...v,
        latitude: lat,
        longitude: lng,
        lat,
        lng,
        lon: lng,
        accuracy: acc,
        acc,
        timestamp: v.timestamp || v.updatedAt || v.ts || Date.now(),
        address: v.address || `${lat.toFixed(5)}°, ${lng.toFixed(5)}°`,
      });
    },
    onError
  ));
};

export const subscribeToChildCallLogs = (
  code: string,
  cb: (logs: any[]) => void,
  onError?: (err: Error) => void
) => {
  const c = norm(code);
  if (!c) return () => {};
  return subscribeAfterAuthentication(() => onValue(pathRef(c, "callLogs"), (snap) => cb(toList(snap.val())), onError));
};

export const subscribeToChildAppUsage = (
  code: string,
  cb: (apps: any[]) => void,
  onError?: (err: Error) => void
) => {
  const c = norm(code);
  if (!c) return () => {};
  return subscribeAfterAuthentication(() => onValue(pathRef(c, "appUsage"), (snap) => cb(toList(snap.val())), onError));
};

export const subscribeToChildNotifications = (
  code: string,
  cb: (notifs: any[]) => void,
  onError?: (err: Error) => void
) => {
  const c = norm(code);
  if (!c) return () => {};
  return subscribeAfterAuthentication(() => onValue(pathRef(c, "notifications"), (snap) => cb(toList(snap.val())), onError));
};

export const updateChildLocation = async (code: string, location: Record<string, any>) => {
  await ensureAuthenticatedUser();
  const c = norm(code);
  return c
    ? set(pathRef(c, "location"), { ...sanitizeForRTDB(location), updatedAt: Date.now() })
    : Promise.resolve();
};

export const updateChildAppUsage = async (code: string, appUsage: any) => {
  await ensureAuthenticatedUser();
  const c = norm(code);
  return c ? set(pathRef(c, "appUsage"), sanitizeForRTDB(appUsage)) : Promise.resolve();
};

export const updateChildCallLogs = async (code: string, callLogs: any) => {
  await ensureAuthenticatedUser();
  const c = norm(code);
  return c ? set(pathRef(c, "callLogs"), sanitizeForRTDB(callLogs)) : Promise.resolve();
};

export const updateChildNotifications = async (code: string, notifications: any) => {
  await ensureAuthenticatedUser();
  const c = norm(code);
  return c ? set(pathRef(c, "notifications"), sanitizeForRTDB(notifications)) : Promise.resolve();
};

export const pushChildNotification = async (
  code: string,
  notif: {
    appName: string;
    packageName?: string;
    title: string;
    text?: string;
    body?: string;
    message?: string;
    category?: 'messaging' | 'social' | 'education' | 'game' | 'system';
    timestamp?: number;
  }
) => {
  await ensureAuthenticatedUser();
  const c = norm(code);
  if (!c) return;
  const now = notif.timestamp || Date.now();
  const id = `notif_${now}_${Math.random().toString(36).slice(2, 6)}`;
  await set(pathRef(c, `notifications/${id}`), sanitizeForRTDB({
    id,
    appName: notif.appName || 'System',
    packageName: notif.packageName || '',
    title: notif.title || '',
    text: notif.text ?? notif.body ?? notif.message ?? '',
    category: notif.category || 'system',
    timestamp: now,
  }));
};

export {
  pushAppUsageEntry,
  watchAppUsage,
  clearAppUsage,
  type AppUsageEntry,
  type AppUsageInput,
} from "./appUsagePipeline";


