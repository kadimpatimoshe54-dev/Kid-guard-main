import '../../child_app/data/models/telemetry_payload.dart';

/// Real-Time Child Device Telemetry Model for Parent Console
/// Bound directly to Firebase Realtime Database node: `/devices/{deviceId}`
class ChildDevice {
  final String childId;
  final String deviceId;
  final String pairingCode;
  final String deviceModelName;
  final String platform;
  final String status;
  final bool isOnline;
  final int? lastSeen;
  final int? heartbeatAt;

  // Real-time battery telemetry (/devices/{deviceId}/telemetry/battery)
  final int batteryLevel;
  final bool isCharging;
  final String batteryState; // 'charging', 'discharging', 'full', 'unknown'
  final double batteryVoltage;
  final double batteryTemp;
  final String batteryHealth;
  final bool powerSaveMode;
  final int? batteryUpdatedAt;

  // Real-time live location (/devices/{deviceId}/location)
  final double latitude;
  final double longitude;
  final double accuracy;
  final double speed;
  final String address;
  final int? locationTimestamp;
  final bool hasValidGps;

  // Real WebRTC & Media Streaming States
  final bool isScreenMirroring;
  final bool isCameraStreaming;
  final bool isAudioStreaming;
  final String screenActiveApp;
  final int screenFps;
  final String cameraFacing;
  final String? screenFrameBase64;

  // Real Activity Lists from RTDB
  final List<NotificationPayload> notifications;
  final List<CallLogPayload> callLogs;
  final List<AppUsagePayload> appUsage;
  final List<Map<String, dynamic>> keywordAlerts;

  ChildDevice({
    required this.childId,
    required this.deviceId,
    required this.pairingCode,
    required this.deviceModelName,
    this.platform = 'android',
    this.status = 'paired',
    this.isOnline = true,
    this.lastSeen,
    this.heartbeatAt,
    this.batteryLevel = 100,
    this.isCharging = false,
    this.batteryState = 'unknown',
    this.batteryVoltage = 4.1,
    this.batteryTemp = 28.0,
    this.batteryHealth = 'Good (Li-ion)',
    this.powerSaveMode = false,
    this.batteryUpdatedAt,
    this.latitude = 0.0,
    this.longitude = 0.0,
    this.accuracy = 0.0,
    this.speed = 0.0,
    this.address = '',
    this.locationTimestamp,
    this.hasValidGps = false,
    this.isScreenMirroring = false,
    this.isCameraStreaming = false,
    this.isAudioStreaming = false,
    this.screenActiveApp = 'HomeScreen',
    this.screenFps = 12,
    this.cameraFacing = 'back',
    this.screenFrameBase64,
    this.notifications = const [],
    this.callLogs = const [],
    this.appUsage = const [],
    this.keywordAlerts = const [],
  });

