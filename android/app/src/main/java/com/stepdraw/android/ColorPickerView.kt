package com.stepdraw.android

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.util.AttributeSet
import android.view.MotionEvent
import android.view.View
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView

/**
 * 自定义颜色选择器卡片（移植自 miniprogram/components/color-picker，与 web ColorPopover 同款交互）：
 *   - SV 面板（饱和×明度，拖点）+ 色相条（拖点）+ HEX 输入 + 21 色预设板；
 *   - 实时生效：任何拖动/输入/点预设立即抛 onColorChanged（无确认按钮，收起即当前色，不回退）；
 *   - 颜色内部以 HSV（h:0~360, s/v:0~100）为单一数据源，RGB/HEX 均为其派生，避免回环更新。
 *
 * 对外 API：
 *   - `color`（Int ARGB）：读当前色 / 外部写（如取色器、初始色）→ 同步 UI，不触发回调；
 *   - `onColorChanged`：用户交互改色时回调新的 ARGB。
 */
class ColorPickerView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyle: Int = 0,
) : FrameLayout(context, attrs, defStyle) {

    /** 用户交互改色时回调（ARGB）。外部 set color 不触发。 */
    var onColorChanged: ((Int) -> Unit)? = null

    // —— 单一数据源：HSV（与 miniprogram data 一致：h 0~360, s 0~100, v 0~100）——
    private var hue = 0f
    private var sat = 100f
    private var bri = 100f
    private var hexInput = "000000" // 输入框内容（不含 #），失焦不合法时回退

    private val dp = { v: Int -> (v * resources.displayMetrics.density).toInt() }

    private lateinit var svPanel: SVPanel
    private lateinit var hueBar: HueBar
    private lateinit var hexInputView: EditText
    private lateinit var swatch: View

    init {
        build()
        // 初始默认黑色（外部会通过 color setter 覆盖为当前画笔色）
        applyFromColor(Color.BLACK, emit = false)
    }

    /** 读当前色（ARGB）。 */
    var color: Int
        get() = rgbToColor(hsvToRgb(hue, sat, bri))
        set(c) = applyFromColor(c, emit = false)

    // MARK: - 组装 UI

    private fun build() {
        val root = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
        }
        val pad = dp(14)
        root.setPadding(pad, pad, pad, pad)

        // SV 面板
        svPanel = SVPanel(context).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(160)).also { it.bottomMargin = dp(14) }
            onPoint = { s, v -> onSv(s, v) }
        }
        // 色相条
        hueBar = HueBar(context).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(16)).also { it.bottomMargin = dp(14) }
            onPoint = { h -> onHue(h) }
        }
        // HEX 输入行
        val row = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).also { it.bottomMargin = dp(14) }
        }
        val hexBox = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, dp(38), 1f)
            setPadding(dp(12), 0, dp(12), 0)
        }
        hexBox.background = roundRect(Color.parseColor("#F5F5F7"), dp(10))
        val label = TextView(context).apply {
            text = "#"
            textSize = 14f
            setTextColor(Color.parseColor("#999999"))
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).also { it.rightMargin = dp(4) }
        }
        hexInputView = EditText(context).apply {
            background = null
            textSize = 14f
            setTextColor(Color.parseColor("#333333"))
            typeface = android.graphics.Typeface.MONOSPACE
            letterSpacing = 0.14f
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f)
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS
            setOnFocusChangeListener { _, hasFocus -> if (!hasFocus) onHexBlur() }
            addTextChangedListener(object : android.text.TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, st: Int, c: Int, a: Int) {}
                override fun onTextChanged(s: CharSequence?, st: Int, b: Int, c: Int) {}
                override fun afterTextChanged(s: android.text.Editable?) = onHexInput(s?.toString() ?: "")
            })
        }
        hexBox.addView(label)
        hexBox.addView(hexInputView)
        swatch = View(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(38), dp(38)).also { it.leftMargin = dp(10) }
        }
        row.addView(hexBox)
        row.addView(swatch)
        // 预设色板（21 色，3 行环绕）
        val presets = buildPresets()

        root.addView(svPanel)
        root.addView(hueBar)
        root.addView(row)
        root.addView(presets)
        addView(root, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT))
    }

    private fun buildPresets(): View {
        // 21 色，每行 7 个（同 miniprogram/web）
        val perRow = 7
        val wrap = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        }
        for (start in PRESETS.indices step perRow) {
            val r = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)
            }
            for (i in start until (start + perRow).coerceAtMost(PRESETS.size)) {
                val c = PRESETS[i]
                r.addView(View(context).apply {
                    layoutParams = LinearLayout.LayoutParams(dp(28), dp(28)).also {
                        it.marginStart = dp(4); it.rightMargin = dp(4); it.marginTop = dp(4); it.marginBottom = dp(4)
                    }
                    background = roundRect(Color.parseColor(c), dp(14)) // 圆
                    isClickable = true
                    isFocusable = true
                    setOnClickListener {
                        val rgb = parseHex(c) ?: return@setOnClickListener
                        applyRgb(rgb.first, rgb.second, rgb.third, emit = true)
                    }
                })
            }
            wrap.addView(r)
        }
        return wrap
    }

    // MARK: - 交互入口（统一走 apply*，实时抛回调）

    private fun onSv(s: Float, v: Float) {
        applyHsv(hue, s, v, emit = true)
    }

    private fun onHue(h: Float) {
        applyHsv(h, sat, bri, emit = true)
    }

    private fun onHexInput(raw: String) {
        val cleaned = raw.filter { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }.uppercase().take(6)
        if (cleaned != hexInputView.text.toString()) hexInputView.setText(cleaned)
        hexInput = cleaned
        if (cleaned.length == 6 || cleaned.length == 3) {
            val rgb = parseHex(cleaned)
            if (rgb != null) applyRgb(rgb.first, rgb.second, rgb.third, emit = true)
        }
    }

    private fun onHexBlur() {
        val rgb = parseHex(hexInput)
        if (rgb == null) {
            // 不合法 → 回退到当前色
            val hex = colorToHex(color)
            hexInputView.setText(hex.substring(1))
            hexInputView.setSelection(hexInputView.text.length)
            hexInput = hex.substring(1)
        }
    }

    // MARK: - 状态应用

    /** 由 RGB 应用（emit=true 时向外抛 change）。 */
    private fun applyRgb(r: Int, g: Int, b: Int, emit: Boolean) {
        val hsv = rgbToHsv(r, g, b)
        hue = hsv.first; sat = hsv.second; bri = hsv.third
        val c = rgbToColor(r, g, b)
        refreshUi(c)
        if (emit) onColorChanged?.invoke(c)
    }

    /** 由 HSV 应用。 */
    private fun applyHsv(h: Float, s: Float, v: Float, emit: Boolean) {
        hue = h; sat = s; bri = v
        val rgb = hsvToRgb(h, s, v)
        val c = rgbToColor(rgb.first, rgb.second, rgb.third)
        refreshUi(c)
        if (emit) onColorChanged?.invoke(c)
    }

    /** 外部写色（取色器 / 初始）：解析 ARGB → HSV，刷新 UI，不抛回调。 */
    private fun applyFromColor(c: Int, emit: Boolean) {
        val r = Color.red(c); val g = Color.green(c); val b = Color.blue(c)
        val hsv = rgbToHsv(r, g, b)
        hue = hsv.first; sat = hsv.second; bri = hsv.third
        refreshUi(c)
        if (emit) onColorChanged?.invoke(c)
    }

    private fun refreshUi(c: Int) {
        val hex = colorToHex(c)
        if (hexInputView.text.toString() != hex.substring(1)) {
            hexInputView.setText(hex.substring(1))
            hexInputView.setSelection(hexInputView.text.length)
        }
        hexInput = hex.substring(1)
        swatch.background = roundRect(c, dp(10))
        // 同步 SV 面板 / 色相条的圆点位置与渐变底色（拖动手势也会即时改这两个，这里统一兜底）
        svPanel.hueColor = rgbToColor(hsvToRgb(hue, 100f, 100f))
        svPanel.satPct = sat
        svPanel.valPct = bri
        svPanel.invalidate()
        hueBar.huePct = (hue / 360f)
        hueBar.invalidate()
    }

    // MARK: - 小工具

    private fun roundRect(color: Int, radiusPx: Int): android.graphics.drawable.GradientDrawable {
        val d = android.graphics.drawable.GradientDrawable()
        d.cornerRadius = radiusPx.toFloat()
        d.setColor(color)
        if (radiusPx * 2 >= dp(28)) {
            // 预设圆点：极浅内描边
            d.setStroke(1, Color.parseColor("#14000000"))
        }
        return d
    }
}

