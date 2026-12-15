import 'package:flutter_test/flutter_test.dart';
import 'package:kidguard_child/parent_app/models/child_device.dart';

void main() {
  group('ChildDevice.fromMap', () {
    test('parses nested Firebase telemetry, presence, and location nodes', () {
      final device = ChildDevice.fromMap('pairing-code', {
        'telemetry': {
          'deviceModelName': 'Pixel',
          'battery': {
            'level': 73,
            'isCharging': true,
            'state': 'charging',
            'voltage': 4.2,
            'temperature': 32.5,
            'health': 'Good',
            'powerSaveMode': true,
            'updatedAt': 1700000000000,
          },
        },
        'presence': {
          'online': false,
          'lastSeen': 1699999999000,
          'heartbeatAt': 1699999998000,
        },
        'location': {
          'latitude': 37.5,
          'longitude': -122.2,
          'accuracy': 5.0,
          'speed': 1.5,
          'address': 'Test address',
          'timestamp': 1700000001000,
        },
        'screenSharing': 'true',
        'camStreaming': 1,
      });

      expect(device.deviceModelName, 'Pixel');
      expect(device.isOnline, isFalse);
      expect(device.lastSeen, 1699999999000);
      expect(device.heartbeatAt, 1699999998000);
      expect(device.batteryLevel, 73);
      expect(device.isCharging, isTrue);
      expect(device.batteryState, 'charging');
      expect(device.batteryVoltage, 4.2);
      expect(device.batteryTemp, 32.5);
      expect(device.batteryHealth, 'Good');
      expect(device.powerSaveMode, isTrue);
      expect(device.batteryUpdatedAt, 1700000000000);
      expect(device.latitude, 37.5);
      expect(device.longitude, -122.2);
      expect(device.accuracy, 5.0);
      expect(device.speed, 1.5);
      expect(device.address, 'Test address');
      expect(device.locationTimestamp, 1700000001000);
      expect(device.hasValidGps, isTrue);
      expect(device.isScreenMirroring, isTrue);
      expect(device.isCameraStreaming, isTrue);
    });

    test('supports flat aliases and leaves missing timestamps null', () {
      final device = ChildDevice.fromMap('pairing-code', {
        'batteryLevel': '61',
        'isCharging': 'false',
        'batteryUpdatedAt': '1700000000000',
        'lat': '10.5',
        'lng': '20.5',
        'acc': '8',
        'spd': '2.5',
        'addr': 'Flat address',
        'locTimestamp': '1700000001000',
        'hasValidGps': true,
        'isScreenMirroring': true,
        'isCameraStreaming': true,
      });

      expect(device.batteryLevel, 61);
      expect(device.isCharging, isFalse);
      expect(device.batteryUpdatedAt, 1700000000000);
      expect(device.latitude, 10.5);
      expect(device.longitude, 20.5);
      expect(device.accuracy, 8.0);
      expect(device.speed, 2.5);
      expect(device.address, 'Flat address');
      expect(device.locationTimestamp, 1700000001000);
      expect(device.hasValidGps, isTrue);
      expect(device.isScreenMirroring, isTrue);
      expect(device.isCameraStreaming, isTrue);

      final emptyDevice = ChildDevice.fromMap('empty', {});
      expect(emptyDevice.batteryUpdatedAt, isNull);
      expect(emptyDevice.locationTimestamp, isNull);
      expect(emptyDevice.lastSeen, isNull);
      expect(emptyDevice.heartbeatAt, isNull);
    });

    test('uses nested presence online state when the root field is absent', () {
      final device = ChildDevice.fromMap('device-id', {
        'presence': {
          'online': true,
          'heartbeatAt': DateTime.now().millisecondsSinceEpoch,
        },
      });

      expect(device.isOnline, isTrue);
    });

    test('allows a delayed heartbeat within the 60-second stale window', () {
      final now = DateTime.now().millisecondsSinceEpoch;
      final device = ChildDevice.fromMap('device-id', {
        'online': true,
        'lastHeartbeat': now - 50000,
      });

      expect(device.isOnline, isTrue);
    });

    test('marks a heartbeat older than 60 seconds offline', () {
      final now = DateTime.now().millisecondsSinceEpoch;
      final device = ChildDevice.fromMap('device-id', {
        'online': true,
        'lastHeartbeat': now - 61000,
      });

      expect(device.isOnline, isFalse);
    });

    test('does not expose a stored one-time code as the live device identifier', () {
      final device = ChildDevice.fromMap('DEV_CHILDUID', {
        'deviceId': 'DEV_CHILDUID',
        'pairingCode': 'FG-ABC123',
      });

      expect(device.deviceId, 'DEV_CHILDUID');
      expect(device.pairingCode, 'DEV_CHILDUID');
    });
  });
}