  /// Factory constructor to parse real Firebase RTDB snapshot at `/devices/{key}`
  factory ChildDevice.fromMap(String key, Map<String, dynamic> data) {
    final telemetry = _asMap(data['telemetry']);
    final battery = _asMap(telemetry['battery']);
    final presence = _asMap(data['presence']);
    final location = _asMap(data['location']);

    final level = _asInt(
      battery['level'] ??
          battery['batteryLevel'] ??
          telemetry['batteryLevel'] ??
          data['batteryLevel'],
      fallback: 100,
    );
    final charging = _asBool(
      battery['isCharging'] ??
          telemetry['isCharging'] ??
          data['isCharging'],
    );
    final state = battery['state'] ??
        battery['batteryState'] ??
        telemetry['batteryState'] ??
        data['batteryState'];
    final voltage = _asDouble(
      battery['voltage'] ?? battery['batteryVoltage'] ?? data['batteryVoltage'],
      fallback: 4.1,
    );
    final temperature = _asDouble(
      battery['temperature'] ?? battery['batteryTemp'] ?? data['batteryTemp'],
      fallback: 28.0,
    );
    final health =
        battery['health'] ?? battery['batteryHealth'] ?? data['batteryHealth'];
    final powerSave = _asBool(
      battery['powerSaveMode'] ??
          battery['isInPowerSaveMode'] ??
          telemetry['powerSaveMode'] ??
          data['powerSaveMode'],
    );
    final batteryUpdatedAt = _asNullableInt(
      battery['updatedAt'] ??
          battery['timestamp'] ??
          telemetry['updatedAt'] ??
          data['batteryUpdatedAt'],
    );

    final latitude = _asDouble(
      location['latitude'] ??
          location['lat'] ??
          data['latitude'] ??
          data['lat'],
    );
    final longitude = _asDouble(
      location['longitude'] ??
          location['lng'] ??
          data['longitude'] ??
          data['lng'],
    );
    final accuracy = _asDouble(
      location['accuracy'] ??
          location['acc'] ??
          data['accuracy'] ??
          data['acc'],
    );
    final speed = _asDouble(
      location['speed'] ?? location['spd'] ?? data['speed'] ?? data['spd'],
    );
    final address =
        location['address']?.toString() ??
        location['addr']?.toString() ??
        data['address']?.toString() ??
        data['addr']?.toString() ??
        '';
    final locationTimestamp = _asNullableInt(
      location['timestamp'] ??
          location['locTimestamp'] ??
          location['locationTimestamp'] ??
          data['locTimestamp'] ??
          data['locationTimestamp'],
    );
    final validGps = location['validGps'] ??
        location['hasValidGps'] ??
        data['validGps'] ??
        data['hasValidGps'];

    final online = _asBool(data['online'] ?? presence['online']);
    final lastSeen = _asTimestampMillis(presence['lastSeen'] ?? data['lastSeen']);
    final heartbeatAt = <dynamic>[
      data['lastHeartbeat'],
      presence['heartbeatAt'],
      data['heartbeatAt'],
      data['ts'],
      presence['lastSeen'],
      data['lastSeen'],
      data['timestamp'],
    ]
        .map(_asTimestampMillis)
        .whereType<int>()
        .fold<int?>(null, (latest, timestamp) =>
            latest == null || timestamp > latest ? timestamp : latest);
    final heartbeatAge = heartbeatAt == null
        ? null
        : DateTime.now().millisecondsSinceEpoch - heartbeatAt;
    final isLive = online &&
        heartbeatAge != null &&
        heartbeatAge >= -5000 &&
        heartbeatAge <= 60000;
    final audioStreaming = _asBool(
      data['audioStreaming'] ?? data['isAudioStreaming'],
    );
    final screenApp =
        data['screenApp']?.toString() ??
        data['screenActiveApp']?.toString() ??
        'HomeScreen';
    final screenFpsVal = _asInt(
      data['screenFpsVal'] ?? data['screenFps'],
      fallback: 12,
    );
    final camFacing = data['camFacing']?.toString() ??
        data['cameraFacing']?.toString() ??
        'back';
    final screenFrame = data['screenFrame']?.toString() ??
        data['screenFrameBase64']?.toString();

    // 6. Dynamic Activity Lists
    final notifsList = _parseNotifications(data['notifications']);
    final callsList = _parseCallLogs(data['callLogs']);
    final usageList = _parseAppUsage(data['appUsage']);
    final keywordAlertsList = _parseKeywordAlerts(data['keywordAlerts']);

    final code = key;
    final model = data['deviceModelName']?.toString() ??
        data['deviceName']?.toString() ??
        telemetry['deviceModelName']?.toString() ??
        "Child's Device";

    return ChildDevice(
      childId: data['deviceId']?.toString() ?? key,
      deviceId: data['deviceId']?.toString() ?? key,
      pairingCode: code,
      deviceModelName: model,
      platform: data['platform']?.toString() ?? 'android',
      status: data['status']?.toString() ?? 'paired',
      isOnline: isLive,
      lastSeen: lastSeen,
      heartbeatAt: heartbeatAt,
      batteryLevel: level >= 0 ? level : 0,
      isCharging: charging,
      batteryState: state?.toString() ?? 'unknown',
      batteryVoltage: voltage,
      batteryTemp: temperature,
      batteryHealth: health?.toString() ?? 'Good (Li-ion)',
      powerSaveMode: powerSave,
      batteryUpdatedAt: batteryUpdatedAt,
      latitude: latitude,
      longitude: longitude,
      accuracy: accuracy,
      speed: speed,
      address: address,
      locationTimestamp: locationTimestamp,
      hasValidGps: validGps == null
          ? latitude != 0.0 || longitude != 0.0
          : _asBool(validGps),
      isScreenMirroring: _asBool(
        data['screenSharing'] ?? data['isScreenMirroring'],
      ),
      isCameraStreaming: _asBool(
        data['camStreaming'] ?? data['isCameraStreaming'],
      ),
      isAudioStreaming: audioStreaming,
      screenActiveApp: screenApp,
      screenFps: screenFpsVal,
      cameraFacing: camFacing,
      screenFrameBase64: screenFrame,
      notifications: notifsList,
      callLogs: callsList,
      appUsage: usageList,
      keywordAlerts: keywordAlertsList,
    );
  }

