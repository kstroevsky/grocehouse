package com.kstroevsky.groceries

import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsets

import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

import expo.modules.ReactActivityDelegateWrapper

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Set the theme to AppTheme BEFORE onCreate to support
    // coloring the background, status bar, and navigation bar.
    // This is required for expo-splash-screen.
    setTheme(R.style.AppTheme);
    super.onCreate(null)

    // Keep React content within the status bar, navigation bar and keyboard safe areas.
    val contentView = findViewById<View>(android.R.id.content)
    val initialTopPadding = contentView.paddingTop
    val initialBottomPadding = contentView.paddingBottom
    contentView.setOnApplyWindowInsetsListener { view, insets ->
      val topInset = topContentInset(insets)
      val bottomInset = bottomContentInset(insets)
      view.setPadding(
        view.paddingLeft,
        maxOf(initialTopPadding, topInset),
        view.paddingRight,
        maxOf(initialBottomPadding, bottomInset)
      )
      insets
    }
    contentView.requestApplyInsets()
  }

  @Suppress("DEPRECATION")
  private fun topContentInset(insets: WindowInsets): Int {
    val statusBarTop = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      insets.getInsets(WindowInsets.Type.statusBars()).top
    } else {
      insets.systemWindowInsetTop
    }
    val cutoutTop = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      insets.displayCutout?.safeInsetTop ?: 0
    } else {
      0
    }
    return maxOf(statusBarTop, cutoutTop)
  }

  @Suppress("DEPRECATION")
  private fun bottomContentInset(insets: WindowInsets): Int =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      maxOf(
        insets.getInsets(WindowInsets.Type.navigationBars()).bottom,
        insets.getInsets(WindowInsets.Type.ime()).bottom
      )
    } else {
      insets.systemWindowInsetBottom
    }

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "main"

  /**
   * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
   * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate {
    return ReactActivityDelegateWrapper(
          this,
          BuildConfig.IS_NEW_ARCHITECTURE_ENABLED,
          object : DefaultReactActivityDelegate(
              this,
              mainComponentName,
              fabricEnabled
          ){})
  }

  /**
    * Align the back button behavior with Android S
    * where moving root activities to background instead of finishing activities.
    * @see <a href="https://developer.android.com/reference/android/app/Activity#onBackPressed()">onBackPressed</a>
    */
  override fun invokeDefaultOnBackPressed() {
      if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.R) {
          if (!moveTaskToBack(false)) {
              // For non-root activities, use the default implementation to finish them.
              super.invokeDefaultOnBackPressed()
          }
          return
      }

      // Use the default back button implementation on Android S
      // because it's doing more than [Activity.moveTaskToBack] in fact.
      super.invokeDefaultOnBackPressed()
  }
}
