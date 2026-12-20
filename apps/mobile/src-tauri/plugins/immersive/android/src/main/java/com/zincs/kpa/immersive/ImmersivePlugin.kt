package com.zincs.kpa.immersive

import android.app.Activity
import android.app.Application
import android.content.pm.ActivityInfo
import android.os.Bundle
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class SetOrientationArgs {
    var orientation: String = "unspecified"
}

/**
 * 隐藏 Android 顶部状态栏，并提供屏幕方向控制。
 *
 * 用 Tauri 插件承载这段原生代码，避免修改 `gen/android` 生成目录。
 */
@TauriPlugin
class ImmersivePlugin(private val activity: Activity) : Plugin(activity) {
    init {
        hideStatusBar(activity)

        // 从后台切回来 / 解锁后系统可能恢复状态栏，这里重新隐藏
        activity.application.registerActivityLifecycleCallbacks(
            object : Application.ActivityLifecycleCallbacks {
                override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
                override fun onActivityStarted(activity: Activity) {}
                override fun onActivityResumed(activity: Activity) {
                    if (activity === this@ImmersivePlugin.activity) hideStatusBar(activity)
                }
                override fun onActivityPaused(activity: Activity) {}
                override fun onActivityStopped(activity: Activity) {}
                override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
                override fun onActivityDestroyed(activity: Activity) {}
            }
        )
    }

    private fun hideStatusBar(target: Activity) {
        WindowInsetsControllerCompat(target.window, target.window.decorView).apply {
            hide(WindowInsetsCompat.Type.statusBars())
            // 仍允许从顶部下滑临时显示状态栏，松手后自动恢复隐藏
            systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    /**
     * Android WebView 不支持 `screen.orientation.lock()`，全屏时由原生侧锁方向。
     *
     * 横屏用 SENSOR_LANDSCAPE，允许用户把手机倒过来继续用；
     * `unspecified` 恢复系统默认（跟随自动旋转设置）。
     */
    @Command
    fun setOrientation(invoke: Invoke) {
        val args = invoke.parseArgs(SetOrientationArgs::class.java)

        activity.requestedOrientation = when (args.orientation) {
            "landscape" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            "portrait" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
            else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }

        invoke.resolve()
    }
}