  static Map<String, dynamic> _asMap(dynamic value) {
    if (value is Map<String, dynamic>) return value;
    if (value is Map) return Map<String, dynamic>.from(value);
    return const {};
  }

  static bool _asBool(dynamic value, {bool fallback = false}) {
    if (value is bool) return value;
    if (value is num) return value != 0;
    if (value is String) {
      final normalized = value.toLowerCase();
      if (normalized == 'true' || normalized == '1') return true;
      if (normalized == 'false' || normalized == '0') return false;
    }
    return fallback;
  }

  static int _asInt(dynamic value, {required int fallback}) {
    if (value is int) return value;
    if (value is num) return value.toInt();
    return int.tryParse(value?.toString() ?? '') ?? fallback;
  }

  static int? _asNullableInt(dynamic value) {
    if (value is int) return value;
    if (value is num) return value.toInt();
    return int.tryParse(value?.toString() ?? '');
  }

  static int? _asTimestampMillis(dynamic value) {
    final numeric = _asNullableInt(value);
    final timestamp = numeric ??
        (value is String ? DateTime.tryParse(value)?.millisecondsSinceEpoch : null);
    if (timestamp == null) return null;
    return timestamp < 1000000000000 ? timestamp * 1000 : timestamp;
  }

  static double _asDouble(dynamic value, {double fallback = 0.0}) {
    if (value is num) return value.toDouble();
    return double.tryParse(value?.toString() ?? '') ?? fallback;
  }

  static List<Map<String, dynamic>> _parseKeywordAlerts(dynamic raw) {
    if (raw == null) return const [];
    final list = <Map<String, dynamic>>[];
    if (raw is List) {
      for (final item in raw) {
        if (item is Map) {
          list.add(Map<String, dynamic>.from(item));
        }
      }
    } else if (raw is Map) {
      for (final item in raw.values) {
        if (item is Map) {
          list.add(Map<String, dynamic>.from(item));
        }
      }
    }
    // Sort newest first
    list.sort((a, b) => (b['timestamp'] as int? ?? 0).compareTo(a['timestamp'] as int? ?? 0));
    return list;
  }
// ... [existing _parseMethods]

  static List<NotificationPayload> _parseNotifications(dynamic raw) {
    if (raw == null) return const [];
    final list = <NotificationPayload>[];
    if (raw is List) {
      for (final item in raw) {
        if (item is Map) {
          list.add(NotificationPayload.fromJson(Map<String, dynamic>.from(item)));
        }
      }
    } else if (raw is Map) {
      for (final item in raw.values) {
        if (item is Map) {
          list.add(NotificationPayload.fromJson(Map<String, dynamic>.from(item)));
        }
      }
    }
    // Sort newest first
    list.sort((a, b) => b.timestamp.compareTo(a.timestamp));
    return list;
  }

  static List<CallLogPayload> _parseCallLogs(dynamic raw) {
    if (raw == null) return const [];
    final list = <CallLogPayload>[];
    if (raw is List) {
      for (final item in raw) {
        if (item is Map) {
          list.add(CallLogPayload.fromJson(Map<String, dynamic>.from(item)));
        }
      }
    } else if (raw is Map) {
      for (final item in raw.values) {
        if (item is Map) {
          list.add(CallLogPayload.fromJson(Map<String, dynamic>.from(item)));
        }
      }
    }
    list.sort((a, b) => b.timestamp.compareTo(a.timestamp));
    return list;
  }

  static List<AppUsagePayload> _parseAppUsage(dynamic raw) {
    if (raw == null) return const [];
    final list = <AppUsagePayload>[];
    if (raw is List) {
      for (final item in raw) {
        if (item is Map) {
          list.add(AppUsagePayload.fromJson(Map<String, dynamic>.from(item)));
        }
      }
    } else if (raw is Map) {
      for (final item in raw.values) {
        if (item is Map) {
          list.add(AppUsagePayload.fromJson(Map<String, dynamic>.from(item)));
        }
      }
    }
    list.sort((a, b) => b.hoursUsed.compareTo(a.hoursUsed));
    return list;
  }
}
