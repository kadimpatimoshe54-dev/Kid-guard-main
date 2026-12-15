import { sendEmailVerification } from "firebase/auth";
import { ref, set, update, onValue, get, remove, runTransaction } from "firebase/database";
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

export const bindChildUid = async (code: string, childUid: string) => {
  const user = await ensureAuthenticatedUser();
  if (childUid !== user.uid) throw new Error("Child UID must match the authenticated user.");
  const binding = await runTransaction(pathRef(code, "childUid"), (existingUid) => {
    if (existingUid == null || existingUid === childUid) return childUid;
    return;
  }, { applyLocally: false });
  if (!binding.committed || binding.snapshot.val() !== childUid) {
    throw new Error("This device is already bound to another child account.");
  }
};

const toList = (v: any) => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []);

const makeCode = () => {
  const chars = "0123456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  return `FG-${Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join("")}`;
};

const childDeviceIdentityUpdates = (
  code: string,
  deviceId: string,
  childUid: string,
  modelName: string
) => ({
  [`devices/${code}/deviceId`]: deviceId,
  [`devices/${code}/childId`]: deviceId,
  [`devices/${code}/childUid`]: childUid,
  [`devices/${code}/pairingCode`]: code,
  [`devices/${code}/deviceModelName`]: modelName,
  [`devices/${deviceId}/deviceId`]: deviceId,
  [`devices/${deviceId}/childId`]: deviceId,
  [`devices/${deviceId}/childUid`]: childUid,
  [`devices/${deviceId}/pairingCode`]: code,
  [`devices/${deviceId}/deviceModelName`]: modelName,
});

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
) => {
  const user = await ensureAuthenticatedUser();
  if (uid !== user.uid) throw new Error("Child UID must match the authenticated user.");
  const stableDeviceId = norm(deviceId);
  const pairingCodeRef = ref(db, `user_pairing_codes/${uid}`);
  const savedCodeSnap = await get(pairingCodeRef);
  let code: string;

  if (savedCodeSnap.exists()) {
    const savedCode = savedCodeSnap.val();
    if (typeof savedCode !== "string" || !/^FG-[A-Z0-9]{6}$/i.test(savedCode)) {
      throw new Error("The account's saved pairing code is invalid and cannot be replaced.");
    }
    code = savedCode;
  } else {
    const newCode = makeCode();
    try {
      await update(ref(db), {
        [`user_pairing_codes/${uid}`]: newCode,
        ...childDeviceIdentityUpdates(newCode, stableDeviceId, user.uid, modelName),
      });
      code = newCode;
    } catch (error) {
      const concurrentCode = (await get(pairingCodeRef)).val();
      if (typeof concurrentCode !== "string" || !/^FG-[A-Z0-9]{6}$/i.test(concurrentCode)) {
        throw error;
      }
      code = concurrentCode;
    }
  }

  localStorage.setItem(`kidguard_locked_pairing_code_${uid}`, code);
  await bindChildUid(code, user.uid);
  await ensureStableDeviceRecord(code, stableDeviceId, user.uid, modelName);
  return code;
};

const ensureStableDeviceRecord = async (
  code: string,
  deviceId: string,
  childUid: string,
  modelName: string
) => {
  await bindChildUid(code, childUid);
  await update(
    ref(db),
    childDeviceIdentityUpdates(code, deviceId, childUid, modelName)
  );
};

