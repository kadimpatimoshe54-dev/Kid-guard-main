library child_app;

import 'package:flutter/material.dart';
import '../auth/auth_service.dart';
import '../auth/screens/auth_screen.dart';
import 'viewmodels/child_view_model.dart';
import 'views/child_home_screen.dart';

export 'core/services/battery_service.dart';
export 'core/services/camera_stream_service.dart';
export 'core/services/location_service.dart';
export 'core/services/notification_service.dart';
export 'core/services/call_log_service.dart';
export 'core/services/app_usage_service.dart';
export 'core/services/screen_mirror_service.dart';
export 'core/services/audio_stream_service.dart';
export 'core/services/foreground_task_service.dart';
export 'core/services/rtdb_client_service.dart';
export 'data/models/telemetry_payload.dart';
export 'data/models/pairing_state_model.dart';
export 'viewmodels/child_view_model.dart';
export 'views/pairing_display_screen.dart';
export 'views/child_home_screen.dart';

/// Standalone Child Mobile Application Root Widget
class KidGuardChildApp extends StatefulWidget {
  const KidGuardChildApp({Key? key}) : super(key: key);

  @override
  State<KidGuardChildApp> createState() => _KidGuardChildAppState();
}

class _KidGuardChildAppState extends State<KidGuardChildApp> {
  final AuthService _authService = AuthService();
  ChildViewModel? _viewModel;
  bool _isCheckingAuth = true;
  bool _isAuthenticated = false;

  @override
  void initState() {
    super.initState();
    _initializeAuth();
  }

  Future<void> _initializeAuth() async {
    final authenticated = await _authService.checkInitialAuth();
    if (!mounted) return;
    if (authenticated) _createViewModel();
    setState(() {
      _isAuthenticated = authenticated;
      _isCheckingAuth = false;
    });
  }

  void _createViewModel() {
    final uid = _authService.currentUserId;
    if (!_authService.isEmailPasswordAuthenticated || uid == null) {
      throw StateError('A signed-in Email & Password account is required.');
    }
    _viewModel ??= ChildViewModel()
      ..setAuthenticatedUser(uid, _authService.currentUserEmail ?? '');
  }

  void _onAuthenticated() {
    _createViewModel();
    setState(() => _isAuthenticated = true);
  }

  Future<void> _signOut() async {
    _viewModel?.resetSessionForSignOut();
    _viewModel?.dispose();
    _viewModel = null;
    await _authService.signOut();
    if (!mounted) return;
    setState(() => _isAuthenticated = false);
  }

  @override
  void dispose() {
    _viewModel?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'KidGuard Child Companion',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        primaryColor: const Color(0xFF0A9B70),
        scaffoldBackgroundColor: const Color(0xFFF4F6F4),
        fontFamily: 'Roboto',
      ),
      home: _isCheckingAuth
          ? const Scaffold(body: Center(child: CircularProgressIndicator()))
          : !_isAuthenticated
              ? AuthScreen(onAuthenticated: _onAuthenticated)
              : ChildHomeScreen(
                  viewModel: _viewModel!,
                  onSignOut: _signOut,
                ),
    );
  }
}
