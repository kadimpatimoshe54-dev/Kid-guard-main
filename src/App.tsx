import React, { useState, useEffect, useRef, useMemo, useCallback, Component, ErrorInfo, ReactNode } from 'react';
import { Capacitor } from '@capacitor/core';
import {
  Shield,
  Smartphone,
  ScreenShare,
  Video,
  Mic,
  Phone,
  Mail,
  Check,
  Radio,
  Wifi,
  Delete,
  ArrowRight,
  LogOut,
  Users,
  CheckCircle2,
  AlertCircle,
  Bell,
  Loader2,
  Search,
  Activity,
  SwitchCamera
} from 'lucide-react';
import {
  auth,
  database,
  ensureAuthenticatedUser,
  isEmailPasswordUser,
  norm,
  sanitizeForRTDB,
  startHeartbeat,
  pushData,
  watchCmd,
  ackCmd,
  stopStreamNode,
  subscribeToChildDevices,
  subscribeToChildDeviceTelemetry,
  saveParentSession,
  pairChildDevice,
  deleteChildDevice,
  handleResetConsoleData,
  signInWithEmail,
  signUpWithEmail,
  signOut as fbSignOut,
  onAuthStateChanged,
  registerChildSessionCleanup,
  setChildPresenceContext,
  ChildPresenceUpdateError,
  stopAllChildMonitoringAndStreams,
  getNativeStreamingCredentials,
  isDeviceLive,
  sendEmailVerification,
  detectDeviceName,
  syncDeviceName,
  getOrCreateChildPairingCode
} from './services/firebase';
import { getPeerConfiguration, startChildWebRTCSession, startChildScreenShareSession } from './services/webrtc';
import {
  NativeBackgroundSetupStatus,
  NativeProtectionControlState,
  NativeScreenCapture,
} from './services/nativeScreenCapture';
import { pushNotif } from './services/notifPipeline';
import { ref, update, get, onValue } from 'firebase/database';
import { ParentChildDevice, ConsoleNavSection, DeviceTelemetryData } from './types';
import { Header } from './components/Header';
import { Sidebar } from './components/Sidebar';
import { DeviceCard } from './components/DeviceCard';
import { LiveLocationView } from './components/LiveLocationView';
import { ScreenMirrorView } from './components/ScreenMirrorView';
import { LiveCameraModal } from './components/LiveCameraModal';
import { NotificationsView } from './components/NotificationsView';
import { CallLogsView } from './components/CallLogsView';
import { AppUsageView } from './components/AppUsageView';
import { AddChildModal } from './components/AddChildModal';
import { AuthModal } from './components/AuthModal';

type AppRole = 'parent' | 'child' | null;

export type RemoteControlCommand =
  | 'startStream'
  | 'stopStream'
  | 'switchCamera'
  | 'startAudio'
  | 'stopAudio'
  | 'toggleAudioMute'
  | 'startScreenShare'
  | 'stopScreenShare'
  | 'syncLocation'
  | 'syncAppUsage'
  | 'syncCallLogs';

export const sendRemoteControlCommand = async (
  deviceId: string,
  command: RemoteControlCommand,
  parentUid: string,
  extraPayload?: Record<string, any>
) => {
  if (!database || !deviceId) return;
  const user = await ensureAuthenticatedUser();
  if (user.uid !== parentUid) {
    throw new Error('Remote commands must be sent by the authenticated parent account.');
  }
  const normalizedDeviceId = norm(deviceId);
  if (!normalizedDeviceId) return;
  const controlRef = ref(database, `devices/${normalizedDeviceId}/control`);
  const commandId = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  await update(controlRef, sanitizeForRTDB({
    cmd: command,
    command,
    id: commandId,
    commandId,
    ...(extraPayload || {}),
    parentUid,
    deviceId: normalizedDeviceId,
    sentBy: parentUid,
    ack: false,
    acknowledged: false,
    status: 'pending',
    error: null,
    lastError: null,
    requestedAt: Date.now(),
  }));
};

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class ConsoleErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error.message || 'Unexpected UI error occurred.' };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[KidGuard ErrorBoundary]:', error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#F4F6F4] flex items-center justify-center p-4">
          <div className="max-w-md w-full bg-white rounded-3xl border border-rose-200 p-6 shadow-lg text-center space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center mx-auto">
              <AlertCircle className="w-6 h-6" />
            </div>
            <h2 className="text-lg font-extrabold text-[#1D302B]">Console Recovery Mode</h2>
            <p className="text-xs text-[#71807B]">{this.state.message}</p>
            <button
              onClick={() => {
                this.setState({ hasError: false, message: '' });
                window.location.reload();
              }}
              className="px-4 py-2 rounded-xl bg-[#0A9B70] text-white text-xs font-bold hover:bg-[#087957] transition-colors"
            >
              Reload Console
            </button>
          </div>
        </div>
      );

    }
    return this.props.children;
  }
}

const normalizeDeviceCode = (dev: ParentChildDevice): string =>
  norm(dev.deviceId || dev.pairingCode || dev.childId || '');

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }],
};

const stopNativeCameraService = () => {
  if (Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('NativeScreenCapture')) {
    void NativeScreenCapture.stopCameraService().catch((error: unknown) => {
      console.error('[KidGuard] Failed to stop native camera streaming:', error);
    });
  }
};

const stopNativeAudioService = () => {
  if (Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('NativeScreenCapture')) {
    void NativeScreenCapture.stopAudioService().catch((error: unknown) => {
      console.error('[KidGuard] Failed to stop native audio streaming:', error);
    });
  }
};

const stopNativeChildServices = async () => {
  if (Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('NativeScreenCapture')) {
    await NativeScreenCapture.stopAllChildServices();
  }
};

const stopNativeScreenCapture = () => {
  if (Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('NativeScreenCapture')) {
    void NativeScreenCapture.stopCapture().catch((error: unknown) => {
      console.error('[KidGuard] Failed to stop native screen capture:', error);
    });
  }
};

