// Expo config plugin: enable Android Picture-in-Picture for the conference.
//
// 1. Marks MainActivity as supporting PiP and adds the configChanges PiP needs
//    so the activity isn't recreated when it enters/leaves the floating window.
// 2. Overrides onUserLeaveHint() so the app auto-minimizes into a PiP window
//    when the user leaves it (Home / app switch) during use; Android restores
//    it to fullscreen automatically when reopened.
//
// Kept in a config plugin so it survives `expo prebuild` (which regenerates the
// native android/ project).
const { withAndroidManifest, withMainActivity } = require('@expo/config-plugins');

const PIP_CONFIG_CHANGES = [
  'screenSize',
  'smallestScreenSize',
  'screenLayout',
  'orientation',
];

function withPipManifest(config) {
  return withAndroidManifest(config, (cfg) => {
    const app = cfg.modResults.manifest.application?.[0];
    const activities = app?.activity || [];
    const main = activities.find(
      (a) => a.$ && a.$['android:name'] === '.MainActivity'
    );
    if (main) {
      main.$['android:supportsPictureInPicture'] = 'true';
      const existing = (main.$['android:configChanges'] || '').split('|').filter(Boolean);
      const merged = Array.from(new Set([...existing, ...PIP_CONFIG_CHANGES]));
      main.$['android:configChanges'] = merged.join('|');
    }
    return cfg;
  });
}

function withPipMainActivity(config) {
  return withMainActivity(config, (cfg) => {
    let src = cfg.modResults.contents;

    // Add imports once.
    const imports = [
      'import android.app.PictureInPictureParams',
      'import android.content.res.Configuration',
      'import android.util.Rational',
      'import android.os.Build',
      'import com.facebook.react.ReactApplication',
      'import com.facebook.react.modules.core.DeviceEventManagerModule',
    ];
    for (const imp of imports) {
      if (!src.includes(imp)) {
        src = src.replace(/(^package .*\n)/m, `$1\n${imp}\n`);
      }
    }

    // Inject onUserLeaveHint() + onPictureInPictureModeChanged() once, just
    // before the class's closing brace.
    if (!src.includes('onUserLeaveHint')) {
      const method = `
  override fun onUserLeaveHint() {
    super.onUserLeaveHint()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      try {
        // Portrait responder camera → a portrait (9:16) floating window.
        val params = PictureInPictureParams.Builder()
          .setAspectRatio(Rational(9, 16))
          .build()
        enterPictureInPictureMode(params)
      } catch (e: Exception) {
        // PiP unavailable (e.g. disabled in system settings) — ignore.
      }
    }
  }

  // Tell JS whether we're in the floating PiP window so the camera-lifecycle
  // hook keeps the feed live in PiP but blacks it out on a plain lock/background.
  override fun onPictureInPictureModeChanged(
    isInPictureInPictureMode: Boolean,
    newConfig: Configuration
  ) {
    super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
    try {
      val reactContext = (application as ReactApplication)
        .reactNativeHost.reactInstanceManager.currentReactContext
      reactContext
        ?.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        ?.emit("pipModeChanged", isInPictureInPictureMode)
    } catch (e: Exception) {
      // React context not ready yet — ignore.
    }
  }
`;
      const lastBrace = src.lastIndexOf('}');
      if (lastBrace !== -1) {
        src = src.slice(0, lastBrace) + method + src.slice(lastBrace);
      }
    }

    cfg.modResults.contents = src;
    return cfg;
  });
}

module.exports = function withAndroidPip(config) {
  config = withPipManifest(config);
  config = withPipMainActivity(config);
  return config;
};
