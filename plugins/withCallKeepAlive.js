// Expo config plugin: a call keep-alive foreground service.
//
// Keeps the app process (and thus the WebRTC audio + Socket.IO connection)
// running while a call is active and the phone is locked / backgrounded —
// Messenger-style. JS starts/stops it via NativeModules.CallKeepAlive
// (see mobile/src/callKeepAlive.js).
//
// This plugin:
//   1. Adds the foreground-service permissions the Android 14+ runtime requires.
//   2. Declares the <service> with foregroundServiceType="microphone|camera".
//   3. Writes the Kotlin Service / RN module / ReactPackage into the app's
//      package directory.
//   4. Registers the ReactPackage in MainApplication.getPackages() (old arch).
//
// Kept in a config plugin so it survives `expo prebuild`.
const fs = require('fs');
const path = require('path');
const {
  withAndroidManifest,
  withMainApplication,
  withDangerousMod,
  AndroidConfig,
} = require('@expo/config-plugins');

const FGS_PERMISSIONS = [
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MICROPHONE',
  'android.permission.FOREGROUND_SERVICE_CAMERA',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.WAKE_LOCK',
];

const SERVICE_KT = `package %PKG%

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

class CallKeepAliveService : Service() {
  companion object {
    const val CHANNEL_ID = "call_keepalive"
    const val NOTIF_ID = 4711
    const val EXTRA_TITLE = "title"
    const val EXTRA_TEXT = "text"
    const val EXTRA_VIDEO = "video"
  }

  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val title = intent?.getStringExtra(EXTRA_TITLE) ?: "Ongoing call"
    val text = intent?.getStringExtra(EXTRA_TEXT) ?: "Tap to return to the call"
    val video = intent?.getBooleanExtra(EXTRA_VIDEO, false) ?: false

    createChannel()

    val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    val contentIntent = PendingIntent.getActivity(
      this,
      0,
      launch ?: Intent(),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val notification: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle(title)
      .setContentText(text)
      .setSmallIcon(applicationInfo.icon)
      .setOngoing(true)
      .setCategory(NotificationCompat.CATEGORY_CALL)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setContentIntent(contentIntent)
      .build()

    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      var t = ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      if (video) t = t or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
      t
    } else {
      0
    }

    try {
      ServiceCompat.startForeground(this, NOTIF_ID, notification, type)
    } catch (e: Exception) {
      android.util.Log.e("CallKeepAlive", "Typed startForeground failed (type=$type); falling back to untyped", e)
      try {
        ServiceCompat.startForeground(this, NOTIF_ID, notification, 0)
      } catch (e2: Exception) {
        android.util.Log.e("CallKeepAlive", "Untyped startForeground fallback also failed", e2)
      }
    }
    acquireLocks()
    return START_STICKY
  }

  @android.annotation.SuppressLint("WakelockTimeout")
  private fun acquireLocks() {
    try {
      if (wakeLock?.isHeld != true) {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "EmergencyCall::CallKeepAlive").apply {
          setReferenceCounted(false)
          acquire()
        }
      }
      if (wifiLock?.isHeld != true) {
        val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        wifiLock = wm.createWifiLock(
          WifiManager.WIFI_MODE_FULL_HIGH_PERF,
          "EmergencyCall::CallKeepAlive"
        ).apply {
          setReferenceCounted(false)
          acquire()
        }
      }
    } catch (e: Exception) {
      android.util.Log.e("CallKeepAlive", "Failed to acquire wake/wifi lock", e)
    }
  }

  private fun releaseLocks() {
    try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Exception) {}
    try { if (wifiLock?.isHeld == true) wifiLock?.release() } catch (_: Exception) {}
    wakeLock = null
    wifiLock = null
  }

  private fun createChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (mgr.getNotificationChannel(CHANNEL_ID) == null) {
        val ch = NotificationChannel(
          CHANNEL_ID,
          "Ongoing call",
          NotificationManager.IMPORTANCE_LOW
        )
        ch.setShowBadge(false)
        ch.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        mgr.createNotificationChannel(ch)
      }
    }
  }

  override fun onDestroy() {
    releaseLocks()
    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    super.onDestroy()
  }
}
`;