const AppContent: React.FC = () => {
  // ----------------------------------------------------
  // Authentication & Onboarding State
  // ----------------------------------------------------
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isAuthLoading, setIsAuthLoading] = useState<boolean>(true);
  const [isAuthSubmitting, setIsAuthSubmitting] = useState<boolean>(false);
  const [currentUser, setCurrentUser] = useState<{ uid: string; email: string } | null>(null);

  const [selectedRole, setSelectedRole] = useState<AppRole>(() => {
    const saved = localStorage.getItem('kidguard_device_role');
    return saved === 'parent' || saved === 'child' ? saved : null;
  });
  const [rememberRole, setRememberRole] = useState<boolean>(true);
  const [backgroundSetupStatus, setBackgroundSetupStatus] =
    useState<NativeBackgroundSetupStatus | null>(null);
  const [isRequestingSetupPermissions, setIsRequestingSetupPermissions] = useState(false);
  const [heartbeatServiceActive, setHeartbeatServiceActive] = useState(false);
  const [protectionControlState, setProtectionControlState] =
    useState<NativeProtectionControlState | null>(null);

  const [emailInput, setEmailInput] = useState<string>('');
  const [passwordInput, setPasswordInput] = useState<string>('');
  const [passcodeError, setPasscodeError] = useState<string | null>(null);
  const [isRegistering, setIsRegistering] = useState<boolean>(false);
  const [verificationSent, setVerificationSent] = useState<boolean>(false);

  // Toast Notification
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToastMessage(null);
    }, 3200);
  }, []);

  const isAndroidChildApp =
    selectedRole === 'child' &&
    Capacitor.getPlatform() === 'android' &&
    Capacitor.isPluginAvailable('NativeScreenCapture');

  const refreshBackgroundSetupStatus = useCallback(async () => {
    return NativeScreenCapture.getBackgroundSetupStatus();
  }, []);

  const refreshProtectionControlState = useCallback(async () => {
    return NativeScreenCapture.getProtectionControlState();
  }, []);

  const applyProtectionSubSwitches = useCallback(async (
    state: NativeProtectionControlState,
    updates: Partial<Pick<
      NativeProtectionControlState,
      'heartbeatOn' | 'cameraOn' | 'microphoneOn' | 'mirrorOn' | 'locationOn'
    >>
  ) => {
    try {
      const nextState = await NativeScreenCapture.applyProtectionSubSwitches({
        heartbeat: updates.heartbeatOn ?? state.heartbeatOn,
        camera: updates.cameraOn ?? state.cameraOn,
        microphone: updates.microphoneOn ?? state.microphoneOn,
        mirror: updates.mirrorOn ?? state.mirrorOn,
        location: updates.locationOn ?? state.locationOn,
      });
      setProtectionControlState(nextState);
    } catch (error) {
      console.error('[KidGuard] Failed to apply protection switches:', error);
      showToast(error instanceof Error ? error.message : 'Unable to apply protection switches.');
      void refreshProtectionControlState()
        .then(setProtectionControlState)
        .catch((refreshError: unknown) => {
          console.error('[KidGuard] Failed to refresh protection switch state:', refreshError);
        });
    }
  }, [refreshProtectionControlState, showToast]);

  const setProtectionMaster = useCallback(async (enabled: boolean) => {
    try {
      const nextState = await NativeScreenCapture.setProtectionMaster({ enabled });
      setProtectionControlState(nextState);
    } catch (error) {
      console.error('[KidGuard] Failed to apply the protection master switch:', error);
      showToast(error instanceof Error ? error.message : 'Unable to apply the master switch.');
      void refreshProtectionControlState()
        .then(setProtectionControlState)
        .catch((refreshError: unknown) => {
          console.error('[KidGuard] Failed to refresh protection switch state:', refreshError);
        });
    }
  }, [refreshProtectionControlState, showToast]);

  const requestSetupPermissions = useCallback(async () => {
    setIsRequestingSetupPermissions(true);
    try {
      await NativeScreenCapture.requestStreamingPermissions();
      await NativeScreenCapture.requestLocationPermission();
      await NativeScreenCapture.requestCameraNotificationPermission();
      const status = await refreshBackgroundSetupStatus();
      setBackgroundSetupStatus(status);
      if (
        !status.cameraGranted ||
        !status.microphoneGranted ||
        !status.locationGranted ||
        !status.notificationsGranted
      ) {
        showToast('Some required permissions are still missing.');
      }
    } catch (error) {
      console.error('[KidGuard] Failed to complete first-time Android permission setup:', error);
      showToast('Unable to complete permission setup. Review app settings and try again.');
    } finally {
      setIsRequestingSetupPermissions(false);
    }
  }, [refreshBackgroundSetupStatus, showToast]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isAndroidChildApp) {
      setBackgroundSetupStatus(null);
      return;
    }

    let active = true;
    const refreshStatus = async () => {
      try {
        const status = await refreshBackgroundSetupStatus();
        if (active) setBackgroundSetupStatus(status);
      } catch (error) {
        console.error('[KidGuard] Failed to read Android setup status:', error);
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void refreshStatus();
    };

    void refreshStatus();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isAndroidChildApp, refreshBackgroundSetupStatus]);

  useEffect(() => {
    if (!isAndroidChildApp) {
      setHeartbeatServiceActive(false);
      setProtectionControlState(null);
      return;
    }

    let active = true;
    const refreshHeartbeatStatus = async () => {
      try {
        const status = await NativeScreenCapture.getHeartbeatServiceStatus();
        if (active) setHeartbeatServiceActive(status.active);
      } catch (error) {
        console.error('[KidGuard] Failed to read heartbeat foreground status:', error);
        if (active) setHeartbeatServiceActive(false);
      }
    };
    const timer = window.setInterval(() => void refreshHeartbeatStatus(), 5000);
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void refreshHeartbeatStatus();
    };

    void refreshHeartbeatStatus();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isAndroidChildApp]);

  useEffect(() => {
    if (!isAndroidChildApp) return;

    let active = true;
    const refreshControlState = async () => {
      try {
        const state = await refreshProtectionControlState();
        if (active) setProtectionControlState(state);
      } catch (error) {
        console.error('[KidGuard] Failed to read protection control state:', error);
      }
    };
    const timer = window.setInterval(() => void refreshControlState(), 5000);
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void refreshControlState();
    };

    void refreshControlState();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isAndroidChildApp, refreshProtectionControlState]);

  // ----------------------------------------------------
  // Parent Console State
  // ----------------------------------------------------
  const [currentSection, setCurrentSection] = useState<ConsoleNavSection>('devices');
  const [devices, setDevices] = useState<ParentChildDevice[]>([]);
  const [telemetryByCode, setTelemetryByCode] = useState<Record<string, DeviceTelemetryData>>({});
  const [livenessNow, setLivenessNow] = useState(() => Date.now());
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isAddChildModalOpen, setIsAddChildModalOpen] = useState<boolean>(false);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState<boolean>(false);
  const [activeStreamingDevice, setActiveStreamingDevice] = useState<ParentChildDevice | null>(null);
  const [selectedChildIds, setSelectedChildIds] = useState<string[]>([]);
  const [isBulkDeleting, setIsBulkDeleting] = useState<boolean>(false);
  const hasAutoOpenedAddModalRef = useRef<boolean>(false);

  const liveDevices = useMemo<ParentChildDevice[]>(() => {
    return devices.map((dev) => {
      const code = normalizeDeviceCode(dev);
      const live = code ? telemetryByCode[code] : undefined;
      if (!live) return { ...dev, isOnline: isDeviceLive(dev) };

      const mergedTelemetry = {
        ...(dev.telemetry || {}),
        ...(live.telemetry || {}),
        deviceModelName:
          live.telemetry?.deviceModelName ||
          live.deviceModelName ||
          dev.telemetry?.deviceModelName ||
          dev.deviceModelName,
        batteryLevel:
          live.telemetry?.batteryLevel !== undefined
            ? live.telemetry.batteryLevel
            : dev.telemetry?.batteryLevel,
        isCharging:
          live.telemetry?.isCharging !== undefined
            ? live.telemetry.isCharging
            : dev.telemetry?.isCharging,
        updatedAt: live.telemetry?.updatedAt || Date.now(),
      };

      const mergedPresence = {
        ...(dev.presence || {}),
        ...(live.presence || {}),
        online: live.isOnline ?? live.presence?.online ?? dev.presence?.online ?? dev.isOnline,
        heartbeatAt: live.lastHeartbeat || live.presence?.heartbeatAt || dev.presence?.heartbeatAt,
        lastSeen: live.lastSeen || live.presence?.lastSeen || dev.presence?.lastSeen,
      };

      const mergedDevice = {
        ...dev,
        online: live.online ?? dev.online,
        isOnline: live.isOnline ?? dev.isOnline,
        deviceModelName:
          live.deviceModelName ||
          live.telemetry?.deviceModelName ||
          dev.deviceModelName,
        platform: live.platform || dev.platform,
        appState: live.appState || dev.appState,
        lastHeartbeat: live.lastHeartbeat || live.presence?.heartbeatAt || dev.lastHeartbeat,
        lastSeen: live.lastSeen || live.presence?.lastSeen || dev.lastSeen,
        presence: mergedPresence,
        telemetry: mergedTelemetry,
        location: live.location || dev.location,
        callLogs: live.callLogs && live.callLogs.length > 0 ? live.callLogs : dev.callLogs,
        appUsage: live.appUsage && live.appUsage.length > 0 ? live.appUsage : dev.appUsage,
        notifications: live.notifications && live.notifications.length > 0 ? live.notifications : dev.notifications,
      };
      return { ...mergedDevice, isOnline: isDeviceLive(mergedDevice) };
    });
  }, [devices, telemetryByCode, livenessNow]);

  useEffect(() => {
    if (selectedRole !== 'parent') return;
    const timer = window.setInterval(() => setLivenessNow(Date.now()), 10000);
    const unregisterCleanup = registerChildSessionCleanup(() => window.clearInterval(timer));
    return () => {
      unregisterCleanup();
      window.clearInterval(timer);
    };
  }, [selectedRole]);

  const filteredDevices = useMemo<ParentChildDevice[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return liveDevices;
    return liveDevices.filter(
      (d) =>
        (d.deviceModelName || '').toLowerCase().includes(q) ||
        (d.deviceId || '').toLowerCase().includes(q) ||
        (d.childId || '').toLowerCase().includes(q)
    );
  }, [liveDevices, searchQuery]);

  const selectedDevice = useMemo<ParentChildDevice | null>(() => {
    if (liveDevices.length === 0) return null;
    if (!selectedDeviceId) return liveDevices[0];
    return liveDevices.find((d) => d.childId === selectedDeviceId) || liveDevices[0];
  }, [liveDevices, selectedDeviceId]);
  const [commandFeedback, setCommandFeedback] = useState<{
    command: string;
    status: string;
    error?: string;
  } | null>(null);

  useEffect(() => {
    const deviceId = selectedDevice?.deviceId || selectedDevice?.childId || selectedDevice?.pairingCode;
    if (selectedRole !== 'parent' || !database || !deviceId) {
      setCommandFeedback(null);
      return;
    }

    const normalizedDeviceId = norm(deviceId);
    if (!normalizedDeviceId) {
      setCommandFeedback(null);
      return;
    }

    return onValue(ref(database, `devices/${normalizedDeviceId}/control`), (snapshot) => {
      const control = snapshot.val();
      if (!control?.cmd) {
        setCommandFeedback(null);
        return;
      }

      const status = String(
        control.status === 'pending' && control.ack
          ? 'acknowledged'
          : control.status || (control.ack ? 'acknowledged' : 'pending')
      );
      const error = control.error || control.lastError;
      setCommandFeedback({
        command: String(control.cmd),
        status,
        error: typeof error === 'string' && error.trim() ? error : undefined,
      });
    });
  }, [selectedRole, selectedDevice?.deviceId, selectedDevice?.childId, selectedDevice?.pairingCode]);

  const setSelectedDevice = useCallback((device: ParentChildDevice | null) => {
    setSelectedDeviceId(device ? device.childId : null);
  }, []);

  const toggleDeviceSelection = useCallback((device: ParentChildDevice) => {
    setSelectedChildIds((prev) =>
      prev.includes(device.childId) ? prev.filter((id) => id !== device.childId) : [...prev, device.childId]
    );
  }, []);

  const handleSelectAll = useCallback(() => {
    setSelectedChildIds((prev) =>
      prev.length === filteredDevices.length && filteredDevices.length > 0
        ? []
        : filteredDevices.map((d) => d.childId)
    );
  }, [filteredDevices]);

  const handleBulkDelete = useCallback(async () => {
    if (selectedChildIds.length === 0) return;
    setIsBulkDeleting(true);
    let successCount = 0;
    let failCount = 0;

    try {
      await Promise.all(
        selectedChildIds.map(async (childId) => {
          const device = liveDevices.find((d) => d.childId === childId);
          if (!device) {
            failCount++;
            return;
          }
          const ok = await deleteChildDevice(
            device.pairingCode || device.deviceId || childId,
            childId,
            currentUser?.uid
          );
          if (ok) successCount++;
          else failCount++;
        })
      );

      if (failCount > 0) {
        showToast(`Deleted ${successCount}, failed ${failCount}. Check console logs.`);
      } else {
        showToast(`Deleted ${successCount} device(s).`);
      }
      setSelectedChildIds((prev) => prev.filter((id) => !selectedChildIds.includes(id)));
    } catch (err: any) {
      showToast(`Bulk delete error: ${err.message}`);
    } finally {
      setIsBulkDeleting(false);
    }
  }, [selectedChildIds, liveDevices, currentUser?.uid, showToast]);

  const handleClearAllDevices = useCallback(async () => {
    if (!currentUser) return;
    try {
      await handleResetConsoleData(currentUser.uid);
      setDevices([]);
      setTelemetryByCode({});
      setSelectedChildIds([]);
      showToast('Account reset successfully.');
    } catch (err: any) {
      showToast(`Reset failed: ${err.message}`);
    }
  }, [currentUser, showToast]);

  // ----------------------------------------------------
  // Child Protection Client State
  // ----------------------------------------------------
  const detectedDeviceName = useMemo(() => detectDeviceName(), []);
  const deviceName = detectedDeviceName;
  const deviceModel = detectedDeviceName;
  const [childHardwareId, setChildHardwareId] = useState<string>('');
  const [childParentUid, setChildParentUid] = useState<string>('');
  const [childPairingCode, setChildPairingCode] = useState<string | null>(null);
  const [childPairingError, setChildPairingError] = useState<string | null>(null);
  const [childPairingRetry, setChildPairingRetry] = useState(0);
  const [isPairingCheckDone, setIsPairingCheckDone] = useState(false);
  const pairingStateReadyRef = useRef(false);
  const childSessionOwnerUidRef = useRef<string | null>(null);
  const lastTelemetryPushRef = useRef<number>(0);
  const childSessionStoppedRef = useRef(false);

  const [batteryLevel, setBatteryLevel] = useState<number>(100);
  const [isCharging, setIsCharging] = useState<boolean>(false);
  const batteryHealth = 'Normal (Hardware Sensor)';
  const batteryTemp = 25.0;
  const batteryVoltage = 3.8;

  const [location, setLocation] = useState<{
    latitude: number;
    longitude: number;
    accuracy: number;
    speed: number;
    address: string;
    timestamp: number;
  }>({
    latitude: 0.0,
    longitude: 0.0,
    accuracy: 0.0,
    speed: 0.0,
    address: 'Awaiting hardware GPS fix…',
    timestamp: Date.now(),
  });

  // Streaming & Hardware Refs
  const [screenMirrorActive, setScreenMirrorActive] = useState<boolean>(false);
  const [screenSessionRequest, setScreenSessionRequest] = useState(0);
  const screenCaptureDesiredRef = useRef(false);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const stopCachedScreenStream = () => {
    const stream = screenStreamRef.current;
    if (!stream) return;
    stream.getTracks().forEach((track) => {
      try {
        track.onended = null;
        track.stop();
      } catch {}
    });
    screenStreamRef.current = null;
  };
  const screenFps = 12;
  const [cameraStreamActive, setCameraStreamActive] = useState<boolean>(false);
  const [cameraSessionRequest, setCameraSessionRequest] = useState(0);
  const [cameraFacing, setCameraFacing] = useState<'environment' | 'user'>('environment');
  const cameraFacingRef = useRef(cameraFacing);
  const [audioStreamActive, setAudioStreamActive] = useState<boolean>(false);
  const [audioSignalingStatus, setAudioSignalingStatus] = useState<string>('');

  const cameraPeerRef = useRef<RTCPeerConnection | null>(null);
  const cameraVideoSenderRef = useRef<RTCRtpSender | null>(null);
  const childCameraStreamRef = useRef<MediaStream | null>(null);
  const cameraSessionCleanupRef = useRef<(() => void) | null>(null);
  const cameraStartRequestedRef = useRef(false);
  const isSwitchingCameraRef = useRef<boolean>(false);

  const childAudioStreamRef = useRef<MediaStream | null>(null);
  const audioPeerRef = useRef<RTCPeerConnection | null>(null);
  const nativeListenerHandlesRef = useRef<{ remove: () => Promise<void> }[]>([]);

  useEffect(() => {
    if (selectedRole !== 'child' || !childHardwareId) {
      setChildPresenceContext(null);
      return;
    }
    setChildPresenceContext({
      deviceId: childHardwareId,
      parentUid: childParentUid || undefined,
    });
    return () => setChildPresenceContext(null);
  }, [selectedRole, childHardwareId, childParentUid]);

  const [childStreamStatus, setChildStreamStatus] = useState<string>('');
  const [childScreenStatus, setChildScreenStatus] = useState<string>('');

  useEffect(() => {
    if (selectedRole !== 'child' || !currentUser) {
      childSessionOwnerUidRef.current = null;
      setChildParentUid('');
      return;
    }
    if (childSessionOwnerUidRef.current !== currentUser.uid) {
      childSessionOwnerUidRef.current = currentUser.uid;
      setChildParentUid('');
    }
  }, [selectedRole, currentUser?.uid]);

  useEffect(() => {
    if (selectedRole === 'child' && childHardwareId) {
      syncDeviceName(childHardwareId, deviceModel).catch(() => {});
    }
  }, [selectedRole, childHardwareId, deviceModel]);

  useEffect(() => {
    if (
      selectedRole !== 'child' ||
      !currentUser ||
      !childHardwareId ||
      Capacitor.getPlatform() !== 'android' ||
      !Capacitor.isPluginAvailable('NativeScreenCapture')
    ) {
      return;
    }

    let active = true;
    const startHeartbeat = async () => {
      try {
        if (childSessionStoppedRef.current) return;
        const credentials = await getNativeStreamingCredentials();
        if (!active || childSessionStoppedRef.current) return;
        const rtcConfiguration = await getPeerConfiguration();
        if (!active || childSessionStoppedRef.current) return;
        await NativeScreenCapture.startHeartbeatService({
          deviceId: childHardwareId,
          uid: credentials.uid,
          parentUid: childParentUid || undefined,
          idToken: credentials.idToken,
          refreshToken: credentials.refreshToken,
          apiKey: credentials.apiKey,
          databaseURL: credentials.databaseURL,
          iceServers: JSON.stringify(rtcConfiguration.iceServers),
        });
      } catch (error) {
        console.error('[KidGuard] Failed to start native heartbeat service:', error);
      }
    };

    void startHeartbeat();
    return () => {
      active = false;
    };
  }, [selectedRole, currentUser?.uid, childHardwareId, childParentUid]);

  useEffect(() => {
    if (
      selectedRole !== 'child' ||
      !currentUser ||
      !childHardwareId ||
      Capacitor.getPlatform() !== 'android' ||
      !Capacitor.isPluginAvailable('NativeScreenCapture')
    ) return;

    let active = true;
    NativeScreenCapture.getActiveStreams({ deviceId: childHardwareId })
      .then((streams) => {
        if (!active || childSessionStoppedRef.current) return;
        if (streams.camera) {
          cameraStartRequestedRef.current = true;
          setCameraStreamActive(true);
          setChildStreamStatus('Reattached to active native camera stream');
        }
        if (streams.audio) {
          setAudioStreamActive(true);
          setAudioSignalingStatus('Reattached to active native microphone stream');
        }
        if (streams.screen) {
          screenCaptureDesiredRef.current = true;
          setScreenMirrorActive(true);
          setChildScreenStatus('Reattached to active screen sharing service');
        }
      })
      .catch((error: unknown) => {
        console.error('[KidGuard] Failed to query native stream state:', error);
      });

    return () => {
      active = false;
    };
  }, [selectedRole, currentUser?.uid, childHardwareId]);

  useEffect(() => {
    if (selectedRole !== 'child' || !database || !currentUser || !childHardwareId) return;
    let active = true;
    pairingStateReadyRef.current = false;
    setIsPairingCheckDone(false);
    const restorePairingState = async () => {
      const deviceSnap = await get(ref(database, `devices/${childHardwareId}`));
      const device = deviceSnap.val();
      const parentUid =
        typeof device?.parentUid === 'string' &&
        device.status !== 'unpaired' &&
        device.isPaired !== false
          ? device.parentUid
          : '';
      if (!active) return;
      setChildParentUid(parentUid);
      if (!parentUid) return;
      if (parentUid && auth.currentUser?.uid) {
        localStorage.removeItem(`kidguard_locked_pairing_code_${auth.currentUser.uid}`);
      }
      const parentChildSnap = await get(
        ref(database, `parents/${parentUid}/children/${childHardwareId}`)
      );
      if (!active) return;
      if (!parentChildSnap.exists()) {
        console.warn('[KidGuard] Device has a parentUid but no matching parent child record.');
      }
    };
    void restorePairingState().catch((error: unknown) => {
      console.error('[KidGuard] Failed to restore child pairing state:', error);
    }).finally(() => {
      if (active) {
        pairingStateReadyRef.current = true;
        setIsPairingCheckDone(true);
      }
    });
    const unsubscribe = onValue(ref(database, `devices/${childHardwareId}/parentUid`), (snap) => {
      const parentUid = typeof snap.val() === 'string' ? snap.val() : '';
      setChildParentUid(parentUid);
      if (parentUid) {
        if (auth.currentUser?.uid) {
          localStorage.removeItem(`kidguard_locked_pairing_code_${auth.currentUser.uid}`);
        }
      }
    });
    const unregisterCleanup = registerChildSessionCleanup(() => unsubscribe());
    return () => {
      active = false;
      unregisterCleanup();
      unsubscribe();
    };
  }, [selectedRole, currentUser?.uid, childHardwareId]);

  useEffect(() => {
    if (
      selectedRole !== 'child' ||
      !currentUser ||
      !childHardwareId ||
      !isPairingCheckDone ||
      !pairingStateReadyRef.current
    ) return;
    if (childParentUid) {
      setChildPairingCode(null);
      setChildPairingError(null);
      return;
    }

    let active = true;
    setChildPairingCode(null);
    setChildPairingError(null);
    getOrCreateChildPairingCode(currentUser.uid, childHardwareId, deviceModel)
      .then((code) => {
        if (active) setChildPairingCode(code || null);
      })
      .catch((error: unknown) => {
        console.error('[KidGuard] Failed to fetch child pairing code:', error);
        if (!active) return;
        const message = error instanceof Error ? error.message : String(error);
        setChildPairingError(
          /permission.?denied/i.test(message)
            ? 'Firebase denied access to the pairing data. Verify that the Realtime Database rules are deployed to this project.'
            : `Unable to load the binding code. ${message}`
        );
      });

    return () => {
      active = false;
    };
  }, [selectedRole, currentUser?.uid, childHardwareId, childParentUid, deviceModel, childPairingRetry, isPairingCheckDone]);

  useEffect(() => {
    if (selectedRole !== 'child' || !navigator.wakeLock) return;

    let active = true;
    let wakeLock: WakeLockSentinel | null = null;
    let wakeLockRequest: Promise<WakeLockSentinel> | null = null;

    const requestWakeLock = async () => {
      if (document.visibilityState !== 'visible' || wakeLock || wakeLockRequest) return;
      wakeLockRequest = navigator.wakeLock.request('screen');
      try {
        const sentinel = await wakeLockRequest;
        if (!active || document.visibilityState !== 'visible') {
          await sentinel.release();
          return;
        }
        wakeLock = sentinel;
        sentinel.addEventListener('release', () => {
          if (wakeLock === sentinel) wakeLock = null;
        });
      } catch (error) {
        if (active) console.warn('Unable to acquire screen wake lock:', error);
      } finally {
        wakeLockRequest = null;
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') void requestWakeLock();
    };

    void requestWakeLock();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (wakeLock && !wakeLock.released) void wakeLock.release();
    };
  }, [selectedRole]);

  const guardian = useMemo(
    () => ({
      name: 'Account Owner',
      phone: 'Linked',
      email: currentUser?.email || 'kadimpatimoshe@gmail.com',
      relationship: 'Primary Guardian',
      status: 'Verified Account • Auto-Synced',
    }),
    [currentUser?.email]
  );

  useEffect(() => {
    if (selectedRole !== 'child' || !currentUser) return;
    const deviceId = `DEV_${currentUser.uid.toUpperCase()}`;
    if (childHardwareId === deviceId) return;
    localStorage.setItem('kidguard_device_id', deviceId);
    setChildHardwareId(deviceId);
  }, [selectedRole, currentUser?.uid, childHardwareId]);

  // ----------------------------------------------------
  // Auth Lifecycle
  // ----------------------------------------------------
  useEffect(() => {
    if (!auth) {
      setIsAuthLoading(false);
      return;
    }

    let active = true;
    let unsubscribe: (() => void) | undefined;
    unsubscribe = onAuthStateChanged(auth, (user: any) => {
      if (!active) return;
      if (isEmailPasswordUser(user)) {
        childSessionStoppedRef.current = false;
        const sessionUser = { uid: user.uid, email: user.email || '' };
        saveParentSession(sessionUser);
        setCurrentUser(sessionUser);
        setIsAuthenticated(true);
      } else {
        void stopAllChildMonitoringAndStreams({
          markOfflineInRtdb: false,
          clearSession: true,
        }).catch((error) => {
          console.error('[KidGuard] Child session teardown after auth loss failed:', error);
        });
        setCurrentUser(null);
        setIsAuthenticated(false);
        setSelectedRole(null);
        setDevices([]);
        setTelemetryByCode({});
        if (user) {
          void fbSignOut().catch((error) => {
            console.error('[KidGuard] Failed to clear a non-Email/Password Firebase session:', error);
          });
        }
      }
      setIsAuthLoading(false);
    }, (error) => {
      console.error('Firebase authentication initialization failed:', error);
      if (active) setIsAuthLoading(false);
    });

    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  // ----------------------------------------------------
  // Parent Device & Live Telemetry Subscriptions
  // ----------------------------------------------------
  useEffect(() => {
    if (selectedRole !== 'parent' || !currentUser) return;
    const unsubscribe = subscribeToChildDevices(currentUser.uid, (list) =>
      setDevices(
        (list || []).filter(
          (d) =>
            d &&
            d.status !== 'deleted' &&
            d.status !== 'unpaired' &&
            d.isPaired !== false
        )
      )
    );
    return () => unsubscribe();
  }, [selectedRole, currentUser?.uid]);

  useEffect(() => {
    if (selectedRole !== 'parent' || devices.length === 0) {
      setTelemetryByCode({});
      return;
    }

    const codes = Array.from(new Set(devices.map(normalizeDeviceCode).filter(Boolean)));

    const unsubs = codes.map((code) =>
      subscribeToChildDeviceTelemetry(code, (data) => {
        setTelemetryByCode((prev) => {
          if (!data) {
            if (!(code in prev)) return prev;
            const next = { ...prev };
            delete next[code];
            return next;
          }
          return { ...prev, [code]: data };
        });
      })
    );

    return () => unsubs.forEach((u) => u());
  }, [selectedRole, devices]);

  useEffect(() => {
    if (
      selectedRole === 'parent' &&
      isAuthenticated &&
      liveDevices.length === 0 &&
      !hasAutoOpenedAddModalRef.current
    ) {
      hasAutoOpenedAddModalRef.current = true;
      setIsAddChildModalOpen(true);
    }
  }, [selectedRole, isAuthenticated, liveDevices.length]);

  // ----------------------------------------------------
  // Child + Parent onDisconnect Presence & Heartbeat
  // ----------------------------------------------------
  useEffect(() => {
    if (
      selectedRole !== 'child' ||
      !currentUser ||
      !database ||
      !childHardwareId ||
      (Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('NativeScreenCapture'))
    ) return;

    const stopBeat = startHeartbeat(childHardwareId);
    const unregisterCleanup = registerChildSessionCleanup(() => stopBeat());
    return () => {
      unregisterCleanup();
      void stopBeat();
    };
  }, [selectedRole, currentUser?.uid, childHardwareId]);

  // ----------------------------------------------------
  // Event Sync (4s throttle) + Steady 20s Heartbeat via syncChildTelemetryRef
  // ----------------------------------------------------
  const syncChildTelemetry = useCallback(
    async (force = false) => {
      if (
        selectedRole !== 'child' ||
        childSessionStoppedRef.current ||
        !database ||
        !childHardwareId
      ) return;

      const now = Date.now();
      if (!force && now - lastTelemetryPushRef.current < 4000) return;
      lastTelemetryPushRef.current = now;

      try {
        const user = await ensureAuthenticatedUser();
        if (user.uid !== currentUser?.uid || childSessionStoppedRef.current) return;
        const deviceRef = ref(database, `devices/${childHardwareId}`);
        const snap = await get(deviceRef);
        if (childSessionStoppedRef.current || auth.currentUser?.uid !== user.uid) return;
        const data = snap.val();

        if (!data || data.status === 'unpaired' || data.status === 'deleted' || !data.parentUid || data.isPaired === false) {
          return;
        }
        setChildParentUid(data.parentUid);

        const nowTs = Date.now();
        const nowIso = new Date(nowTs).toISOString();
        const payload = sanitizeForRTDB({
          deviceId: childHardwareId,
          childId: childHardwareId,
          deviceName,
          deviceModelName: deviceModel,
          status: 'active',
          platform: 'android',
          online: true,
          isOnline: true,
          ts: nowTs,
          lastHeartbeat: nowTs,
          lastSeen: nowIso,
          telemetry: {
            deviceModelName: deviceModel,
            platform: 'android',
            appState: document.visibilityState === 'visible' ? 'resumed' : 'background',
            batteryLevel,
            isCharging,
            batteryTemp,
            batteryVoltage,
            batteryHealth,
            updatedAt: nowTs,
          },
          location,
          presence: {
            online: true,
            heartbeatAt: nowTs,
            lastSeen: nowTs,
          },
          guardian,
        });

        if (childSessionStoppedRef.current || auth.currentUser?.uid !== user.uid) return;
        await update(ref(database, `devices/${childHardwareId}`), payload);
        if (childSessionStoppedRef.current || auth.currentUser?.uid !== user.uid) return;
        await update(ref(database, `devices/${childHardwareId}/telemetry/battery`), {
          level: batteryLevel,
          isCharging,
          temperature: batteryTemp,
          voltage: batteryVoltage,
          health: batteryHealth,
          updatedAt: nowTs,
        });
        if (childSessionStoppedRef.current || auth.currentUser?.uid !== user.uid) return;
        await update(ref(database, `devices/${childHardwareId}/location`), location);

        if (childSessionStoppedRef.current || auth.currentUser?.uid !== user.uid) return;
        const parentUidToSync = data.parentUid || currentUser?.uid;
        if (!parentUidToSync) return;

        await update(ref(database, `parents/${parentUidToSync}/children/${childHardwareId}`), sanitizeForRTDB({
          ...payload,
          parentUid: parentUidToSync,
          childUid: currentUser?.uid,
          childId: childHardwareId,
          deviceId: childHardwareId,
          status: 'synced',
          isOnline: true,
          lastSeen: nowIso,
        }));
      } catch (e) {
        console.warn('[KidGuard] RTDB telemetry sync skip:', e);
      }
    },
    [
      selectedRole,
      childHardwareId,
      deviceName,
      deviceModel,
      batteryLevel,
      isCharging,
      batteryTemp,
      batteryVoltage,
      batteryHealth,
      location,
      guardian,
      currentUser?.uid,
    ]
  );

  const syncChildTelemetryRef = useRef<((force?: boolean) => Promise<void>) | null>(null);
  const syncChildTelemetryInFlightRef = useRef<Promise<void> | null>(null);

  useEffect(() => {
    syncChildTelemetryRef.current = syncChildTelemetry;
  }, [syncChildTelemetry]);

  const runChildTelemetrySync = useCallback((force = false) => {
    if (childSessionStoppedRef.current) return Promise.resolve();
    const task = syncChildTelemetryRef.current?.(force);
    if (!task) return Promise.resolve();
    const trackedTask = task.finally(() => {
      if (syncChildTelemetryInFlightRef.current === trackedTask) {
        syncChildTelemetryInFlightRef.current = null;
      }
    });
    syncChildTelemetryInFlightRef.current = trackedTask;
    return trackedTask;
  }, []);

  useEffect(() => {
    if (selectedRole !== 'child') return;
    void runChildTelemetrySync(false);
  }, [selectedRole, childHardwareId, batteryLevel, isCharging, location?.timestamp]);

  useEffect(() => {
    if (selectedRole !== 'child') return;

    void runChildTelemetrySync(true);
    const heartbeatTimer = window.setInterval(() => {
      void runChildTelemetrySync(true);
    }, 20000);
    const unregisterCleanup = registerChildSessionCleanup(() => {
      window.clearInterval(heartbeatTimer);
    });

    return () => {
      unregisterCleanup();
      window.clearInterval(heartbeatTimer);
    };
  }, [selectedRole, childHardwareId, runChildTelemetrySync]);

  const hasPushedActiveRef = useRef(false);

  useEffect(() => {
    if (selectedRole !== 'child' || !childHardwareId || hasPushedActiveRef.current) return;
    hasPushedActiveRef.current = true;
    pushNotif(childHardwareId, {
      appName: 'KidGuard',
      title: 'Protection Active',
      text: `${deviceModel} connected`,
      category: 'system',
    });
  }, [selectedRole, childHardwareId, deviceModel]);

  // ----------------------------------------------------
  // Fast Camera Switch with replaceTrack & Error Rollback
  // ----------------------------------------------------
  const cleanupCameraHardware = useCallback(() => {
    cameraSessionCleanupRef.current?.();
    cameraSessionCleanupRef.current = null;
    if (childCameraStreamRef.current) {
      childCameraStreamRef.current.getTracks().forEach((track) => track.stop());
      childCameraStreamRef.current = null;
    }
    cameraVideoSenderRef.current = null;
    if (cameraPeerRef.current) {
      cameraPeerRef.current.close();
      cameraPeerRef.current = null;
    }
  }, []);

  const handleSwitchCameraFast = useCallback(
    async (targetFacing?: 'environment' | 'user') => {
      if (isSwitchingCameraRef.current) return;
      isSwitchingCameraRef.current = true;

      const previousFacing = cameraFacingRef.current;
      const nextFacing: 'environment' | 'user' =
        targetFacing || (previousFacing === 'environment' ? 'user' : 'environment');

      setChildStreamStatus(`Switching to ${nextFacing === 'user' ? 'Front' : 'Back'} camera…`);
      let nextStream: MediaStream | null = null;
      try {
        if (
          Capacitor.getPlatform() === 'android' &&
          Capacitor.isPluginAvailable('NativeScreenCapture') &&
          !cameraVideoSenderRef.current
        ) {
          await NativeScreenCapture.switchCamera({
            deviceId: childHardwareId,
            cameraFacing: nextFacing === 'user' ? 'front' : 'back',
          });
          cameraFacingRef.current = nextFacing;
          setCameraFacing(nextFacing);
          setChildStreamStatus('Native camera switched');
          return;
        }
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error('Camera API unavailable');
        }

        const videoConstraints: MediaTrackConstraints = {
          width: { ideal: 480, max: 640 },
          height: { ideal: 360, max: 480 },
          frameRate: { ideal: 15, max: 20 },
        };
        const currentDeviceId = childCameraStreamRef.current?.getVideoTracks()[0]?.getSettings().deviceId;
        let facingError: unknown;
        const tryFacingMode = async (facingMode: ConstrainDOMString): Promise<MediaStream> => {
          const stream = await navigator.mediaDevices.getUserMedia({
            video: { ...videoConstraints, facingMode },
            audio: false,
          });
          const track = stream.getVideoTracks()[0];
          const settings = track?.getSettings();
          if (
            !track ||
            (settings?.facingMode && settings.facingMode !== nextFacing) ||
            (currentDeviceId && settings?.deviceId === currentDeviceId)
          ) {
            stream.getTracks().forEach((item) => item.stop());
            throw new Error('Requested camera lens is not available');
          }
          return stream;
        };

        try {
          nextStream = await tryFacingMode({ exact: nextFacing });
        } catch (error) {
          facingError = error;
          try {
            nextStream = await tryFacingMode(nextFacing);
          } catch (fallbackError) {
            facingError = fallbackError;
          }
        }

        if (!nextStream) {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const cameras = devices.filter((device) => device.kind === 'videoinput');
          const targetLabel =
            nextFacing === 'user' ? /front|user|face|selfie/i : /back|environment|rear/i;
          const matched =
            cameras.find((camera) => camera.deviceId !== currentDeviceId && targetLabel.test(camera.label)) ||
            (currentDeviceId
              ? cameras.find((camera) => camera.deviceId !== currentDeviceId)
              : undefined);

          if (!matched?.deviceId) {
            throw facingError instanceof Error
              ? facingError
              : new Error('Requested camera lens not available');
          }

          nextStream = await navigator.mediaDevices.getUserMedia({
            video: { ...videoConstraints, deviceId: { exact: matched.deviceId } },
            audio: false,
          });
        }
        const nextVideoTrack = nextStream.getVideoTracks()[0];
        if (!nextVideoTrack) {
          throw new Error('No video track found on selected camera');
        }

        const videoSender = cameraVideoSenderRef.current;
        if (!videoSender) {
          throw new Error('Camera stream is not ready to switch lenses');
        }
        const previousStream = childCameraStreamRef.current;
        const audioTracks = previousStream?.getAudioTracks() || [];
        const nextCameraStream = new MediaStream([...audioTracks, nextVideoTrack]);
        await videoSender.replaceTrack(nextVideoTrack);
        childCameraStreamRef.current = nextCameraStream;
        previousStream?.getVideoTracks().forEach((track) => track.stop());
        nextStream = null;

        cameraFacingRef.current = nextFacing;
        setCameraFacing(nextFacing);
        if (database && childHardwareId) {
          try {
            await update(ref(database, `devices/${childHardwareId}/stream`), {
              cameraFacing: nextFacing === 'user' ? 'front' : 'back',
              parentUid: childParentUid || null,
              deviceId: childHardwareId,
              updatedAt: Date.now(),
            });
          } catch (error) {
            const details = error instanceof Error ? error.message : 'Unknown error';
            showToast(`Camera switched, but camera status could not be synced: ${details}`);
          }
        }
        setChildStreamStatus(`Live (${nextFacing === 'user' ? 'Front Lens' : 'Back Lens'})`);
      } catch (err: any) {
        nextStream?.getTracks().forEach((track) => track.stop());
        const friendly =
          err?.name === 'NotAllowedError'
            ? 'Camera access denied'
            : err?.name === 'OverconstrainedError'
            ? 'Requested lens not available on device'
            : err?.message || 'Switch failed';
        setChildStreamStatus(`Camera switch failed: ${friendly}`);
        showToast(`Camera Switch Error: ${friendly}`);
      } finally {
        isSwitchingCameraRef.current = false;
      }
    },
    [childHardwareId, showToast]
  );

  // ----------------------------------------------------
  // Unified WebRTC Audio Stream Signaling (via startChildWebRTCSession)
  // ----------------------------------------------------
  const cleanupAudioWebRTC = useCallback(() => {
    if (audioPeerRef.current) {
      audioPeerRef.current.onicecandidate = null;
      audioPeerRef.current.onconnectionstatechange = null;
      audioPeerRef.current.close();
      audioPeerRef.current = null;
    }
    if (childAudioStreamRef.current) {
      childAudioStreamRef.current.getTracks().forEach((t) => t.stop());
      childAudioStreamRef.current = null;
    }
    setAudioSignalingStatus('');
  }, []);

  const teardownChildRuntime = useCallback(async () => {
    childSessionStoppedRef.current = true;
    screenCaptureDesiredRef.current = false;
    cameraStartRequestedRef.current = false;
    cleanupAudioWebRTC();
    cleanupCameraHardware();
    stopCachedScreenStream();
    setAudioStreamActive(false);
    setCameraStreamActive(false);
    setScreenMirrorActive(false);
    setSelectedRole(null);

    const listenerHandles = nativeListenerHandlesRef.current.splice(0);
    await Promise.all(listenerHandles.map((handle) => handle.remove()));
    await syncChildTelemetryInFlightRef.current;
  }, [cleanupAudioWebRTC, cleanupCameraHardware]);

  useEffect(
    () => registerChildSessionCleanup(teardownChildRuntime),
    [teardownChildRuntime]
  );

  useEffect(() => {
    if (selectedRole !== 'child' || !audioStreamActive || !childHardwareId) {
      cleanupAudioWebRTC();
      return;
    }

    const isAndroid = Capacitor.getPlatform() === 'android';
    const hasNativeStreamingPlugin = Capacitor.isPluginAvailable('NativeScreenCapture');
    const isAndroidNative = isAndroid && hasNativeStreamingPlugin;
    if (isAndroid && !hasNativeStreamingPlugin) {
      const message = 'Native microphone streaming is unavailable on this Android build.';
      console.error(`[KidGuard] ${message} Browser capture is disabled on Android.`);
      setAudioSignalingStatus(message);
      showToast(message);
      setAudioStreamActive(false);
      return;
    }

    if (isAndroidNative) {
      let active = true;
      let statusListener: { remove: () => Promise<void> } | null = null;
      const startNativeAudio = async () => {
        try {
          console.info('[KidGuard] Dispatching native audio service start.');
          statusListener = await NativeScreenCapture.addListener('cameraStatus', (event) => {
            if (!active || (event.mode && event.mode !== 'audio')) return;
            if (event.status === 'started' || event.status === 'connected') {
              setAudioSignalingStatus('Native microphone stream active');
            } else if (event.status === 'stopped') {
              setAudioStreamActive(false);
              setAudioSignalingStatus('Microphone stream stopped');
            } else if (event.status === 'error') {
              setAudioSignalingStatus(event.message || 'Native microphone stream failed');
              setAudioStreamActive(false);
            }
          });
          if (!active) {
            await statusListener.remove();
            return;
          }
          const permission = await NativeScreenCapture.requestAudioPermission();
          if (!active) return;
          if (!permission.granted) throw new Error('Microphone permission is required for audio streaming.');
          if (childSessionStoppedRef.current) return;
          const credentials = await getNativeStreamingCredentials();
          if (!active || childSessionStoppedRef.current) return;
          const rtcConfiguration = await getPeerConfiguration();
          if (!active || childSessionStoppedRef.current) return;
          await NativeScreenCapture.startAudioService({
            ...credentials,
            deviceId: childHardwareId,
            parentUid: childParentUid || '',
            iceServers: JSON.stringify(rtcConfiguration.iceServers),
          });
          console.info('[KidGuard] Native audio service start accepted.');
        } catch (error) {
          if (!active) return;
          const message = error instanceof Error ? error.message : 'Failed to start native microphone stream.';
          console.error('[KidGuard] Native audio service start failed:', message);
          setAudioSignalingStatus(`Error: ${message}`);
          setAudioStreamActive(false);
          stopNativeAudioService();
          showToast(`Audio Error: ${message}`);
        }
      };

      void startNativeAudio();
      return () => {
        active = false;
        if (statusListener) void statusListener.remove();
      };
    }

    let isMounted = true;
    let cleanupFn: (() => void) | null = null;

    startChildWebRTCSession(childHardwareId, {
      mode: 'audio',
      isCancelled: () => !isMounted || childSessionStoppedRef.current,
      onStream: (stream) => {
        childAudioStreamRef.current = stream;
      },
      onStatusChange: (status) => {
        if (isMounted) setAudioSignalingStatus(status);
      },
      onError: (err) => {
        if (!isMounted) return;
        const friendly = err.name === 'NotAllowedError' ? 'Microphone access denied' : err.message;
        setAudioSignalingStatus(`Error: ${friendly}`);
        showToast(`Audio Error: ${friendly}`);
        setAudioStreamActive(false);
        cleanupAudioWebRTC();
      },
    })
      .then((session) => {
        if (!isMounted) {
          session.cleanup();
          return;
        }
        cleanupFn = session.cleanup;
        audioPeerRef.current = session.peerConnection;
      })
      .catch((err: any) => {
        if (!isMounted) return;
        setAudioSignalingStatus(`Error: ${err.message}`);
        setAudioStreamActive(false);
        cleanupAudioWebRTC();
      });

    return () => {
      isMounted = false;
      cleanupFn?.();
      cleanupAudioWebRTC();
    };
  }, [selectedRole, audioStreamActive, childHardwareId, cleanupAudioWebRTC, showToast]);

  // Remote Control Commands Listener (watchCmd + ackCmd)
  useEffect(() => {
    if (selectedRole !== 'child' || !childHardwareId) return;

    let active = true;
    const unsubscribe = watchCmd(childHardwareId, async (val) => {
      if (!active || childSessionStoppedRef.current) return;
      const cmd = val.cmd || val.command;
      if (!cmd) return;

      if (cmd === 'startScreenShare') {
        screenCaptureDesiredRef.current = true;
        setChildScreenStatus('');
        setScreenSessionRequest((request) => request + 1);
        setScreenMirrorActive(true);
        showToast('Parent started Screen Mirroring');
      } else if (cmd === 'stopScreenShare') {
        screenCaptureDesiredRef.current = false;
        setScreenMirrorActive(false);
        stopNativeScreenCapture();
        stopCachedScreenStream();
        setChildScreenStatus('');
        await stopStreamNode(childHardwareId, 'screen', () => !active || childSessionStoppedRef.current, {
          parentUid: childParentUid || null,
          deviceId: childHardwareId,
        }).catch(() => {});
        showToast('Screen Mirroring stopped');
      } else if (cmd === 'startCamera' || cmd === 'startStream') {
        const requestedFacing =
          val.cameraFacing === 'front' || val.cameraFacing === 'user'
            ? 'user'
            : val.cameraFacing === 'back' || val.cameraFacing === 'environment'
            ? 'environment'
            : undefined;
        if (requestedFacing && requestedFacing !== cameraFacingRef.current) {
          cameraFacingRef.current = requestedFacing;
          setCameraFacing(requestedFacing);
        }
        if (!cameraStreamActive) {
          cameraStartRequestedRef.current = true;
          setCameraStreamActive(true);
          setCameraSessionRequest((request) => request + 1);
          showToast('Parent started Remote Camera stream');
        } else if (
          Capacitor.getPlatform() === 'android' &&
          Capacitor.isPluginAvailable('NativeScreenCapture')
        ) {
          setCameraSessionRequest((request) => request + 1);
        } else if (requestedFacing && cameraVideoSenderRef.current) {
          void handleSwitchCameraFast(requestedFacing);
        }
      } else if (cmd === 'stopStream') {
        cameraStartRequestedRef.current = false;
        stopNativeCameraService();
        setCameraStreamActive(false);
        await stopStreamNode(childHardwareId, 'camera', () => !active || childSessionStoppedRef.current, {
          parentUid: childParentUid || null,
          deviceId: childHardwareId,
        }).catch(() => {});
        showToast('Live stream stopped');
      } else if (String(cmd).toLowerCase() === 'startaudio' ||
                 String(cmd).toLowerCase() === 'startaudiostream') {
        setAudioStreamActive(true);
        showToast('Parent started Live Audio stream');
      } else if (String(cmd).toLowerCase() === 'stopaudio' ||
                 String(cmd).toLowerCase() === 'stopaudiostream') {
        stopNativeAudioService();
        setAudioStreamActive(false);
        await stopStreamNode(childHardwareId, 'audio', () => !active || childSessionStoppedRef.current, {
          parentUid: childParentUid || null,
          deviceId: childHardwareId,
        }).catch(() => {});
        showToast('Live Audio stream stopped');
      } else if (cmd === 'switchCamera') {
        const requestedFacing: 'environment' | 'user' | undefined =
          val.cameraFacing === 'front' || val.cameraFacing === 'user'
            ? 'user'
            : val.cameraFacing === 'back' || val.cameraFacing === 'environment'
            ? 'environment'
            : undefined;
        const useNativeCamera =
          Capacitor.getPlatform() === 'android' &&
          Capacitor.isPluginAvailable('NativeScreenCapture');
        if (useNativeCamera) {
          const nextFacing = requestedFacing ||
            (cameraFacingRef.current === 'user' ? 'environment' : 'user');
          await NativeScreenCapture.switchCamera({
            deviceId: childHardwareId,
            cameraFacing: nextFacing === 'user' ? 'front' : 'back',
            commandId: String(val.commandId || val.id || ''),
          });
        } else if (cameraVideoSenderRef.current) {
          void handleSwitchCameraFast(requestedFacing);
        } else if (requestedFacing) {
          cameraFacingRef.current = requestedFacing;
          setCameraFacing(requestedFacing);
          setCameraStreamActive(true);
        } else {
          const nextFacing = cameraFacingRef.current === 'user' ? 'environment' : 'user';
          cameraFacingRef.current = nextFacing;
          setCameraFacing(nextFacing);
          setCameraStreamActive(true);
        }
      } else if (cmd === 'syncAppUsage') {
        void runChildTelemetrySync(true);
        try {
          if ((window as any).KidGuardBridge?.syncAppUsage) {
            (window as any).KidGuardBridge.syncAppUsage(childHardwareId);
          }
        } catch (e) {
          console.warn('Bridge syncAppUsage error:', e);
        }
        showToast('App usage sync triggered');
      } else if (cmd === 'syncCallLogs') {
        void runChildTelemetrySync(true);
        try {
          if ((window as any).KidGuardBridge?.syncCallLogs) {
            (window as any).KidGuardBridge.syncCallLogs(childHardwareId);
          }
        } catch (e) {
          console.warn('Bridge syncCallLogs error:', e);
        }
        showToast('Call logs sync triggered');
      } else if (cmd === 'syncLocation') {
        void runChildTelemetrySync(true);
        if ('geolocation' in navigator) {
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              if (childSessionStoppedRef.current) return;
              const lat = Number(pos.coords.latitude.toFixed(6));
              const lng = Number(pos.coords.longitude.toFixed(6));
              const acc = Math.round(pos.coords.accuracy || 5);
              const spd = Number((pos.coords.speed ? pos.coords.speed * 3.6 : 0).toFixed(1));
              const ts = pos.timestamp || Date.now();
              void pushData(childHardwareId, 'location', {
                lat,
                lng,
                latitude: lat,
                longitude: lng,
                acc,
                accuracy: acc,
                speed: spd,
                address: `Real GPS Fix: ${lat.toFixed(4)}°, ${lng.toFixed(4)}° (±${acc}m)`,
                timestamp: ts,
              }).catch(() => {});
            },
            (err) => {
              if (err.code === err.TIMEOUT) {
                console.info('[KidGuard] Remote geolocation timed out; continuing command processing.');
                return;
              }
              console.warn('[KidGuard] Remote location fix failed:', err.message);
            },
            { enableHighAccuracy: true, timeout: 15000, maximumAge: 5000 }
          );
        }
        showToast('GPS location fix requested');
      }

      if (active && !childSessionStoppedRef.current) {
        await ackCmd(
          childHardwareId,
          () => !active || childSessionStoppedRef.current,
          { parentUid: childParentUid, deviceId: childHardwareId }
        ).catch(() => {});
      }
    });
    const unregisterCleanup = registerChildSessionCleanup(() => {
      active = false;
      unsubscribe();
    });

    return () => {
      active = false;
      unregisterCleanup();
      unsubscribe();
    };
  }, [
    childHardwareId,
    childParentUid,
    selectedRole,
    cameraStreamActive,
    handleSwitchCameraFast,
    runChildTelemetrySync,
    showToast,
  ]);

  // Hardware Battery API
  useEffect(() => {
    if (selectedRole !== 'child' || !('getBattery' in navigator)) return;

    let batteryObj: any = null;
    const handleLevel = () => setBatteryLevel(Math.round(batteryObj.level * 100));
    const handleCharging = () => setIsCharging(Boolean(batteryObj.charging));

    (navigator as any)
      .getBattery()
      .then((bat: any) => {
        batteryObj = bat;
        setBatteryLevel(Math.round(bat.level * 100));
        setIsCharging(Boolean(bat.charging));
        bat.addEventListener('levelchange', handleLevel);
        bat.addEventListener('chargingchange', handleCharging);
      })
      .catch(() => {});

    return () => {
      if (batteryObj) {
        batteryObj.removeEventListener('levelchange', handleLevel);
        batteryObj.removeEventListener('chargingchange', handleCharging);
      }
    };
  }, [selectedRole]);

  // Child Camera WebRTC Session + Sender Binding
  useEffect(() => {
    if (selectedRole !== 'child' || !cameraStreamActive || !childHardwareId) {
      cameraStartRequestedRef.current = false;
      cleanupCameraHardware();
      return;
    }

    let active = true;
    let cleanupFn: (() => void) | null = null;
    let cameraStatusListener: { remove: () => Promise<void> } | null = null;
    cameraStartRequestedRef.current = true;

    const isAndroid = Capacitor.getPlatform() === 'android';
    const hasNativeStreamingPlugin = Capacitor.isPluginAvailable('NativeScreenCapture');
    const isAndroidNative = isAndroid && hasNativeStreamingPlugin;
    if (isAndroid && !hasNativeStreamingPlugin) {
      const message = 'Native camera streaming is unavailable on this Android build.';
      console.error(`[KidGuard] ${message} Browser capture is disabled on Android.`);
      setChildStreamStatus(message);
      showToast(message);
      setCameraStreamActive(false);
      return;
    }

    const startCameraSession = async () => {
      if (isAndroidNative) {
        console.info('[KidGuard] Dispatching native camera service start.', {
          cameraFacing: cameraFacingRef.current === 'user' ? 'front' : 'back',
        });
        cameraStatusListener = await NativeScreenCapture.addListener('cameraStatus', (event) => {
          if (!active || (event.mode && event.mode !== 'camera')) return;
          if (event.status === 'stop_requested' || event.status === 'stopped') {
            setCameraStreamActive(false);
            setChildStreamStatus('Camera stream stopped');
          } else if (event.status === 'camera_switched' && event.cameraFacing) {
            const facing = event.cameraFacing === 'front' ? 'user' : 'environment';
            cameraFacingRef.current = facing;
            setCameraFacing(facing);
            setChildStreamStatus('Native camera switched');
          } else if (event.status === 'camera_switch_error') {
            const message = event.message || 'Unable to switch camera.';
            setChildStreamStatus(message);
            showToast(message);
          } else if (event.status === 'task_removed') {
            setChildStreamStatus('App removed from Recents; native stream service remains active');
          } else if (event.status === 'connected') {
            setChildStreamStatus('Native WebRTC stream connected');
          } else if (event.status === 'error') {
            setCameraStreamActive(false);
            setChildStreamStatus(event.message || 'Native streaming failed');
            showToast(event.message || 'Native streaming failed');
          }
        });
        nativeListenerHandlesRef.current.push(cameraStatusListener);
        if (!active) {
          await cameraStatusListener.remove();
          nativeListenerHandlesRef.current = nativeListenerHandlesRef.current.filter(
            (handle) => handle !== cameraStatusListener
          );
          return;
        }

        const permission = await NativeScreenCapture.requestCameraNotificationPermission();
        if (!active) return;
        if (!permission.granted) {
          throw new Error('Notification permission is required to show the active camera service.');
        }
        const streamingPermission = await NativeScreenCapture.requestStreamingPermissions();
        if (!active) return;
        if (!streamingPermission.granted) {
          throw new Error('Camera and microphone permissions are required for native streaming.');
        }
        if (childSessionStoppedRef.current) return;
        const credentials = await getNativeStreamingCredentials();
        if (!active || childSessionStoppedRef.current) return;
        const rtcConfiguration = await getPeerConfiguration();
        if (!active) return;
        await NativeScreenCapture.startCameraService({
          ...credentials,
          deviceId: childHardwareId,
          parentUid: childParentUid || '',
          cameraFacing: cameraFacingRef.current === 'user' ? 'front' : 'back',
          iceServers: JSON.stringify(rtcConfiguration.iceServers),
        });
        console.info('[KidGuard] Native camera service start accepted.');
        return;
      }

      const session = await startChildWebRTCSession(childHardwareId, {
        parentUid: childParentUid || undefined,
        onStream: async (stream) => {
          if (!active) {
            stream.getTracks().forEach((track) => track.stop());
            return;
          }
          childCameraStreamRef.current = stream;
        },
        onStatusChange: (status) => {
          if (active) setChildStreamStatus(status);
        },
        onError: (err) => {
          if (!active) return;
          const friendly = err.name === 'NotAllowedError' ? 'Camera/Mic access denied' : err.message;
          setChildStreamStatus(`Error: ${friendly}`);
          showToast(`Camera Error: ${friendly}`);
          setCameraStreamActive(false);
          cleanupCameraHardware();
        },
        cameraFacing: cameraFacingRef.current,
        isCancelled: () => !active,
      });
      if (!active) {
        session.cleanup();
        return;
      }
      cleanupFn = session.cleanup;
      cameraSessionCleanupRef.current = cleanupFn;
      if (session.peerConnection) {
        cameraPeerRef.current = session.peerConnection;
        const vSender = session.peerConnection.getSenders().find((sender) => sender.track?.kind === 'video');
        if (vSender) cameraVideoSenderRef.current = vSender;
      }
    };

    void startCameraSession().catch((err: unknown) => {
      if (!active) return;
      const message = err instanceof Error ? err.message : 'Failed to start camera stream';
      if (isAndroidNative) console.error('[KidGuard] Native camera service start failed:', message);
      setChildStreamStatus(`Failed to start stream: ${message}`);
      showToast(`Camera Error: ${message}`);
      setCameraStreamActive(false);
      stopNativeCameraService();
      cleanupCameraHardware();
    });

    return () => {
      active = false;
      cameraStartRequestedRef.current = false;
      cleanupFn?.();
      if (cameraSessionCleanupRef.current === cleanupFn) {
        cameraSessionCleanupRef.current = null;
      }
      if (cameraStatusListener) {
        void cameraStatusListener.remove();
        nativeListenerHandlesRef.current = nativeListenerHandlesRef.current.filter(
          (handle) => handle !== cameraStatusListener
        );
        cameraStatusListener = null;
      }
      cleanupCameraHardware();
    };
  }, [
    selectedRole,
    cameraStreamActive,
    cameraSessionRequest,
    childHardwareId,
    cleanupCameraHardware,
    showToast,
  ]);

  useEffect(() => {
    if (selectedRole !== 'child') return;

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible' || !cameraStreamActive) return;
      if (
        Capacitor.getPlatform() === 'android' &&
        Capacitor.isPluginAvailable('NativeScreenCapture')
      ) {
        return;
      }

      const videoTracks = childCameraStreamRef.current?.getVideoTracks() || [];
      const connectionState = cameraPeerRef.current?.connectionState;
      if (
        videoTracks.length === 0 ||
        videoTracks.some((track) => track.readyState !== 'live') ||
        connectionState === 'failed' ||
        connectionState === 'closed'
      ) {
        setChildStreamStatus('Camera connection interrupted; reconnecting…');
        setCameraSessionRequest((request) => request + 1);
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [selectedRole, cameraStreamActive]);

  // Child Screen Share WebRTC Session
  useEffect(() => {
    if (selectedRole !== 'child' || !screenMirrorActive || !childHardwareId) return;

    let active = true;
    let cleanupFn: (() => void) | null = null;

    if (Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('NativeScreenCapture')) {
      const listenerHandles: { remove: () => Promise<void> }[] = [];
      const startNativeScreenCapture = async () => {
        try {
          const notificationPermission = await NativeScreenCapture.requestCameraNotificationPermission();
          if (!notificationPermission.granted) {
            throw new Error('Notification permission is required for visible screen sharing.');
          }
          const statusHandle = await NativeScreenCapture.addListener('status', (event) => {
            if (!active) return;
            if (event.status === 'started') {
              setChildScreenStatus('Screen sharing is active');
            } else if (event.status === 'reconnecting') {
              setChildScreenStatus(event.message || 'Screen sync unavailable; retrying…');
            } else if (event.status === 'reconnected') {
              setChildScreenStatus('Screen sharing is active');
            } else if (event.status === 'task_removed') {
              setChildScreenStatus('App removed from Recents; screen sharing service remains active');
            } else if (event.status === 'stopped') {
              screenCaptureDesiredRef.current = false;
              setChildScreenStatus('Screen sharing stopped');
              setScreenMirrorActive(false);
            } else if (event.status === 'denied') {
              screenCaptureDesiredRef.current = false;
              setChildScreenStatus('Screen sharing permission denied');
              setScreenMirrorActive(false);
            } else if (event.status === 'error') {
              screenCaptureDesiredRef.current = false;
              const message = event.message || 'Screen sharing failed';
              setChildScreenStatus(`Error: ${message}`);
              showToast(`Screen Error: ${message}`);
              setScreenMirrorActive(false);
            }
          });
          if (!active) {
            await statusHandle.remove();
            return;
          }
          listenerHandles.push(statusHandle);
          nativeListenerHandlesRef.current.push(statusHandle);
          if (!active) return;

          setChildScreenStatus('Requesting Android screen sharing permission…');
          if (childSessionStoppedRef.current) return;
          const credentials = await getNativeStreamingCredentials();
          if (!active || childSessionStoppedRef.current) return;
          const rtcConfiguration = await getPeerConfiguration();
          if (!active || childSessionStoppedRef.current) return;
          const result = await NativeScreenCapture.startCapture({
            ...credentials,
            deviceId: childHardwareId,
            parentUid: childParentUid || '',
            iceServers: JSON.stringify(rtcConfiguration.iceServers),
          });
          if (!screenCaptureDesiredRef.current && result.started) {
            await NativeScreenCapture.stopCapture();
          } else if (active && !result.started) {
            screenCaptureDesiredRef.current = false;
            setChildScreenStatus('Screen sharing permission denied');
            setScreenMirrorActive(false);
          } else if (active && result.status === 'started') {
            setChildScreenStatus('Screen sharing is active');
          }
        } catch (error) {
          if (!active) return;
          const message = error instanceof Error ? error.message : 'Failed to start screen sharing';
          screenCaptureDesiredRef.current = false;
          setChildScreenStatus(`Error: ${message}`);
          showToast(`Screen Error: ${message}`);
          setScreenMirrorActive(false);
        }
      };

      void startNativeScreenCapture();
      return () => {
        active = false;
        listenerHandles.forEach((handle) => {
          void handle.remove();
          nativeListenerHandlesRef.current = nativeListenerHandlesRef.current.filter(
            (registered) => registered !== handle
          );
        });
      };
    }

    const runScreenSession = async () => {
      let streamToUse = screenStreamRef.current;
      const hasLiveVideo = streamToUse?.getVideoTracks().some((track) => track.readyState === 'live');

      if (!hasLiveVideo) {
        if (streamToUse) stopCachedScreenStream();
        setChildScreenStatus('Requesting screen sharing access…');
        if (!navigator.mediaDevices?.getDisplayMedia) {
          throw new Error('Screen sharing is not supported in this browser.');
        }
        try {
          streamToUse = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        } catch {
          streamToUse = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        }

        const videoTrack = streamToUse.getVideoTracks()[0];
        if (videoTrack) {
          videoTrack.onended = () => {
            if (screenStreamRef.current === streamToUse) stopCachedScreenStream();
            setScreenMirrorActive(false);
            setChildScreenStatus('Screen sharing stopped');
          };
        }
        screenStreamRef.current = streamToUse;
      }

      if (!active || childSessionStoppedRef.current || !streamToUse) {
        streamToUse?.getTracks().forEach((track) => track.stop());
        return;
      }

      const session = await startChildScreenShareSession(childHardwareId, {
        existingStream: streamToUse,
        parentUid: childParentUid || undefined,
        isCancelled: () => !active || childSessionStoppedRef.current,
        onStream: () => {},
        onStatusChange: (status) => {
          if (active) setChildScreenStatus(status);
        },
        onError: (err) => {
          if (!active) return;
          const friendly = err.name === 'NotAllowedError' ? 'Screen sharing denied' : err.message;
          setChildScreenStatus(`Error: ${friendly}`);
          showToast(`Screen Error: ${friendly}`);
          setScreenMirrorActive(false);
        },
      });

      if (!active) {
        session.cleanup();
        return;
      }
      cleanupFn = session.cleanup;
    };

    runScreenSession().catch((err: any) => {
      if (!active) return;
      const friendly = err?.name === 'NotAllowedError' ? 'Screen sharing denied' : err?.message || 'Failed to start screen mirror';
      setChildScreenStatus(`Error: ${friendly}`);
      showToast(`Screen Error: ${friendly}`);
      setScreenMirrorActive(false);
    });

    return () => {
      active = false;
      cleanupFn?.();
    };
  }, [selectedRole, screenMirrorActive, screenSessionRequest, childHardwareId, showToast]);

  // Hardware Geolocation Listener
  useEffect(() => {
    if (selectedRole !== 'child' || !('geolocation' in navigator)) return;

    let active = true;
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (!active || childSessionStoppedRef.current) return;
        const lat = Number(pos.coords.latitude.toFixed(6));
        const lon = Number(pos.coords.longitude.toFixed(6));
        const acc = Math.round(pos.coords.accuracy || 5);
        const spd = Number((pos.coords.speed ? pos.coords.speed * 3.6 : 0.0).toFixed(1));
        const ts = pos.timestamp || Date.now();
        const address = `Real GPS Fix: ${lat.toFixed(4)}°, ${lon.toFixed(4)}° (±${acc}m)`;

        setLocation((prev) =>
          prev.latitude === lat && prev.longitude === lon && prev.timestamp === ts
            ? prev
            : { latitude: lat, longitude: lon, accuracy: acc, speed: spd, address, timestamp: ts }
        );

        if (childHardwareId) {
          pushData(childHardwareId, 'location', {
            lat,
            lng: lon,
            acc,
            latitude: lat,
            longitude: lon,
            accuracy: acc,
            speed: spd,
            address,
            timestamp: ts,
          }).catch(() => {});
        }
      },
      (err) => {
        if (err.code === err.TIMEOUT) {
          console.info('[KidGuard] Geolocation timed out; continuing without a GPS fix.');
          return;
        }
        console.warn('[KidGuard] Geolocation notice:', err.message);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 5000 }
    );

    const stopWatching = () => {
      active = false;
      navigator.geolocation.clearWatch(watchId);
    };
    const unregisterCleanup = registerChildSessionCleanup(stopWatching);
    return () => {
      unregisterCleanup();
      stopWatching();
    };
  }, [selectedRole, childHardwareId]);

  // ----------------------------------------------------
  // Handlers
  // ----------------------------------------------------
  const handleEmailAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!emailInput || !passwordInput) {
      setPasscodeError('Please enter both email and password.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailInput)) {
      setPasscodeError('Please enter a valid email address.');
      return;
    }

    setIsAuthSubmitting(true);
    setPasscodeError(null);
    try {
      if (isRegistering) {
        const user = await signUpWithEmail(emailInput, passwordInput);
        if (user) {
          await sendEmailVerification(user);
          await fbSignOut();
          setVerificationSent(true);
          showToast('Verification email sent!');
        }
      } else {
        const user = await signInWithEmail(emailInput, passwordInput);
        if (user) {
          if (!user.emailVerified) {
            await fbSignOut();
            setPasscodeError('Please verify your email address before signing in.');
            return;
          }
          setCurrentUser({ uid: user.uid, email: user.email || '' });
          setIsAuthenticated(true);
          showToast('Signed In Successfully');
        }
      }
    } catch (err: any) {
      const errorMap: Record<string, string> = {
        'auth/invalid-credential': 'Invalid email or password.',
        'auth/too-many-requests': 'Too many attempts. Please try again later.',
        'auth/user-not-found': 'No account found with this email.',
        'auth/email-already-in-use': 'This email is already registered.',
        'auth/weak-password': 'Password should be at least 6 characters.',
      };
      setPasscodeError(errorMap[err.code] || 'Authentication failed.');
    } finally {
      setIsAuthSubmitting(false);
    }
  };

  const handleSignOut = async () => {
    let teardownError: unknown;
    try {
      await stopAllChildMonitoringAndStreams({
        markOfflineInRtdb: true,
        clearSession: true,
      });
    } catch (error) {
      teardownError = error;
      console.error('[KidGuard] Child session teardown before sign-out failed:', error);
      if (error instanceof ChildPresenceUpdateError) {
        showToast('Reconnect to mark this device offline before signing out.');
        return;
      }
    }
    try {
      await stopNativeChildServices();
    } catch (error) {
      teardownError = error;
      console.error('[KidGuard] Failed to stop native child services before sign-out:', error);
    }
    await fbSignOut();
    setCurrentUser(null);
    setIsAuthenticated(false);
    setSelectedRole(null);
    hasAutoOpenedAddModalRef.current = false;
    hasPushedActiveRef.current = false;
    showToast(teardownError ? 'Signed out, but cleanup reported an error.' : 'Signed Out');
  };

  const handleSelectRole = (role: AppRole) => {
    if (role === 'child') childSessionStoppedRef.current = false;
    setSelectedRole(role);
    if (rememberRole && role) {
      localStorage.setItem('kidguard_device_role', role);
    }
    showToast(role === 'parent' ? 'Parent Console Activated' : 'Child Protection Client Activated');
  };

  const handleSwitchRole = () => {
    childSessionStoppedRef.current = true;
    cleanupAudioWebRTC();
    screenCaptureDesiredRef.current = false;
    cleanupCameraHardware();
    stopCachedScreenStream();
    setAudioStreamActive(false);
    setCameraStreamActive(false);
    setScreenMirrorActive(false);
    hasPushedActiveRef.current = false;
    localStorage.removeItem('kidguard_device_role');
    setSelectedRole(null);
  };

  const handleToggleScreenMirror = async () => {
    if (!childHardwareId) return;
    const user = await ensureAuthenticatedUser().catch((error: unknown) => {
      console.error('[KidGuard] Screen capture requires an Email & Password session:', error);
      showToast('Sign in with your Email & Password account before sharing the screen.');
      return null;
    });
    if (!user) return;
    if (user.uid !== currentUser?.uid) return;
    const next = !screenMirrorActive;
    screenCaptureDesiredRef.current = next;
    if (!next) {
      stopNativeScreenCapture();
      stopCachedScreenStream();
    }
    setScreenMirrorActive(next);
    showToast(next ? 'Screen Mirroring started' : 'Screen Mirroring stopped');
    if (database) {
      update(ref(database, `devices/${childHardwareId}/screen`), {
        status: next ? 'streaming' : 'stopped',
        isSharing: next,
        fps: screenFps,
        parentUid: childParentUid || null,
        deviceId: childHardwareId,
        updatedAt: Date.now(),
      }).catch(() => {});
    }
  };

  const handleToggleCameraStream = async () => {
    if (!childHardwareId) return;
    const user = await ensureAuthenticatedUser().catch((error: unknown) => {
      console.error('[KidGuard] Camera streaming requires an Email & Password session:', error);
      showToast('Sign in with your Email & Password account before starting the camera.');
      return null;
    });
    if (!user) return;
    if (user.uid !== currentUser?.uid) return;
    const next = !cameraStreamActive;
    if (!next) stopNativeCameraService();
    setCameraStreamActive(next);
    showToast(next ? 'Remote Camera Stream active' : 'Remote Camera Stream stopped');
    if (database) {
      update(ref(database, `devices/${childHardwareId}/stream`), {
        status: next ? 'active' : 'stopped',
        cameraFacing: cameraFacing === 'user' ? 'front' : 'back',
        parentUid: childParentUid || null,
        deviceId: childHardwareId,
        updatedAt: Date.now(),
      }).catch(() => {});
    }
  };

  const handleToggleAudioStream = () => {
    if (!childHardwareId) return;
    const next = !audioStreamActive;
    if (!next) stopNativeAudioService();
    setAudioStreamActive(next);
    showToast(next ? 'Starting WebRTC Audio Stream...' : 'Stopping WebRTC Audio Stream');
  };

  const handlePairChild = async (code: string, modelName: string) => {
    if (!currentUser) throw new Error('Parent not authenticated');
    const newDevice = await pairChildDevice(currentUser.uid, code, modelName);
    showToast('Paired device. The one-time code has been consumed.');
    return newDevice;
  };

  const handleUnlinkDevice = async (device: ParentChildDevice) => {
    if (!currentUser) return;
    showToast(`Unlinking ${device.deviceModelName}...`);
    const ok = await deleteChildDevice(
      device.deviceId || device.childId || device.pairingCode || '',
      device.childId,
      currentUser.uid
    );
    if (!ok) return showToast('Failed to unlink device. Check console logs.');
    let nativeStopFailed = false;
    if ((device.deviceId || device.childId) === childHardwareId) {
      try {
        await stopNativeChildServices();
      } catch (error) {
        console.error('[KidGuard] Failed to stop native child services after unlink:', error);
        nativeStopFailed = true;
      }
    }
    const code = normalizeDeviceCode(device);
    setDevices((prev) =>
      prev.filter((d) => d.childId !== device.childId && d.deviceId !== device.deviceId)
    );
    if (code) {
      setTelemetryByCode((prev) => {
        const { [code]: _, ...rest } = prev;
        return rest;
      });
    }
    setSelectedChildIds((prev) => prev.filter((id) => id !== device.childId));
    showToast(
      nativeStopFailed
        ? `Unlinked ${device.deviceModelName}, but native services could not be stopped.`
        : `Unlinked ${device.deviceModelName}`
    );
  };

  // ----------------------------------------------------
  // Render States
  // ----------------------------------------------------
  if (isAuthLoading) {
    return (
      <div className="min-h-screen bg-[#F4F6F4] flex flex-col items-center justify-center p-4">
        <div className="w-16 h-16 rounded-2xl bg-[#0A9B70] text-white flex items-center justify-center shadow-lg animate-pulse mb-3">
          <Shield className="w-8 h-8" />
        </div>
        <h2 className="text-lg font-bold text-[#1D302B]">Secure Family Supervision</h2>
        <div className="flex items-center gap-2 text-xs text-[#71807B] font-medium mt-1">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0A9B70]" />
          Initializing secure session…
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen bg-[#F4F6F4] flex flex-col items-center justify-center p-4">
        {toastMessage && (
          <div className="fixed top-5 z-50 bg-[#192723] text-white text-xs font-semibold px-4 py-2.5 rounded-full shadow-lg flex items-center gap-2 border border-emerald-500/30">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            <span>{toastMessage}</span>
          </div>
        )}

        <div className="w-full max-w-md bg-white rounded-3xl border border-[#E4E9E5] p-6 sm:p-8 shadow-xl">
          <div className="text-center mb-6">
            <div className="w-16 h-16 rounded-2xl bg-[#0A9B70] text-white flex items-center justify-center mx-auto mb-3 shadow-md shadow-emerald-700/20">
              <Shield className="w-8 h-8" />
            </div>
            <h1 className="text-2xl font-extrabold text-[#1D302B] tracking-tight">KidGuard Protection</h1>
            <p className="text-xs text-[#71807B] mt-1">
              {isRegistering ? 'Register to manage family devices' : 'Secure family supervision and child safety platform'}
            </p>
          </div>

          {verificationSent ? (
            <div className="text-center space-y-4">
              <div className="p-4 bg-emerald-50 text-emerald-700 rounded-xl border border-emerald-100 text-sm">
                <CheckCircle2 className="w-8 h-8 mx-auto mb-2 text-emerald-500" />
                <p className="font-bold">Verification Email Sent!</p>
                <p className="text-xs mt-1">Verify your inbox ({emailInput}) before signing in.</p>
              </div>
              <button
                onClick={() => {
                  setVerificationSent(false);
                  setIsRegistering(false);
                  setEmailInput('');
                  setPasswordInput('');
                }}
                className="text-xs font-bold text-[#0A9B70] hover:underline"
              >
                Back to Sign In
              </button>
            </div>
          ) : (
            <form onSubmit={handleEmailAuthSubmit} className="space-y-4">
              {passcodeError && (
                <div className="p-3 bg-rose-50 border border-rose-100 text-rose-600 text-xs rounded-xl flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{passcodeError}</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-[#1D302B] mb-1">Email Address</label>
                <input
                  type="email"
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  className="w-full h-10 px-3 text-xs bg-[#F9FAF9] border border-[#E4E9E5] rounded-xl focus:border-[#0A9B70] focus:ring-2 focus:ring-emerald-100 outline-none text-[#1D302B]"
                  placeholder="parent@example.com"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-[#1D302B] mb-1">Password</label>
                <input
                  type="password"
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  className="w-full h-10 px-3 text-xs bg-[#F9FAF9] border border-[#E4E9E5] rounded-xl focus:border-[#0A9B70] focus:ring-2 focus:ring-emerald-100 outline-none text-[#1D302B]"
                  placeholder="••••••••"
                  required
                />
              </div>

              <button
                type="submit"
                disabled={isAuthSubmitting}
                className="w-full h-10 rounded-xl text-xs font-bold bg-[#0A9B70] hover:bg-[#087957] disabled:opacity-60 text-white transition-colors flex items-center justify-center gap-2"
              >
                {isAuthSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{isRegistering ? 'Create Account' : 'Sign In to KidGuard'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setIsRegistering((prev) => !prev);
                  setPasscodeError(null);
                }}
                className="w-full text-center text-xs text-[#0A9B70] hover:underline font-semibold"
              >
                {isRegistering ? 'Already have an account? Sign In' : 'New to KidGuard? Create account'}
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }

  if (selectedRole === null) {
    return (
      <div className="min-h-screen bg-[#F4F6F4] flex flex-col items-center justify-center p-4">
        <div className="w-full max-w-xl bg-white rounded-3xl border border-[#E4E9E5] p-6 sm:p-8 shadow-xl">
          <div className="flex items-center justify-between pb-4 border-b border-[#E4E9E5] mb-6">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-[#0A9B70] text-white flex items-center justify-center">
                <Shield className="w-4 h-4" />
              </div>
              <span className="text-sm font-bold text-[#1D302B]">KidGuard Setup</span>
            </div>
            <button
              onClick={handleSignOut}
              className="text-xs text-[#71807B] hover:text-rose-600 flex items-center gap-1 font-semibold"
            >
              <LogOut className="w-3.5 h-3.5" />
              Sign Out
            </button>
          </div>

          <div className="text-center mb-6">
            <span className="px-3 py-1 rounded-full text-[10px] font-extrabold uppercase bg-emerald-50 text-[#0A9B70] border border-emerald-200">
              Step 2 of 2: Device Role
            </span>
            <h2 className="text-2xl font-extrabold text-[#1D302B] tracking-tight mt-2">
              Who is using this device?
            </h2>
            <p className="text-xs text-[#71807B] mt-1 max-w-md mx-auto">
              Select the role for this session. Switch roles anytime from the top bar.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <button
              onClick={() => handleSelectRole('parent')}
              className="p-5 rounded-2xl border-2 border-emerald-500 bg-[#F8FAF9] hover:bg-emerald-50/70 text-left transition-all hover:shadow-md group flex flex-col justify-between"
            >
              <div>
                <div className="w-12 h-12 rounded-xl bg-emerald-100 text-[#0A9B70] flex items-center justify-center mb-3">
                  <Users className="w-6 h-6" />
                </div>
                <h3 className="text-base font-extrabold text-[#1D302B]">I am a Parent</h3>
                <span className="text-[11px] font-bold text-[#0A9B70] block mt-0.5">Parent Monitoring Console</span>
                <p className="text-xs text-[#71807B] mt-2 leading-relaxed">
                  Pair via child binding code. Track live GPS, screen mirror, camera streams, calls, and app usage.
                </p>
              </div>
              <div className="mt-4 pt-3 border-t border-emerald-200/60 flex items-center justify-between text-xs font-bold text-[#0A9B70]">
                <span>Open Parent Dashboard</span>
                <ArrowRight className="w-4 h-4 group-hover:translate-x-1 transition-transform" />
              </div>
            </button>

            <button
              onClick={() => handleSelectRole('child')}
              className="p-5 rounded-2xl border-2 border-[#E4E9E5] hover:border-emerald-500 bg-[#F8FAF9] hover:bg-emerald-50/70 text-left transition-all hover:shadow-md group flex flex-col justify-between"
            >
              <div>
                <div className="w-12 h-12 rounded-xl bg-blue-100 text-blue-600 flex items-center justify-center mb-3">
                  <Smartphone className="w-6 h-6" />
                </div>
                <h3 className="text-base font-extrabold text-[#1D302B]">I am a Child</h3>
                <span className="text-[11px] font-bold text-blue-600 block mt-0.5">Child Protection Client</span>
                <p className="text-xs text-[#71807B] mt-2 leading-relaxed">
                  Generates a secure binding code and syncs battery, GPS, and active protection services.
                </p>
              </div>
              <div className="mt-4 pt-3 border-t border-neutral-200/60 flex items-center justify-between text-xs font-bold text-neutral-700 group-hover:text-[#0A9B70]">
                <span>Open Child Client</span>
                <ArrowRight className="w-4 h-4 group-hover:translate-x-1 transition-transform" />
              </div>
            </button>
          </div>

          <div className="mt-6 flex items-center text-xs text-[#71807B]">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={rememberRole}
                onChange={(e) => setRememberRole(e.target.checked)}
                className="rounded border-[#E4E9E5] text-[#0A9B70] focus:ring-[#0A9B70]"
              />
              <span>Remember role on this browser</span>
            </label>
          </div>
        </div>
      </div>
    );
  }

  const setupPermissionRows = [
    { label: 'Camera', granted: backgroundSetupStatus?.cameraGranted },
    { label: 'Microphone', granted: backgroundSetupStatus?.microphoneGranted },
    { label: 'Precise location', granted: backgroundSetupStatus?.locationGranted },
    { label: 'Notifications', granted: backgroundSetupStatus?.notificationsGranted },
  ];
  const needsAndroidPermissionSetup = isAndroidChildApp && (
    !backgroundSetupStatus ||
    !backgroundSetupStatus.cameraGranted ||
    !backgroundSetupStatus.microphoneGranted ||
    !backgroundSetupStatus.locationGranted ||
    !backgroundSetupStatus.notificationsGranted
  );

  if (needsAndroidPermissionSetup) {
    return (
      <div className="min-h-screen bg-[#F4F6F4] text-[#1D302B] flex items-center justify-center p-4">
        <section className="w-full max-w-lg bg-white rounded-3xl border border-[#E4E9E5] shadow-xl p-6 sm:p-8">
          <div className="flex items-start justify-between gap-4">
            <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-[#0A9B70] flex items-center justify-center shrink-0">
              <Shield className="w-6 h-6" />
            </div>
            <button
              onClick={handleSwitchRole}
              className="text-xs font-bold text-[#0A9B70] hover:text-[#087957]"
            >
              Switch to Parent Console
            </button>
          </div>
          <h1 className="text-2xl font-black tracking-tight mt-5">Complete device setup</h1>
          <p className="text-sm text-[#71807B] mt-2 leading-relaxed">
            Grant the Android permissions used by the child protection features. Android will show its
            own consent prompt for each permission; already-granted permissions are not requested again.
          </p>

          <div className="mt-6 space-y-2">
            {setupPermissionRows.map(({ label, granted }) => (
              <div
                key={label}
                className="flex items-center justify-between gap-3 bg-[#F8FAF9] px-4 py-3 rounded-xl border border-[#E8ECE9]"
              >
                <span className="text-sm font-semibold text-[#52615B]">{label}</span>
                <span className={`inline-flex items-center gap-1.5 text-xs font-bold ${granted ? 'text-[#0A9B70]' : 'text-amber-700'}`}>
                  {granted ? <CheckCircle2 className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
                  {granted === undefined ? 'Checking' : granted ? 'Allowed' : 'Needs permission'}
                </span>
              </div>
            ))}
          </div>

          <div className="mt-6 flex flex-col gap-2">
            <button
              onClick={() => void requestSetupPermissions()}
              disabled={isRequestingSetupPermissions || !backgroundSetupStatus}
              className="w-full inline-flex items-center justify-center gap-2 py-3 rounded-xl bg-[#0A9B70] text-white text-sm font-bold hover:bg-[#087957] disabled:opacity-60 disabled:cursor-wait transition-colors"
            >
              {isRequestingSetupPermissions && <Loader2 className="w-4 h-4 animate-spin" />}
              {isRequestingSetupPermissions ? 'Requesting missing permissions…' : 'Grant missing permissions'}
            </button>
            <button
              onClick={async () => {
                try {
                  await NativeScreenCapture.openAppSettings();
                } catch (error) {
                  console.error('[KidGuard] Failed to open app settings from permission setup:', error);
                  showToast('Unable to open app settings.');
                }
              }}
              className="w-full py-3 rounded-xl bg-white text-[#1D302B] text-sm font-bold border border-[#D7DFDA] hover:bg-[#F8FAF9] transition-colors"
            >
              Review permissions in Android settings
            </button>
            {!backgroundSetupStatus && (
              <button
                onClick={() => {
                  void refreshBackgroundSetupStatus()
                    .then(setBackgroundSetupStatus)
                    .catch((error: unknown) => {
                      console.error('[KidGuard] Failed to refresh Android setup status:', error);
                      showToast('Unable to check Android permissions.');
                    });
                }}
                className="w-full py-2 text-xs font-bold text-[#0A9B70] hover:text-[#087957]"
              >
                Retry permission check
              </button>
            )}
          </div>
          <p className="mt-4 text-[11px] leading-relaxed text-[#71807B]">
            You can change these permissions later in Android settings. If a permission was denied, this screen
            stays available so setup can be completed without prompting for permissions you already granted.
          </p>
        </section>
      </div>
    );
  }

  if (selectedRole === 'child') {
    return (
      <div className="min-h-screen bg-[#F4F6F4] text-[#1D302B] flex flex-col items-center">
        {toastMessage && (
          <div className="fixed top-5 z-50 bg-[#192723] text-white text-xs font-semibold px-4 py-2.5 rounded-full shadow-lg flex items-center gap-2 border border-emerald-500/30">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            <span>{toastMessage}</span>
          </div>
        )}

        <div className="w-full bg-[#192723] text-white px-4 py-2 border-b border-emerald-950 flex items-center justify-between text-xs">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            <span className="font-bold">
              Device Mode: <span className="text-[#34D399]">Child Protection Client</span>
            </span>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={handleSwitchRole}
              className="text-xs bg-white/10 hover:bg-white/20 px-2.5 py-1 rounded-md text-emerald-300 font-bold transition-colors"
            >
              ⇄ Switch to Parent Console
            </button>
            <button onClick={handleSignOut} className="text-neutral-400 hover:text-white" title="Sign Out">
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <header className="w-full bg-white border-b border-[#E4E9E5] sticky top-0 z-30">
          <div className="max-w-2xl mx-auto px-4 sm:px-6 py-3.5 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-[#0A9B70] flex items-center justify-center text-white shadow-xs">
                <Shield className="w-4 h-4" />
              </div>
              <div>
                <h1 className="text-sm font-bold text-[#1D302B] leading-none">KidGuard Protection</h1>
                <span className="text-[10px] text-[#71807B] leading-tight block mt-0.5">
                  Android heartbeat foreground service
                </span>
              </div>
            </div>

            <div className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-[11px] font-bold ${
              heartbeatServiceActive
                ? 'bg-[#ECFDF5] border-[#A7F3D0] text-[#065F46]'
                : 'bg-amber-50 border-amber-200 text-amber-800'
            }`}>
              <Radio className={`w-3.5 h-3.5 ${heartbeatServiceActive ? 'animate-pulse' : ''}`} />
              <span>{heartbeatServiceActive ? 'Heartbeat service active' : 'Heartbeat service waiting'}</span>
            </div>
          </div>
        </header>

        <main className="w-full max-w-2xl px-4 sm:px-6 py-6 space-y-4 flex-1">
          <div className="rounded-2xl p-6 bg-gradient-to-br from-[#192723] to-[#263D36] text-white shadow-md relative overflow-hidden">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-emerald-400" />
                <span className="text-[10px] font-extrabold tracking-wider uppercase text-[#91D5AD]">ACTIVE DEVICE</span>
              </div>
            </div>

            <div className="mt-4">
              <h2 className="text-2xl font-extrabold text-white tracking-tight">{deviceName}</h2>
              <p className="text-xs text-[#9EB5AB] mt-0.5">{deviceModel}</p>
            </div>

            <div className="mt-5 pt-4 border-t border-white/10 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/10 text-white/90">
                <Wifi className="w-3 h-3 text-emerald-400" />
                Firebase RTDB: /devices/{childHardwareId}
              </span>
              <span className="text-white/70">{location.address}</span>
            </div>
          </div>

          {!childParentUid && childPairingCode && (
            <div className="bg-white rounded-3xl p-6 border-2 border-[#0A9B70] text-center shadow-md space-y-2">
              <p className="text-xs font-extrabold uppercase tracking-wider text-[#71807B]">
                Parent Binding Code
              </p>
              <p className="text-3xl sm:text-4xl font-black tracking-[0.22em] text-[#0A9B70]">
                {childPairingCode}
              </p>
              <p className="text-xs text-[#71807B]">
                Parent Console లో ఈ కోడ్ ఎంటర్ చేసి Pair చేయండి. Link అయ్యాక ఇది ఆటోమేటిక్‌గా దాగిపోతుంది.
              </p>
            </div>
          )}

          {!childParentUid && childPairingError && (
            <div className="bg-red-50 rounded-3xl p-5 border border-red-200 text-center space-y-3">
              <p className="text-sm font-bold text-red-800">Binding code unavailable</p>
              <p className="text-xs text-red-700">{childPairingError}</p>
              <button
                type="button"
                onClick={() => setChildPairingRetry((attempt) => attempt + 1)}
                className="px-4 py-2 rounded-xl bg-white border border-red-300 text-sm font-bold text-red-800 hover:bg-red-100"
              >
                Retry
              </button>
            </div>
          )}

          {Capacitor.getPlatform() === 'android' &&
            Capacitor.isPluginAvailable('NativeScreenCapture') && (
              <section className="bg-white rounded-3xl p-5 sm:p-6 border border-[#E4E9E5] shadow-xs">
                <div className="mb-4">
                  <h3 className="text-sm font-black text-[#1D302B]">Background & permission setup</h3>
                  <p className="text-xs text-[#71807B] mt-1">
                    These Android settings require your approval. Check them again after system updates.
                  </p>
                </div>

                <div className="space-y-2 mb-4">
                  {[
                    ['Battery optimization exemption', backgroundSetupStatus?.batteryOptimizationIgnored],
                    ['Camera permission', backgroundSetupStatus?.cameraGranted],
                    ['Microphone permission', backgroundSetupStatus?.microphoneGranted],
                    ['Precise location permission', backgroundSetupStatus?.locationGranted],
                    ['Location allowed all the time', backgroundSetupStatus?.locationAlwaysGranted],
                    ['Notification permission', backgroundSetupStatus?.notificationsGranted],
                  ].map(([label, granted]) => (
                    <div
                      key={String(label)}
                      className="flex items-center justify-between gap-3 text-xs bg-[#F8FAF9] px-3 py-2.5 rounded-xl border border-[#E8ECE9]"
                    >
                      <span className="text-[#52615B]">{label}</span>
                      <span className={`font-bold ${granted ? 'text-[#0A9B70]' : 'text-amber-700'}`}>
                        {granted === undefined ? 'Checking…' : granted ? 'Allowed' : 'Needs attention'}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <button
                    onClick={async () => {
                      try {
                        await NativeScreenCapture.requestBatteryOptimizationExemption();
                      } catch (error) {
                        console.error('[KidGuard] Failed to open battery optimization prompt:', error);
                        showToast('Unable to open battery optimization settings.');
                      }
                    }}
                    className="flex-1 py-2.5 rounded-xl bg-[#0A9B70] text-white text-xs font-bold hover:bg-[#087957] transition-colors"
                  >
                    Exclude from battery optimization
                  </button>
                  <button
                    onClick={async () => {
                      try {
                        const streaming = await NativeScreenCapture.requestStreamingPermissions();
                        const notifications = await NativeScreenCapture.requestCameraNotificationPermission();
                        const status = await NativeScreenCapture.getBackgroundSetupStatus();
                        setBackgroundSetupStatus(status);
                        if (!streaming.granted || !notifications.granted) {
                          showToast('Some permissions were not granted.');
                        }
                      } catch (error) {
                        console.error('[KidGuard] Failed to request setup permissions:', error);
                        showToast('Unable to request app permissions.');
                      }
                    }}
                    className="flex-1 py-2.5 rounded-xl bg-white text-[#1D302B] text-xs font-bold border border-[#D7DFDA] hover:bg-[#F8FAF9] transition-colors"
                  >
                    Grant camera, mic & notifications
                  </button>
                  <button
                    onClick={async () => {
                      try {
                        await NativeScreenCapture.openAppSettings();
                      } catch (error) {
                        console.error('[KidGuard] Failed to open app settings:', error);
                        showToast('Unable to open KidGuard app settings.');
                      }
                    }}
                    className="flex-1 py-2.5 rounded-xl bg-white text-[#1D302B] text-xs font-bold border border-[#D7DFDA] hover:bg-[#F8FAF9] transition-colors"
                  >
                    Review location & auto-start
                  </button>
                </div>
                <p className="text-[11px] text-[#71807B] mt-3">
                  Choose “Unrestricted” (or “No restrictions”) under Battery if offered. In App Info, set Location to
                  “Allow all the time” if available. Xiaomi, OnePlus, and some other phones have a separate Auto-start
                  or Background activity switch; its location and name vary.
                </p>
              </section>
            )}

          {isAndroidChildApp && protectionControlState && (
            <section className="bg-white rounded-3xl p-5 sm:p-6 border border-[#E4E9E5] shadow-xs">
              <div className="flex items-start justify-between gap-3 mb-4">
                <div>
                  <h3 className="text-sm font-black text-[#1D302B]">Protection service controls</h3>
                  <p className="text-xs text-[#71807B] mt-1">
                    Sub-switches control individual services; master protection controls remote starts.
                  </p>
                </div>
                <span
                  className="shrink-0 rounded-full px-3 py-1 text-[10px] font-extrabold uppercase text-white"
                  style={{ backgroundColor: protectionControlState.statusColor }}
                >
                  {protectionControlState.statusLabel}
                </span>
              </div>

              <label className="flex items-center justify-between gap-4 p-3 rounded-xl bg-[#F8FAF9] border border-[#E8ECE9]">
                <span>
                  <span className="block text-sm font-bold text-[#1D302B]">Master protection</span>
                  <span className="block text-[11px] text-[#71807B] mt-0.5">
                    Turn off to stop all services and reject new remote starts.
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={protectionControlState.masterOn}
                  onChange={(event) => void setProtectionMaster(event.target.checked)}
                  className="w-5 h-5 accent-[#0A9B70] shrink-0"
                  aria-label="Master protection"
                />
              </label>

              <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
                {([
                  {
                    key: 'heartbeatOn',
                    label: 'Heartbeat sync',
                    description: 'Foreground device sync and command wake.',
                  },
                  {
                    key: 'cameraOn',
                    label: 'Camera',
                    description: 'Allows approved camera requests while KidGuard is open.',
                  },
                  {
                    key: 'microphoneOn',
                    label: 'Microphone',
                    description: 'Allows approved microphone requests while KidGuard is open.',
                  },
                  {
                    key: 'mirrorOn',
                    label: 'Screen sharing',
                    description: 'Android asks for screen-capture consent each session.',
                  },
                  {
                    key: 'locationOn',
                    label: 'Location sync',
                    description: 'Allows location sync when requested.',
                  },
                ] as const).map(({ key, label, description }) => (
                  <label
                    key={key}
                    className="flex items-center justify-between gap-3 p-3 rounded-xl border bg-white border-[#E8ECE9]"
                  >
                    <span>
                      <span className="block text-xs font-bold text-[#1D302B]">{label}</span>
                      <span className="block text-[10px] text-[#71807B] mt-0.5">{description}</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={protectionControlState[key]}
                      onChange={(event) => void applyProtectionSubSwitches(
                        protectionControlState,
                        { [key]: event.target.checked }
                      )}
                      className="w-4 h-4 accent-[#0A9B70] shrink-0"
                      aria-label={label}
                    />
                  </label>
                ))}
              </div>
              {protectionControlState.lastError && (
                <p className="mt-3 text-xs font-semibold text-amber-800" role="status">
                  {protectionControlState.lastError}
                </p>
              )}
            </section>
          )}

          <div className="bg-white rounded-3xl p-6 sm:p-8 border border-[#E4E9E5] shadow-xl text-center space-y-5">
            <div className="w-20 h-20 rounded-full bg-emerald-50 text-[#0A9B70] flex items-center justify-center mx-auto border-4 border-emerald-100/50">
              <Shield className="w-10 h-10" />
            </div>

            <div>
              <h3 className="text-xl font-black text-[#1D302B] tracking-tight">Device Protected</h3>
              <p className="text-sm text-[#71807B] mt-1.5">
                Supervision services and telemetry synchronization are running for this device.
              </p>
            </div>

            <div className="pt-3 border-t border-[#F1F5F2] flex flex-col gap-2.5">
              <div className="flex items-center justify-between text-xs font-bold text-[#71807B] bg-[#F8FAF9] p-3 rounded-2xl border border-[#E8ECE9]">
                <div className="flex items-center gap-2">
                  <div className={`w-2 h-2 rounded-full ${
                    heartbeatServiceActive ? 'bg-emerald-500 animate-pulse' : 'bg-neutral-400'
                  }`} />
                  <span>Background Monitoring</span>
                </div>
                <span className={heartbeatServiceActive ? 'text-[#0A9B70]' : 'text-neutral-500'}>
                  {heartbeatServiceActive ? 'ACTIVE' : 'WAITING'}
                </span>
              </div>

              <div className="flex items-center justify-between text-xs font-bold text-[#71807B] bg-[#F8FAF9] p-3 rounded-2xl border border-[#E8ECE9]">
                <div className="flex items-center gap-2">
                  <div className={`w-2 h-2 rounded-full ${
                    protectionControlState?.masterOn && protectionControlState.locationOn
                      ? 'bg-blue-500 animate-pulse'
                      : 'bg-neutral-400'
                  }`} />
                  <span>Safe GPS Tracking</span>
                </div>
                <span className={
                  protectionControlState?.masterOn && protectionControlState.locationOn
                    ? 'text-blue-600'
                    : 'text-neutral-500'
                }>
                  {protectionControlState?.masterOn && protectionControlState.locationOn ? 'ENABLED' : 'OFF'}
                </span>
              </div>

              {childStreamStatus.toLowerCase().includes('denied') && (
                <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 text-xs text-left">
                  <p className="font-bold mb-1">Access Denied</p>
                  <p>Reset browser site permissions via the address bar icon and refresh.</p>
                </div>
              )}

              <button
                onClick={async () => {
                  try {
                    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
                    stream.getTracks().forEach((t) => t.stop());
                    setChildStreamStatus('Access active');
                    showToast('Camera & Mic permissions granted!');
                  } catch (err: any) {
                    const friendly = err.name === 'NotAllowedError' ? 'Permission denied' : err.message;
                    setChildStreamStatus(`Error: ${friendly}`);
                    showToast(`Error: ${friendly}`);
                  }
                }}
                className="w-full py-3 rounded-2xl bg-[#0A9B70] text-white text-xs font-bold hover:bg-[#087957] transition-colors shadow-sm"
              >
                Grant Camera & Mic Access
              </button>
            </div>
          </div>

          <div className="bg-white rounded-3xl p-6 border border-[#E4E9E5] shadow-xs">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-xs font-black text-[#1D302B] tracking-widest uppercase">LATEST SYSTEM ALERTS</h3>
              <Bell className="w-4 h-4 text-[#71807B]" />
            </div>

            <div className="space-y-3">
              <div className="p-3 rounded-2xl bg-emerald-50/50 border border-emerald-100 flex items-start gap-3">
                <div className="w-8 h-8 rounded-xl bg-white flex items-center justify-center shadow-xs shrink-0">
                  <Shield className="w-4 h-4 text-[#0A9B70]" />
                </div>
                <div>
                  <p className="text-[11px] font-bold text-[#1D302B]">Security Sync Active</p>
                  <p className="text-[10px] text-[#71807B]">Battery: {batteryLevel}% • Voltage: {batteryVoltage}V</p>
                </div>
              </div>
              <div className="p-3 rounded-2xl bg-indigo-50/50 border border-indigo-100 flex items-start gap-3">
                <div className="w-8 h-8 rounded-xl bg-white flex items-center justify-center shadow-xs shrink-0">
                  <Radio className="w-4 h-4 text-indigo-600" />
                </div>
                <div>
                  <p className="text-[11px] font-bold text-[#1D302B]">Background Service Running</p>
                  <p className="text-[10px] text-[#71807B]">Continuous protection active for {childHardwareId}</p>
                </div>
              </div>
            </div>
          </div>

          {/* Active Background Services */}
          <div className="space-y-2.5 pt-2">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-xs font-extrabold text-[#71807B] tracking-wider uppercase">
                ACTIVE BACKGROUND SERVICES
              </h3>
              <span className="text-[10px] text-[#71807B]">Android 14 Foreground Types</span>
            </div>

            {/* Screen Mirror */}
            <div className={`bg-white rounded-2xl p-4 border transition-all ${screenMirrorActive ? 'border-[#0A9B70] shadow-sm' : 'border-[#E4E9E5]'}`}>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 w-full">
                  <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${screenMirrorActive ? 'bg-indigo-100 text-indigo-700' : 'bg-neutral-100 text-neutral-500'}`}>
                    <ScreenShare className="w-5 h-5" />
                  </div>
                  <div className="w-full">
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-sm font-bold text-[#1D302B]">Screen Mirroring Service</h4>
                      <span className={`px-2 py-0.5 rounded-md text-[9px] font-extrabold uppercase ${screenMirrorActive ? 'bg-[#ECFDF5] border border-[#A7F3D0] text-[#065F46] animate-pulse' : 'bg-neutral-100 text-neutral-500'}`}>
                        {screenMirrorActive ? 'ACTIVE' : 'STANDBY'}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#71807B] mt-0.5">
                      MediaProjection foreground capture to /devices/{childHardwareId}/screen
                    </p>
                    {childScreenStatus && (
                      <p className="mt-2 text-[10px] text-[#71807B]">{childScreenStatus}</p>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Camera Stream */}
            <div className={`bg-white rounded-2xl p-4 border transition-all ${cameraStreamActive ? 'border-[#0A9B70] shadow-sm' : 'border-[#E4E9E5]'}`}>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 w-full">
                  <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${cameraStreamActive ? 'bg-emerald-100 text-[#0A9B70]' : 'bg-neutral-100 text-neutral-500'}`}>
                    <Video className="w-5 h-5" />
                  </div>
                  <div className="w-full">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <h4 className="text-sm font-bold text-[#1D302B]">Remote Camera Stream</h4>
                      <div className="flex items-center gap-2">
                        <span className="px-2 py-0.5 rounded-md bg-neutral-100 border border-neutral-200 text-neutral-700 text-[9px] font-extrabold uppercase">
                          {cameraFacing === 'user' ? 'FRONT LENS' : 'BACK LENS'}
                        </span>
                        <span className={`px-2 py-0.5 rounded-md text-[9px] font-extrabold uppercase ${cameraStreamActive ? 'bg-[#ECFDF5] border border-[#A7F3D0] text-[#065F46] animate-pulse' : 'bg-neutral-100 text-neutral-500'}`}>
                          {cameraStreamActive ? 'ACTIVE' : 'STANDBY'}
                        </span>
                      </div>
                    </div>
                    <p className="text-[11px] text-[#71807B] mt-0.5">
                      Live WebRTC camera stream linked to /devices/{childHardwareId}/stream
                    </p>
                    {cameraStreamActive && childStreamStatus && (
                      <p className="mt-2 text-[10px] text-[#71807B]">{childStreamStatus}</p>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* WebRTC Audio Stream */}
            <div className={`bg-white rounded-2xl p-4 border transition-all ${audioStreamActive ? 'border-[#0A9B70] shadow-sm' : 'border-[#E4E9E5]'}`}>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 w-full">
                  <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${audioStreamActive ? 'bg-pink-100 text-pink-600' : 'bg-neutral-100 text-neutral-500'}`}>
                    <Mic className="w-5 h-5" />
                  </div>
                  <div className="w-full">
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-sm font-bold text-[#1D302B]">One-Way Audio Stream</h4>
                      <span className={`px-2 py-0.5 rounded-md text-[9px] font-extrabold uppercase ${audioStreamActive ? 'bg-[#FDF2F8] border border-[#FBCFE8] text-[#BE185D] animate-pulse' : 'bg-neutral-100 text-neutral-500'}`}>
                        {audioStreamActive ? 'ACTIVE' : 'STANDBY'}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#71807B] mt-0.5">
                      WebRTC audio signaling via /devices/{childHardwareId}/audio
                    </p>
                    {audioSignalingStatus && (
                      <p className="text-[10px] font-semibold text-[#0A9B70] mt-1">{audioSignalingStatus}</p>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Guardian Info */}
          <div className="bg-white rounded-2xl p-5 border border-[#E4E9E5] shadow-xs">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-extrabold text-[#71807B] uppercase tracking-wider">
                PRIMARY GUARDIAN CONTACT
              </span>
              <span className="px-2.5 py-0.5 rounded-full bg-[#ECFDF5] text-[#065F46] text-[10px] font-bold">
                Verified & Synced
              </span>
            </div>
            <div className="mt-3.5 flex items-center gap-3">
              <div className="w-11 h-11 rounded-full bg-[#0A9B70]/15 text-[#0A9B70] flex items-center justify-center font-extrabold text-sm">
                SM
              </div>
              <div>
                <h4 className="text-sm font-bold text-[#1D302B]">{guardian.name}</h4>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#71807B] mt-0.5">
                  <span className="flex items-center gap-1">
                    <Phone className="w-3 h-3 text-[#0A9B70]" />
                    {guardian.phone}
                  </span>
                  <span className="flex items-center gap-1">
                    <Mail className="w-3 h-3 text-neutral-400" />
                    {guardian.email}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </main>
      </div>
    );
  }

  // ----------------------------------------------------
  // Parent Console View
  // ----------------------------------------------------
  const onlineCount = liveDevices.filter((d) => d.isOnline).length;
  const cameraModalDevice = activeStreamingDevice || (currentSection === 'camera' ? selectedDevice : null);

  return (
    <div className="min-h-screen bg-[#F4F6F4] flex flex-col">
      {toastMessage && (
        <div className="fixed top-5 z-50 right-5 bg-[#192723] text-white text-xs font-semibold px-4 py-2.5 rounded-full shadow-lg flex items-center gap-2 border border-emerald-500/30">
          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
          <span>{toastMessage}</span>
        </div>
      )}

      <div className="w-full bg-[#192723] text-white px-4 sm:px-6 py-2 border-b border-emerald-950 flex items-center justify-between text-xs z-40">
        <div className="flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
          <span className="font-bold">
            Device Mode: <span className="text-[#34D399]">Parent Console</span>
          </span>
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={handleSwitchRole}
            className="text-xs bg-white/10 hover:bg-white/20 px-2.5 py-1 rounded-md text-emerald-300 font-bold transition-colors"
          >
            ⇄ Switch to Child Client
          </button>
          <button onClick={handleSignOut} className="text-neutral-400 hover:text-white" title="Sign Out">
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="flex flex-1">
        <Sidebar
          currentSection={currentSection}
          onSelectSection={setCurrentSection}
          onlineCount={onlineCount}
          onResetAll={handleClearAllDevices}
        />

        <div className="flex-1 p-6 md:p-8 max-w-7xl mx-auto w-full space-y-6">
          <Header
            currentSection={currentSection}
            parentEmail={currentUser?.email || 'parent@kidguard.family'}
            onSignOut={handleSignOut}
            onOpenAuth={() => setIsAuthModalOpen(true)}
            onOpenAddChild={() => setIsAddChildModalOpen(true)}
            deviceCount={liveDevices.length}
          />

          {commandFeedback && (
            <div
              role="status"
              className={`flex items-start gap-3 rounded-xl border px-4 py-3 text-sm ${
                commandFeedback.status === 'failed' || commandFeedback.error
                  ? 'border-rose-200 bg-rose-50 text-rose-900'
                  : commandFeedback.status === 'pending'
                  ? 'border-amber-200 bg-amber-50 text-amber-900'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-900'
              }`}
            >
              {commandFeedback.status === 'failed' || commandFeedback.error ? (
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              ) : commandFeedback.status === 'pending' ? (
                <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              )}
              <div>
                <p className="font-bold">
                  {commandFeedback.command}: {commandFeedback.status}
                </p>
                {commandFeedback.error && <p className="mt-1 text-xs">{commandFeedback.error}</p>}
                {commandFeedback.status === 'accepted' && !commandFeedback.error && (
                  <p className="mt-1 text-xs">Android accepted the service-start request; this does not confirm the stream is active.</p>
                )}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="bg-white rounded-2xl p-4 border border-[#E4E9E5] flex items-center justify-between">
              <div>
                <span className="text-[11px] font-bold text-[#71807B] uppercase">Paired Devices</span>
                <p className="text-2xl font-extrabold text-[#1D302B] mt-0.5">{liveDevices.length}</p>
              </div>
              <Smartphone className="w-6 h-6 text-[#0A9B70]" />
            </div>
            <div className="bg-white rounded-2xl p-4 border border-[#E4E9E5] flex items-center justify-between">
              <div>
                <span className="text-[11px] font-bold text-[#71807B] uppercase">Online Now</span>
                <p className="text-2xl font-extrabold text-emerald-600 mt-0.5">{onlineCount}</p>
              </div>
              <Activity className="w-6 h-6 text-emerald-600" />
            </div>
            <div className="bg-white rounded-2xl p-4 border border-[#E4E9E5] flex items-center justify-between">
              <div>
                <span className="text-[11px] font-bold text-[#71807B] uppercase">Active Target</span>
                <p className="text-sm font-extrabold text-[#1D302B] mt-1 truncate max-w-[170px]">
                  {selectedDevice?.deviceModelName || 'None Selected'}
                </p>
              </div>
              <Shield className="w-6 h-6 text-indigo-600" />
            </div>
          </div>

          {currentSection === 'devices' && (
            <div className="space-y-4">
              {liveDevices.length === 0 ? (
                <div className="text-center py-16 bg-white rounded-2xl border border-[#E4E9E5] p-8">
                  <div className="w-14 h-14 rounded-full bg-emerald-50 text-[#0A9B70] flex items-center justify-center mx-auto mb-4">
                    <Smartphone className="w-7 h-7" />
                  </div>
                  <h3 className="text-lg font-extrabold text-[#1D302B]">Enter binding code to connect device</h3>
                  <p className="text-xs text-[#71807B] max-w-sm mx-auto mt-1 mb-5">
                    No active child devices linked yet. Open the Child Protection Client to get a pairing code.
                  </p>
                  <button
                    onClick={() => setIsAddChildModalOpen(true)}
                    className="px-4 py-2.5 rounded-xl text-xs font-bold bg-[#0A9B70] text-white hover:bg-[#087957] transition-colors"
                  >
                    Pair Device with Code
                  </button>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3 bg-white px-4 py-3 rounded-xl border border-[#E4E9E5]">
                    <div className="flex items-center gap-3">
                      <button
                        onClick={handleSelectAll}
                        className="flex items-center gap-2 text-xs font-bold text-[#1D302B] hover:text-[#0A9B70]"
                      >
                        <div
                          className={`w-4 h-4 rounded border flex items-center justify-center ${
                            selectedChildIds.length === filteredDevices.length && filteredDevices.length > 0
                              ? 'bg-[#0A9B70] border-[#0A9B70] text-white'
                              : 'bg-white border-neutral-300'
                          }`}
                        >
                          {selectedChildIds.length === filteredDevices.length && filteredDevices.length > 0 && (
                            <Check className="w-2.5 h-2.5" />
                          )}
                        </div>
                        <span>Select All ({filteredDevices.length})</span>
                      </button>

                      {selectedChildIds.length > 0 && (
                        <button
                          onClick={handleBulkDelete}
                          disabled={isBulkDeleting}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-xs font-bold disabled:opacity-50"
                        >
                          {isBulkDeleting ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Delete className="w-3.5 h-3.5" />
                          )}
                          <span>Delete Selected ({selectedChildIds.length})</span>
                        </button>
                      )}
                    </div>

                    <div className="relative w-full sm:w-60">
                      <Search className="w-3.5 h-3.5 text-[#71807B] absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Search model or device ID..."
                        className="w-full h-8 pl-8 pr-3 text-xs bg-[#F9FAF9] border border-[#E4E9E5] rounded-lg focus:border-[#0A9B70] outline-none"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                    {filteredDevices.map((device) => (
                      <DeviceCard
                        key={device.childId}
                        device={device}
                        isSelected={selectedChildIds.includes(device.childId)}
                        onToggleSelection={toggleDeviceSelection}
                        onOpenLiveStream={(dev) => {
                          setSelectedDevice(dev);
                          setActiveStreamingDevice(dev);
                        }}
                        onOpenLocation={(dev) => {
                          setSelectedDevice(dev);
                          setCurrentSection('location');
                        }}
                        onUnlink={handleUnlinkDevice}
                      />
                    ))}
                  </div>
                </>
              )}
            </div>
          )}

          {currentSection === 'location' && (
            <LiveLocationView
              devices={liveDevices}
              selectedDevice={selectedDevice}
              onSelectDevice={setSelectedDevice}
            />
          )}

          {currentSection === 'mirroring' && (
            <ScreenMirrorView
              devices={liveDevices}
              selectedDevice={selectedDevice}
              onSelectDevice={setSelectedDevice}
              parentUid={currentUser?.uid || 'parent_console'}
            />
          )}

          {currentSection === 'notifications' && (
            <NotificationsView
              devices={liveDevices}
              selectedDevice={selectedDevice}
              onSelectDevice={setSelectedDevice}
            />
          )}

          {currentSection === 'calls' && (
            <CallLogsView
              devices={liveDevices}
              selectedDevice={selectedDevice}
              onSelectDevice={setSelectedDevice}
            />
          )}

          {currentSection === 'usage' && (
            <AppUsageView
              devices={liveDevices}
              selectedDevice={selectedDevice}
              onSelectDevice={setSelectedDevice}
            />
          )}
        </div>
      </div>

      {isAddChildModalOpen && (
        <AddChildModal onClose={() => setIsAddChildModalOpen(false)} onPair={handlePairChild} />
      )}

      {cameraModalDevice && (
        <LiveCameraModal
          device={cameraModalDevice}
          parentUid={currentUser?.uid || 'parent_console'}
          onClose={() => {
            setActiveStreamingDevice(null);
            if (currentSection === 'camera') setCurrentSection('devices');
          }}
        />
      )}

      {isAuthModalOpen && (
        <AuthModal
          onClose={() => setIsAuthModalOpen(false)}
          onSuccess={(u) => {
            setCurrentUser(u);
            setIsAuthenticated(true);
            setIsAuthModalOpen(false);
          }}
        />
      )}
    </div>
  );
};

export const App: React.FC = () => (
  <ConsoleErrorBoundary>
    <AppContent />
  </ConsoleErrorBoundary>
);

export default App;
