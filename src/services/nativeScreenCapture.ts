import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export interface NativeScreenCaptureStatus {
  status:
    | 'starting'
    | 'started'
    | 'reconnecting'
    | 'reconnected'
    | 'stopped'
    | 'task_removed'
    | 'denied'
    | 'error';
  message?: string;
}

export interface NativeScreenCaptureFrame {
  dataUrl: string;
  timestamp: number;
}

export interface NativeCameraServiceStatus {
  status: string;
  mode?: 'camera' | 'audio' | 'screen';
  message?: string;
  commandId?: string;
  cameraFacing?: string;
}

export interface NativeStreamingOptions {
  deviceId: string;
  parentUid?: string;
  uid: string;
  apiKey: string;
  databaseURL: string;
  refreshToken: string;
  iceServers: string;
  cameraFacing?: string;
  requireAudioPermission?: boolean;
}

export interface NativeHeartbeatOptions {
  deviceId: string;
  pairingCode: string;
  uid: string;
  parentUid?: string;
  idToken: string;
  refreshToken: string;
  apiKey: string;
  databaseURL: string;
  iceServers?: string;
}

export interface NativeSwitchCameraOptions {
  deviceId: string;
  cameraFacing: 'front' | 'back';
  commandId?: string;
}

export interface NativeActiveStreams {
  camera: boolean;
  audio: boolean;
  screen: boolean;
}

export interface NativeProtectionControlState {
  masterOn: boolean;
  heartbeatOn: boolean;
  cameraOn: boolean;
  microphoneOn: boolean;
  mirrorOn: boolean;
  locationOn: boolean;
  statusLabel: string;
  statusColor: string;
  lastError: string;
}

export interface NativeBackgroundSetupStatus {
  batteryOptimizationIgnored: boolean;
  cameraGranted: boolean;
  microphoneGranted: boolean;
  locationGranted: boolean;
  locationAlwaysGranted: boolean;
  notificationsGranted: boolean;
}

interface NativeScreenCapturePlugin {
  requestCameraNotificationPermission(): Promise<{ granted: boolean }>;
  requestStreamingPermissions(): Promise<{ granted: boolean }>;
  requestAudioPermission(): Promise<{ granted: boolean }>;
  requestLocationPermission(): Promise<{ granted: boolean }>;
  getBackgroundSetupStatus(): Promise<NativeBackgroundSetupStatus>;
  getHeartbeatServiceStatus(): Promise<{ active: boolean }>;
  getProtectionControlState(): Promise<NativeProtectionControlState>;
  setProtectionMaster(options: { enabled: boolean }): Promise<NativeProtectionControlState>;
  applyProtectionSubSwitches(options: {
    heartbeat: boolean;
    camera: boolean;
    microphone: boolean;
    mirror: boolean;
    location: boolean;
  }): Promise<NativeProtectionControlState>;
  requestBatteryOptimizationExemption(): Promise<void>;
  openAppSettings(): Promise<void>;
  startHeartbeatService(options: NativeHeartbeatOptions): Promise<void>;
  stopHeartbeatService(): Promise<void>;
  stopAllChildServices(): Promise<void>;
  startCameraService(options: NativeStreamingOptions): Promise<void>;
  startAudioService(options: NativeStreamingOptions): Promise<void>;
  stopCameraService(): Promise<void>;
  stopAudioService(): Promise<void>;
  getActiveStreams(options: { deviceId: string }): Promise<NativeActiveStreams>;
  switchCamera(options: NativeSwitchCameraOptions): Promise<void>;
  startCapture(options: NativeStreamingOptions): Promise<{ started: boolean; status: string }>;
  stopCapture(): Promise<void>;
  addListener(
    eventName: 'cameraStatus',
    listener: (event: NativeCameraServiceStatus) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'status',
    listener: (event: NativeScreenCaptureStatus) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'frame',
    listener: (event: NativeScreenCaptureFrame) => void
  ): Promise<PluginListenerHandle>;
}

export const NativeScreenCapture = registerPlugin<NativeScreenCapturePlugin>('NativeScreenCapture');
