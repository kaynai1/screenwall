package com.screenwall.android.video

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.view.View

/** 画最新一帧 MJPEG 位图的自绘 View。 */
class MjpegView(
    context: Context,
    private val decoder: MjpegDecoder,
    private val onFrame: (width: Int, height: Int) -> Unit,
) : View(context) {
    /**
     * 位图通常比视图大（被控端按 1080p/2K 出图，手机上再缩小显示）。
     * 不开启过滤绘制就是最近邻采样，文字边缘会有锯齿；双线性 + 抖动
     * 让缩放后的画面更平滑。
     */
    private val paint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.DITHER_FLAG or Paint.ANTI_ALIAS_FLAG)

    init {
        setBackgroundColor(Color.BLACK)
        decoder.onDecoded = { width, height ->
            onFrame(width, height)
            postInvalidateOnAnimation()
        }
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        decoder.draw(canvas, paint)
    }

    override fun onDetachedFromWindow() {
        decoder.onDecoded = null
        super.onDetachedFromWindow()
    }
}
