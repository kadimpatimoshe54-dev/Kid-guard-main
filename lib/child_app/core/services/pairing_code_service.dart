import 'dart:math';
import 'package:firebase_database/firebase_database.dart';
import 'package:flutter/foundation.dart';
import '../../../auth/auth_service.dart';

class PairingCodeService {
  static const int codeLength = 6;
  static const String tag = 'PairingCodeService';
  static const String _characters = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ';

  /// Generates a cryptographically secure, one-time FG pairing code.
  static String generateCode() {
    final random = Random.secure();
    final suffix = List.generate(
      codeLength,
      (_) => _characters[random.nextInt(_characters.length)],
    ).join();
    return 'FG-$suffix';
  }

  /// Creates a pending code and publishes its temporary aliases.
  static Future<String?> createChildBinding({
    required String deviceId,
    required String uid,
  }) async {
    try {
      final user = await AuthService().ensureAuthenticatedUser();
      if (user.uid != uid || deviceId != 'DEV_${uid.toUpperCase()}') {
        throw StateError('The stable device ID must belong to the signed-in child.');
      }

      final database = FirebaseDatabase.instance;
      final root = database.ref();
      final stableSnapshot = await root.child('devices/$deviceId').get();
      final stable = stableSnapshot.value;
      if (stable is Map && stable['parentUid'] is String &&
          (stable['parentUid'] as String).isNotEmpty) {
        throw StateError('The child device is already paired.');
      }

      final pendingSnapshot = await root
          .child('pending_binds')
          .orderByChild('childUid')
          .equalTo(uid)
          .get();
      final pending = pendingSnapshot.value;
      if (pending is Map) {
        for (final entry in pending.entries) {
          final code = entry.key.toString();
          if (entry.value is! Map) continue;
          final record = Map<String, dynamic>.from(entry.value as Map);
          if (record['status'] == 'pending_bind' &&
              record['deviceId'] == deviceId &&
              record['pairingCode'] == code) {
            return code;
          }
          if (record['childUid'] == uid) {
            await root.update({
              'pending_binds/$code': null,
              'devices/$code': null,
            });
          }
        }
      }

      for (var attempt = 0; attempt < 8; attempt++) {
        final code = generateCode();
        final reservation = await root.child('pending_binds/$code').runTransaction(
          (currentValue) => currentValue == null
              ? Transaction.success({
                  'deviceId': deviceId,
                  'childId': deviceId,
                  'childUid': uid,
                  'pairingCode': code,
                  'status': 'pending_bind',
                  'createdAt': DateTime.now().millisecondsSinceEpoch,
                })
              : Transaction.abort(),
          applyLocally: false,
        );
        if (!reservation.committed) continue;

        try {
          await root.update({
            'devices/$deviceId/deviceId': deviceId,
            'devices/$deviceId/childId': deviceId,
            'devices/$deviceId/childUid': uid,
            'devices/$deviceId/pairingCode': code,
            'devices/$deviceId/status': 'pending_bind',
            'user_pairing_codes/$uid': code,
          });
        } catch (_) {
          await root.child('pending_binds/$code').remove();
          rethrow;
        }
        return code;
      }
      throw StateError('Unable to reserve a unique pairing code.');
    } catch (error) {
      debugPrint('$tag: Error creating child binding: $error');
      return null;
    }
  }

  /// Resolves an unused FG code to its stable device ID.
  static Future<String?> findDeviceIdByCode(String enteredCode) async {
    try {
      final code = enteredCode.trim().toUpperCase();
      if (!RegExp(r'^FG-[A-Z0-9]{6}$').hasMatch(code)) return null;
      final snapshot =
          await FirebaseDatabase.instance.ref('pending_binds/$code').get();
      final raw = snapshot.value;
      if (raw is! Map) return null;
      final record = Map<String, dynamic>.from(raw);
      if (record['status'] != 'pending_bind' ||
          record['pairingCode'] != code ||
          record['deviceId'] is! String) {
        return null;
      }
      return record['deviceId'] as String;
    } catch (error) {
      debugPrint('$tag: Error finding device by code: $error');
      return null;
    }
  }

  /// Claims a pending code and removes all temporary code records atomically.
  static Future<bool> bindParentToDevice({
    required String deviceId,
    required String parentUid,
    required String enteredCode,
  }) async {
    try {
      final user = await AuthService().ensureAuthenticatedUser();
      if (user.uid != parentUid) {
        throw StateError('The parent UID must match the signed-in account.');
      }
      final code = enteredCode.trim().toUpperCase();
      if (!RegExp(r'^FG-[A-Z0-9]{6}$').hasMatch(code)) return false;

      final database = FirebaseDatabase.instance;
      final pendingRef = database.ref('pending_binds/$code');
      final snapshot = await pendingRef.get();
      if (snapshot.value is! Map) return false;
      final record = Map<String, dynamic>.from(snapshot.value as Map);
      final childUid = record['childUid']?.toString();
      if (record['deviceId'] != deviceId ||
          deviceId != 'DEV_${childUid?.toUpperCase()}' ||
          record['pairingCode'] != code ||
          record['status'] != 'pending_bind' ||
          childUid == null ||
          childUid.isEmpty) {
        return false;
      }

      final now = DateTime.now().millisecondsSinceEpoch;
      final claim = await pendingRef.runTransaction((currentValue) {
        if (currentValue is! Map) return Transaction.abort();
        final current = Map<String, dynamic>.from(currentValue);
        if (current['status'] != 'pending_bind' ||
            current['parentUid'] != null ||
            current['childUid'] != childUid ||
            current['deviceId'] != deviceId ||
            current['pairingCode'] != code) {
          return Transaction.abort();
        }
        return Transaction.success({
          ...current,
          'status': 'paired',
          'parentUid': parentUid,
          'pairedAt': now,
        });
      }, applyLocally: false);
      if (!claim.committed) return false;

      final payload = <String, dynamic>{
        'deviceId': deviceId,
        'childId': deviceId,
        'childUid': childUid,
        'parentUid': parentUid,
        'status': 'paired',
        'isPaired': true,
        'pairedAt': now,
        'deviceModelName': record['deviceModelName'] ?? 'Child Device',
      };
      await database.ref().update({
        'devices/$deviceId/deviceId': deviceId,
        'devices/$deviceId/childId': deviceId,
        'devices/$deviceId/childUid': childUid,
        'devices/$deviceId/parentUid': parentUid,
        'devices/$deviceId/status': 'paired',
        'devices/$deviceId/isPaired': true,
        'devices/$deviceId/pairedAt': now,
        'devices/$deviceId/deviceModelName': payload['deviceModelName'],
        'devices/$deviceId/pairingCode': null,
        'parents/$parentUid/children/$deviceId': payload,
        'pending_binds/$code': null,
        'pairings/$code': null,
        'user_pairing_codes/$childUid': null,
        'devices/$code': null,
      });
      return true;
    } catch (error) {
      debugPrint('$tag: Error during parent device binding: $error');
      return false;
    }
  }

  /// Resolves and claims a code in one operation.
  static Future<bool> bindParentByCode({
    required String parentUid,
    required String enteredCode,
  }) async {
    final deviceId = await findDeviceIdByCode(enteredCode);
    if (deviceId == null) return false;
    return bindParentToDevice(
      deviceId: deviceId,
      parentUid: parentUid,
      enteredCode: enteredCode,
    );
  }
}