export const searchAndVerifyChildDevice = async (code: string): Promise<DeviceVerificationResult> => {
  await ensureAuthenticatedUser();
  const c = norm(code);
  if (!c || c.length < 4) {
    throw new Error("Please enter a valid binding code (e.g. FG-ABCDEF).");
  }
  const pendingSnap = await get(ref(db, `pending_binds/${c}`));
  const foundPending = pendingSnap.exists() ? pendingSnap.val() : null;
  const deviceSnap = !foundPending ? await get(pathRef(c)) : null;
  const foundData = foundPending || (deviceSnap?.exists() ? deviceSnap.val() : null);
  const foundPath = foundPending ? `pending_binds/${c}` : `devices/${c}`;

  return {
    code: c,
    existsInRTDB: Boolean(foundData),
    rtdbPath: `/${foundPath}`,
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
  const existing = (await claimCode(c, parentUid)) || {};
  const deviceIdValue = existing.deviceId;
  if (typeof deviceIdValue !== "string" || !deviceIdValue.trim()) {
    throw new Error("This pairing code is not linked to a child device ID. Reopen the child app and refresh its pairing code.");
  }
  const deviceId = norm(deviceIdValue);
  const childId = deviceId;
  const deviceModelName = customModelName?.trim() || existing.deviceModelName || `Device ${c}`;
  const now = Date.now();
  const [legacySnap, stableSnap, childSnap] = await Promise.all([
    get(pathRef(c)),
    get(pathRef(deviceId)),
    get(ref(db, `parents/${parentUid}/children/${deviceId}`)),
  ]);
  const childUid = existing.childUid || stableSnap.val()?.childUid || childSnap.val()?.childUid;
  if (typeof childUid !== "string" || !childUid.trim()) {
    throw new Error("The child account UID is missing for this pairing code. Reopen the child app and refresh its pairing code.");
  }
  for (const [recordName, record] of [
    ["device code", legacySnap.val()],
    ["stable device", stableSnap.val()],
    ["parent child", childSnap.val()],
  ] as const) {
    if (record?.parentUid != null && record.parentUid !== parentUid) {
      throw new Error(`The ${recordName} is already linked to another parent account. Unlink it there or use a new pairing code.`);
    }
    if (record?.childUid != null && record.childUid !== childUid) {
      throw new Error(`The ${recordName} is already bound to another child account. Use the child account that created this pairing code.`);
    }
  }
  const mergedDeviceRecord = {
    ...(legacySnap.val() || {}),
    ...(stableSnap.val() || {}),
    ...(childSnap.val() || {}),
    childId,
    deviceId,
    childUid,
    parentUid,
    pairingCode: c,
    deviceModelName,
    status: "paired",
    isPaired: true,
  };
  const online = isDeviceLive(mergedDeviceRecord);
  const heartbeatAt =
    mergedDeviceRecord.lastHeartbeat ??
    mergedDeviceRecord.presence?.heartbeatAt ??
    0;
  const deviceRecord = {
    ...mergedDeviceRecord,
    online,
    isOnline: online,
    lastSeen: mergedDeviceRecord.lastSeen ?? now,
    presence: {
      ...(mergedDeviceRecord.presence || {}),
      online,
      heartbeatAt,
      lastSeen: mergedDeviceRecord.presence?.lastSeen ?? mergedDeviceRecord.lastSeen ?? now,
    },
    ts: mergedDeviceRecord.ts ?? now,
  };
  const sanitizedDeviceRecord = sanitizeForRTDB(deviceRecord);
  await update(ref(db), {
    [`parents/${parentUid}/children/${deviceId}`]: sanitizedDeviceRecord,
    [`devices/${deviceId}`]: sanitizedDeviceRecord,
  });
  await set(ref(db, `devices/${c}`), sanitizedDeviceRecord);
  return deviceRecord as any;
};

export const deleteChildDevice = async (
  codeOrId: string,
  childId?: string,
  parentUid?: string
) => {
  const user = await ensureAuthenticatedUser();
  const requestedId = norm(codeOrId);
  const requestedCode = /^FG-[A-Z0-9]{6}$/i.test(requestedId) ? requestedId : "";
  const uid = parentUid || getSavedUid();
  if (!uid) return false;
  if (uid !== user.uid) throw new Error("Parent UID must match the authenticated user.");

  const childrenSnap = await get(ref(db, `parents/${uid}/children`));
  const children = (childrenSnap.val() || {}) as Record<string, any>;
  const matchingChild = Object.entries(children).find(([key, value]) =>
    key === childId ||
    key === requestedId ||
    norm(value?.deviceId || "") === requestedId ||
    norm(value?.pairingCode || "") === requestedId
  );
  const matchedCode = matchingChild?.[1]?.pairingCode;
  const c =
    typeof matchedCode === "string" && /^FG-[A-Z0-9]{6}$/i.test(matchedCode)
      ? norm(matchedCode)
      : requestedCode;
  const codeDeviceSnap = c ? await get(pathRef(c)) : null;
  const codeDevice = codeDeviceSnap?.val();
  const deviceId =
    childId ||
    matchingChild?.[0] ||
    (/^DEV_/.test(requestedId) ? requestedId : "") ||
    norm(codeDevice?.deviceId || "");
  const updates: Record<string, null | string | boolean> = {};

  if (deviceId) {
    updates[`parents/${uid}/children/${deviceId}`] = null;
    updates[`devices/${deviceId}/parentUid`] = null;
    updates[`devices/${deviceId}/status`] = "unpaired";
    updates[`devices/${deviceId}/isPaired`] = false;
  }
  if (c) {
    updates[`devices/${c}/parentUid`] = null;
    updates[`devices/${c}/status`] = "unpaired";
    updates[`devices/${c}/isPaired`] = false;
    updates[`pairings/${c}`] = null;
  }

  if (Object.keys(updates).length) await update(ref(db), updates);
  return true;
};

export const handleResetConsoleData = async (parentUid: string) => {
  const user = await ensureAuthenticatedUser();
  if (parentUid !== user.uid) throw new Error("Parent UID must match the authenticated user.");
  const childrenSnap = await get(ref(db, `parents/${parentUid}/children`));
  const children = (childrenSnap.val() || {}) as Record<string, any>;
  const updates: Record<string, null | string | boolean> = {};

  for (const [key, device] of Object.entries(children)) {
    const deviceId = norm(device?.deviceId || key);
    const code = norm(device?.pairingCode || "");
    updates[`parents/${parentUid}/children/${key}`] = null;
    updates[`devices/${deviceId}/parentUid`] = null;
    updates[`devices/${deviceId}/status`] = "unpaired";
    updates[`devices/${deviceId}/isPaired`] = false;
    if (code) {
      updates[`devices/${code}/parentUid`] = null;
      updates[`devices/${code}/status`] = "unpaired";
      updates[`devices/${code}/isPaired`] = false;
      updates[`pairings/${code}`] = null;
    }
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
            };
            const pairingCode = norm(migrated.pairingCode || "");
            const updates: Record<string, unknown> = {
              [`parents/${parentUid}/children/${deviceId}`]: migrated,
              [`parents/${parentUid}/children/${key}`]: null,
              [`devices/${deviceId}`]: migrated,
            };
            if (pairingCode) {
              updates[`devices/${pairingCode}`] = migrated;
            }
            return update(ref(db), updates);
          }).catch((error) => {
            console.error("Child device record migration failed:", error);
          }).finally(() => migratingKeys.delete(key));
        });

        cb(entries.map(([key, device]) => {
          const deviceId = norm(device?.deviceId || device?.pairingCode || key);
          const record = { ...device, childId: deviceId, deviceId };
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