// ===================== SV 面板（饱和×明度）=====================

/**
 * 饱和×明度面板：横轴白→当前色相纯色，纵轴透明→黑；拖点设 (sat, val)。
 * 渐变底随色相变化（onDraw 重建位图缓存）。
 */
private class SVPanel(context: Context) : View(context) {
    var onPoint: ((sat: Float, bri: Float) -> Unit)? = null

    var hueColor: Int = Color.RED
    var satPct = 100f
    var valPct = 100f

    private var bg: Bitmap? = null
    private var bgW = 0
    private var bgH = 0
    private var lastHueColor = -1
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rect = RectF()
    private val hvPaint = Paint(Paint.ANTI_ALIAS_FLAG) // 横向 白→色相纯色
    private val vvPaint = Paint(Paint.ANTI_ALIAS_FLAG) // 纵向 透明→黑

    override fun onDraw(canvas: Canvas) {
        val w = width; val h = height
        if (w == 0 || h == 0) return
        rect.set(0f, 0f, w.toFloat(), h.toFloat())
        hvPaint.shader = LinearGradient(0f, 0f, w.toFloat(), 0f, Color.WHITE, hueColor, Shader.TileMode.CLAMP)
        vvPaint.shader = LinearGradient(0f, 0f, 0f, h.toFloat(), 0x00000000, 0xFF000000.toInt(), Shader.TileMode.CLAMP)
        canvas.drawRoundRect(rect, dp(10f), dp(10f), hvPaint)
        canvas.drawRoundRect(rect, dp(10f), dp(10f), vvPaint)
        // SV 圆点
        val cx = (satPct / 100f) * w
        val cy = (1f - valPct / 100f) * h
        drawDot(canvas, cx, cy, dp(16f))
    }

