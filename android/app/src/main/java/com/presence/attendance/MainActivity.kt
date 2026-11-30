package com.presence.attendance

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import org.json.JSONArray

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val uris = if (result.resultCode == RESULT_OK) {
            val data = result.data
            when {
                data?.clipData != null -> Array(data.clipData!!.itemCount) { i ->
                    data.clipData!!.getItemAt(i).uri
                }
                data?.data != null -> arrayOf(data.data!!)
                else -> null
            }
        } else null
        filePathCallback?.onReceiveValue(uris)
        filePathCallback = null
    }

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { _ -> }

    private val actionReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            applyQueuedNativeActionsInWebView()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        NotificationHelper.ensureChannels(this)
        requestAppPermissions()
        applySystemBarsTheme(false)

        webView = WebView(this).apply {
            overScrollMode = View.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = true
            settings.allowContentAccess = true
            settings.setSupportZoom(false)
            settings.builtInZoomControls = false
            settings.displayZoomControls = false

            addJavascriptInterface(AndroidBridge(this@MainActivity), "AndroidBridge")

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val uri = request?.url ?: return false
                    if (uri.scheme == "http" || uri.scheme == "https") {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                        return true
                    }
                    return false
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    this@MainActivity.filePathCallback?.onReceiveValue(null)
                    this@MainActivity.filePathCallback = filePathCallback
                    val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                    fileChooserLauncher.launch(intent)
                    return true
                }
            }
        }

        setContentView(webView)
        webView.loadUrl("file:///android_asset/www/index.html")
    }

    override fun onResume() {
        super.onResume()
        val filter = IntentFilter(NotificationActionReceiver.ACTION_APPLIED)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(actionReceiver, filter, RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(actionReceiver, filter)
        }
        applyQueuedNativeActionsInWebView()
    }

    override fun onPause() {
        super.onPause()
        try {
            unregisterReceiver(actionReceiver)
        } catch (_: IllegalArgumentException) {
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    private fun applySystemBarsTheme(isDark: Boolean) {
        val bgColor = Color.parseColor(if (isDark) "#09090B" else "#F7F6F2")
        window.statusBarColor = bgColor
        window.navigationBarColor = Color.parseColor(if (isDark) "#111114" else "#FFFFFF")
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = !isDark
        controller.isAppearanceLightNavigationBars = !isDark
    }

    private fun applyQueuedNativeActionsInWebView() {
        val raw = ScheduleManager.consumePendingActions(this)
        val arr = try {
            JSONArray(raw)
        } catch (_: Exception) {
            return
        }
        if (arr.length() == 0) return

        webView.post {
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                val slotId = item.optString("slotId").replace("'", "\\'")
                val subjectId = item.optString("subjectId").replace("'", "\\'")
                val status = item.optString("status").replace("'", "\\'")
                webView.evaluateJavascript(
                    "window.__presenceApplyFromNative && window.__presenceApplyFromNative('$slotId','$subjectId','$status');",
                    null
                )
            }
        }
    }

    private fun requestAppPermissions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            permissionLauncher.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
        }
    }

    private inner class AndroidBridge(private val context: Context) {
        @JavascriptInterface
        fun syncSchedule(payloadJson: String) {
            ScheduleManager.saveAndSchedule(context, payloadJson)
        }

        @JavascriptInterface
        fun showAlertNotification(title: String, body: String) {
            NotificationHelper.showThresholdAlert(context, title, body)
        }

        @JavascriptInterface
        fun showTestClassNotification(subjectId: String, subjectName: String, startTime: String, endTime: String) {
            NotificationHelper.showPostClassNotification(
                context,
                "test_" + System.currentTimeMillis(),
                subjectId,
                subjectName,
                startTime,
                endTime
            )
        }

        @JavascriptInterface
        fun consumePendingActions(): String {
            return ScheduleManager.consumePendingActions(context)
        }

        @JavascriptInterface
        fun hapticTap() {
            runOnUiThread {
                webView.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            }
        }

        @JavascriptInterface
        fun setTheme(isDark: Boolean) {
            runOnUiThread {
                applySystemBarsTheme(isDark)
            }
        }

        @JavascriptInterface
        fun getPermissionStatus(): String {
            val notifOk = NotificationManagerCompat.from(context).areNotificationsEnabled()
            val alarmMgr = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val exactOk = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) alarmMgr.canScheduleExactAlarms() else true
            return "{\"notifications\":$notifOk,\"exactAlarms\":$exactOk}"
        }

        @JavascriptInterface
        fun openNotificationSettings() {
            val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                }
            } else {
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
            }
            startActivity(intent)
        }

        @JavascriptInterface
        fun openExactAlarmSettings() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                startActivity(Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:${context.packageName}")))
            }
        }
    }
}