const MODULE_KT = `package %PKG%

import android.content.Intent
import android.os.Build
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap

class CallKeepAliveModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  override fun getName() = "CallKeepAlive"

  @ReactMethod
  fun start(options: ReadableMap?) {
    val intent = Intent(reactContext, CallKeepAliveService::class.java).apply {
      putExtra(
        CallKeepAliveService.EXTRA_TITLE,
        if (options != null && options.hasKey("title")) options.getString("title") else "Ongoing call"
      )
      putExtra(
        CallKeepAliveService.EXTRA_TEXT,
        if (options != null && options.hasKey("text")) options.getString("text") else "Tap to return to the call"
      )
      putExtra(
        CallKeepAliveService.EXTRA_VIDEO,
        options != null && options.hasKey("video") && options.getBoolean("video")
      )
    }
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        reactContext.startForegroundService(intent)
      } else {
        reactContext.startService(intent)
      }
    } catch (e: Exception) {
      android.util.Log.w("CallKeepAlive", "Could not start foreground service (expected if started from background on Android 12+)", e)
    }
  }

  @ReactMethod
  fun stop() {
    reactContext.stopService(Intent(reactContext, CallKeepAliveService::class.java))
  }

  @ReactMethod
  fun addListener(eventName: String) {}

  @ReactMethod
  fun removeListeners(count: Int) {}
}
`;

const PACKAGE_KT = `package %PKG%

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class CallKeepAlivePackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(CallKeepAliveModule(reactContext))

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
`;

function withPermissionsAndService(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest;

    // Permissions (deduped).
    manifest['uses-permission'] = manifest['uses-permission'] || [];
    for (const name of FGS_PERMISSIONS) {
      const exists = manifest['uses-permission'].some(
        (p) => p.$?.['android:name'] === name
      );
      if (!exists) {
        manifest['uses-permission'].push({ $: { 'android:name': name } });
      }
    }

    // <service> inside <application>.
    const app = manifest.application?.[0];
    if (app) {
      app.service = app.service || [];
      const already = app.service.some(
        (s) => s.$?.['android:name'] === '.CallKeepAliveService'
      );
      if (!already) {
        app.service.push({
          $: {
            'android:name': '.CallKeepAliveService',
            'android:exported': 'false',
            'android:foregroundServiceType': 'microphone|camera',
          },
        });
      }
    }
    return cfg;
  });
}

function withPackageRegistration(config) {
  return withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents;
    if (!src.includes('CallKeepAlivePackage()')) {
      src = src.replace(
        /(PackageList\(this\)\.packages\.apply\s*\{)/,
        `$1\n              add(CallKeepAlivePackage())`
      );
      // Fail loudly: a silent miss here builds an app whose native module is
      // absent — the keep-alive would no-op with no obvious cause.
      if (!src.includes('add(CallKeepAlivePackage())')) {
        throw new Error(
          '[withCallKeepAlive] Could not register CallKeepAlivePackage in MainApplication — getPackages() pattern not found.'
        );
      }
    }
    cfg.modResults.contents = src;
    return cfg;
  });
}

function withKotlinSources(config) {
  return withDangerousMod(config, [
    'android',
    (cfg) => {
      const pkg = cfg.android?.package || config.android?.package;
      if (!pkg) return cfg;
      const pkgPath = pkg.replace(/\./g, path.sep);
      const dir = path.join(
        cfg.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'java',
        pkgPath
      );
      fs.mkdirSync(dir, { recursive: true });
      const files = {
        'CallKeepAliveService.kt': SERVICE_KT,
        'CallKeepAliveModule.kt': MODULE_KT,
        'CallKeepAlivePackage.kt': PACKAGE_KT,
      };
      for (const [name, tpl] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), tpl.replace(/%PKG%/g, pkg));
      }
      return cfg;
    },
  ]);
}

module.exports = function withCallKeepAlive(config) {
  config = withPermissionsAndService(config);
  config = withPackageRegistration(config);
  config = withKotlinSources(config);
  return config;
};