    private fun drawDot(canvas: Canvas, cx: Float, cy: Float, d: Float) {
        val r = d / 2f
        paint.style = Paint.Style.FILL
        paint.color = Color.WHITE
        paint.setShadowLayer(4f, 0f, 0f, Color.parseColor("#80000000"))
        canvas.drawCircle(cx, cy, r, paint)
        paint.setShadowLayer(0f, 0f, 0f, 0)
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = dp(2f)
        paint.color = Color.parseColor("#33000000")
        canvas.drawCircle(cx, cy, r - paint.strokeWidth / 2f, paint)
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (width == 0 || height == 0) return false
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE -> {
                parent?.requestDisallowInterceptTouchEvent(true)
                val s = (event.x / width).coerceIn(0f, 1f) * 100f
                val v = (1f - event.y / height).coerceIn(0f, 1f) * 100f
                satPct = s; valPct = v
                invalidate()
                onPoint?.invoke(s, v)
                return true
            }
        }
        return super.onTouchEvent(event)
    }

    private fun dp(v: Float) = v * resources.displayMetrics.density
}

// ===================== 色相条 ======================

/** 色相条：7 段彩虹渐变，拖点设 hue(0~360)。 */
private class HueBar(context: Context) : View(context) {
    var onPoint: ((hue: Float) -> Unit)? = null
    var huePct = 0f // 0~1

    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        shader = LinearGradient(0f, 0f, 1f, 0f, intArrayOf(
            0xFFFF0000.toInt(), 0xFFFFFF00.toInt(), 0xFF00FF00.toInt(),
            0xFF00FFFF.toInt(), 0xFF0000FF.toInt(), 0xFFFF00FF.toInt(), 0xFFFF0000.toInt()
        ), floatArrayOf(0f, 0.17f, 0.33f, 0.5f, 0.67f, 0.83f, 1f), Shader.TileMode.CLAMP)
    }
    private val rect = RectF()

    override fun onSizeChanged(w: Int, h: Int, ow: Int, oh: Int) {
        super.onSizeChanged(w, h, ow, oh)
        bgPaint.shader = LinearGradient(0f, 0f, w.toFloat(), 0f, intArrayOf(
            0xFFFF0000.toInt(), 0xFFFFFF00.toInt(), 0xFF00FF00.toInt(),
            0xFF00FFFF.toInt(), 0xFF0000FF.toInt(), 0xFFFF00FF.toInt(), 0xFFFF0000.toInt()
        ), floatArrayOf(0f, 0.17f, 0.33f, 0.5f, 0.67f, 0.83f, 1f), Shader.TileMode.CLAMP)
    }

    override fun onDraw(canvas: Canvas) {
        val w = width; val h = height
        if (w == 0 || h == 0) return
        rect.set(0f, 0f, w.toFloat(), h.toFloat())
        canvas.drawRoundRect(rect, h / 2f, h / 2f, bgPaint)
        // 色相圆点
        val cx = huePct * w
        val r = dp(20f) / 2f
        paint.style = Paint.Style.FILL
        paint.color = Color.WHITE
        paint.setShadowLayer(4f, 0f, 1f, Color.parseColor("#47000000"))
        canvas.drawCircle(cx, h / 2f, r, paint)
        paint.setShadowLayer(0f, 0f, 0f, 0)
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = dp(2f)
        paint.color = Color.parseColor("#33000000")
        canvas.drawCircle(cx, h / 2f, r - paint.strokeWidth / 2f, paint)
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (width == 0) return false
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE -> {
                parent?.requestDisallowInterceptTouchEvent(true)
                val p = (event.x / width).coerceIn(0f, 1f)
                huePct = p
                invalidate()
                onPoint?.invoke(p * 360f)
                return true
            }
        }
        return super.onTouchEvent(event)
    }

    private fun dp(v: Float) = v * resources.displayMetrics.density
}

