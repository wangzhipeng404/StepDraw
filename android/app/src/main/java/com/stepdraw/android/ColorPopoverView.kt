package com.stepdraw.android

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewTreeObserver
import android.widget.FrameLayout
import android.widget.TextView

/**
 * 颜色 Popover（移植自 miniprogram/components/color-popover + web ColorPopover）：
 *   - 把 [ColorPickerView] 锚到"颜色"圆点旁：默认放圆点上方、底部三角朝下指圆点；
 *     上方放不下才翻到下方、顶部三角朝上；
 *   - 无全屏不透明遮罩：铺一层半透明变暗层承接点击关闭（同小程序 canvas-dim 交互）；
 *   - 无确认按钮：实时改色，变暗层/收起按钮点一下就关（收起即当前色，不回退）。
 *
 * 用法：加到根布局（match_parent），show(anchor, initialColor) / hide()。
 */
class ColorPopoverView(context: Context) : FrameLayout(context) {

    /** 用户改色时回调（ARGB），实时（拖动/输入/点预设即时）。 */
    var onColorChanged: ((Int) -> Unit)? = null

    var onDismiss: (() -> Unit)? = null

    private val dp = { v: Int -> (v * resources.displayMetrics.density).toInt() }

    private val dim = View(context).apply {
        layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        setBackgroundColor(Color.parseColor("#40000000")) // 半透明变暗（点它关闭）
        isClickable = true
        setOnClickListener { hide() }
    }
    private val panel = FrameLayout(context).apply {
        elevation = dp(8).toFloat()
        background = roundRect(Color.WHITE, dp(14))
    }
    private val arrow = View(context).apply {
        background = GradientDrawable().apply {
            setColor(Color.WHITE)
            setStroke(1, Color.parseColor("#0F000000"))
        }
    }
    private val closeBtn = TextView(context).apply {
        text = "×"
        textSize = 20f
        setTextColor(Color.parseColor("#999999"))
        gravity = Gravity.CENTER
        isClickable = true
        isFocusable = true
        background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.parseColor("#0F000000"))
        }
        setOnClickListener { hide() }
    }
    private val picker = ColorPickerView(context)

    private var anchor: View? = null
    private var positioned = false

    init {
        addView(dim)
        addView(arrow)
        addView(panel)
        panel.addView(picker, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        panel.addView(closeBtn, LayoutParams(dp(28), dp(28)).also {
            it.gravity = Gravity.TOP or Gravity.END
            it.topMargin = dp(8); it.rightMargin = dp(8)
        })
        picker.onColorChanged = { onColorChanged?.invoke(it) }
        visibility = GONE
    }

    @SuppressLint("ClickableViewAccessibility")
    fun show(anchor: View, initial: Int) {
        this.anchor = anchor
        picker.color = initial
        positioned = false
        visibility = VISIBLE
        // 等首帧布局拿到真实尺寸再定位
        panel.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
                panel.viewTreeObserver.removeOnPreDrawListener(this)
                if (!positioned) { position(); positioned = true }
                return true
            }
        })
    }

    fun hide() {
        if (visibility == GONE) return
        visibility = GONE
        onDismiss?.invoke()
    }

    /** 计算面板/三角位置（锚到圆点上方或下方）。 */
    private fun position() {
        val a = anchor ?: return
        val rootL = IntArray(2); getLocationOnScreen(rootL)
        val aL = IntArray(2); a.getLocationOnScreen(aL)
        val ax = aL[0] - rootL[0]
        val ay = aL[1] - rootL[1]
        val aw = a.width; val ah = a.height
        val rootW = width

        val panelW = dp(300).coerceAtMost(rootW - dp(24))
        val anchorCX = ax + aw / 2
        var panelX = anchorCX - panelW / 2
        panelX = panelX.coerceIn(dp(12), (rootW - panelW - dp(12)).coerceAtLeast(dp(12)))
        var arrowLeft = anchorCX - panelX
        arrowLeft = arrowLeft.coerceIn(dp(20), panelW - dp(20))

        // 量面板高
        val specW = MeasureSpec.makeMeasureSpec(panelW, MeasureSpec.EXACTLY)
        val specH = MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED)
        panel.measure(specW, specH)
        val panelH = panel.measuredHeight

        val gap = dp(8)          // 面板与圆点的视觉间距（三角占其中）
        val aboveRoom = ay - gap
        val placeAbove = panelH + dp(7) <= aboveRoom

        val panelTop = if (placeAbove) aboveRoom - panelH else ay + ah + gap
        val p = FrameLayout.LayoutParams(panelW, panelH)
        p.gravity = Gravity.TOP or Gravity.START
        p.leftMargin = panelX
        p.topMargin = panelTop
        panel.layoutParams = p

        // 三角：14dp 旋转 45° 的正方形，露出半个（7dp）
        val arrowSize = dp(14)
        val ap = FrameLayout.LayoutParams(arrowSize, arrowSize)
        ap.gravity = Gravity.TOP or Gravity.START
        ap.leftMargin = (panelX + arrowLeft - arrowSize / 2)
        ap.topMargin = if (placeAbove) panelTop + panelH - arrowSize / 2 else panelTop - arrowSize / 2
        arrow.layoutParams = ap
        arrow.rotation = 45f
        // 三角为白色，靠面板 elevation 阴影与背景分离（不单独描边，避免菱形四边都露线）
        arrow.background = GradientDrawable().apply { setColor(Color.WHITE) }
    }

    private fun roundRect(color: Int, radius: Int): GradientDrawable {
        val d = GradientDrawable()
        d.cornerRadius = radius.toFloat()
        d.setColor(color)
        return d
    }
}
