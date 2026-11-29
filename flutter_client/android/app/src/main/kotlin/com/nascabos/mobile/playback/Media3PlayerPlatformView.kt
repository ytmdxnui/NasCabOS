package com.nascabos.mobile.playback

import android.content.Context
import android.view.LayoutInflater
import android.view.View
import androidx.media3.ui.PlayerView
import com.nascabos.mobile.R
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.platform.PlatformView

class Media3PlayerPlatformView(
    context: Context,
    private val viewId: Int,
    messenger: BinaryMessenger,
) : PlatformView {
    // 通过布局 inflate，让 PlayerView 使用 TextureView 渲染。
    // 直接用 PlayerView(context) 会走默认的 SurfaceView，在 Flutter PlatformView
    // 中无法被合成，表现为「有声音、有进度、画面一片灰」。
    private val playerView: PlayerView =
        LayoutInflater.from(context)
            .inflate(R.layout.nascab_media3_player_view, null) as PlayerView

    init {
        EventChannel(messenger, "com.nascabos/playback_events/$viewId")
            .setStreamHandler(
                object : EventChannel.StreamHandler {
                    override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                        Media3PlaybackHost.registerEventSink(viewId, events)
                    }

                    override fun onCancel(arguments: Any?) {
                        Media3PlaybackHost.registerEventSink(viewId, null)
                    }
                },
            )
        val session = Media3PlaybackHost.getOrCreateSession(context, viewId)
        session.attachPlayerView(playerView)
        Media3PlaybackHost.startProgressTicker(viewId)
    }

    override fun getView(): View = playerView

    override fun dispose() {
        Media3PlaybackHost.releasePlayer(viewId)
    }
}