// ===================== 颜色换算（与 miniprogram/components/color-picker 一致）=====================

private val PRESETS = arrayOf(
    "#F44336", "#E91E63", "#9C27B0", "#673AB7", "#3F51B5", "#2196F3",
    "#03A9F4", "#00BCD4", "#009688", "#4CAF50", "#8BC34A", "#CDDC39",
    "#FFEB3B", "#FFC107", "#FF9800", "#FF5722", "#795548", "#9E9E9E",
    "#607D8B", "#000000", "#FFFFFF"
)

private fun clampf(n: Float, min: Float, max: Float) = n.coerceIn(min, max)

/** HSV(h:0~360, s/v:0~100) -> (r,g,b)。 */
private fun hsvToRgb(h: Float, s: Float, v: Float): Triple<Int, Int, Int> {
    var hh = h % 360f; if (hh < 0) hh += 360f
    val ss = clampf(s, 0f, 100f) / 100f
    val vv = clampf(v, 0f, 100f) / 100f
    val c = vv * ss
    val x = c * (1f - kotlin.math.abs(((hh / 60f) % 2f) - 1f))
    val m = vv - c
    var r = 0f; var g = 0f; var b = 0f
    when {
        hh < 60f -> { r = c; g = x; b = 0f }
        hh < 120f -> { r = x; g = c; b = 0f }
        hh < 180f -> { r = 0f; g = c; b = x }
        hh < 240f -> { r = 0f; g = x; b = c }
        hh < 300f -> { r = x; g = 0f; b = c }
        else -> { r = c; g = 0f; b = x }
    }
    return Triple(
        ((r + m) * 255f).roundToInt().coerceIn(0, 255),
        ((g + m) * 255f).roundToInt().coerceIn(0, 255),
        ((b + m) * 255f).roundToInt().coerceIn(0, 255)
    )
}

/** (r,g,b) -> (h 0~360, s 0~100, v 0~100)。 */
private fun rgbToHsv(r: Int, g: Int, b: Int): Triple<Float, Float, Float> {
    val rf = r / 255f; val gf = g / 255f; val bf = b / 255f
    val max = maxOf(rf, gf, bf)
    val min = minOf(rf, gf, bf)
    val d = max - min
    var h = 0f
    if (d != 0f) {
        h = when (max) {
            rf -> (((gf - bf) / d) % 6f)
            gf -> (bf - rf) / d + 2f
            else -> (rf - gf) / d + 4f
        }
        h *= 60f
        if (h < 0f) h += 360f
    }
    return Triple(h, if (max == 0f) 0f else (d / max) * 100f, max * 100f)
}

private fun rgbToColor(r: Int, g: Int, b: Int) = Color.rgb(r, g, b)
private fun rgbToColor(t: Triple<Int, Int, Int>) = Color.rgb(t.first, t.second, t.third)

/** 支持 #RGB / #RRGGBB（去 #）。 */
private fun parseHex(hex: String): Triple<Int, Int, Int>? {
    if (hex.isEmpty()) return null
    var h = hex.removePrefix("#").trim()
    if (h.length == 3) h = (h[0].toString() + h[0]) + (h[1].toString() + h[1]) + (h[2].toString() + h[2])
    if (h.length != 6 || !h.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) return null
    return try {
        Triple(
            h.substring(0, 2).toInt(16),
            h.substring(2, 4).toInt(16),
            h.substring(4, 6).toInt(16)
        )
    } catch (_: NumberFormatException) { null }
}

private fun colorToHex(c: Int): String {
    fun to(n: Int) = Integer.toHexString(n.coerceIn(0, 255)).uppercase().padStart(2, '0')
    return "#" + to(Color.red(c)) + to(Color.green(c)) + to(Color.blue(c))
}

private fun Float.roundToInt() = kotlin.math.round(this).toInt()
