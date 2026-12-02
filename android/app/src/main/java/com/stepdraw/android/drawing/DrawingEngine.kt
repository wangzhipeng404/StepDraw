package com.stepdraw.android.drawing

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PointF
import android.graphics.RectF
import com.stepdraw.android.data.BrushKind
import com.stepdraw.android.data.Drawing
import com.stepdraw.android.data.StrokeJSON
import com.stepdraw.android.data.Tool
import com.stepdraw.android.data.UserAction
import com.stepdraw.android.data.UserFill
import com.stepdraw.android.data.UserStroke
import com.stepdraw.android.data.Size
import com.stepdraw.android.data.ViewTransform
import com.stepdraw.android.data.FitTransform
import com.stepdraw.android.data.fitTransform
import com.stepdraw.android.data.strokeLength
import com.stepdraw.android.util.maskToBitmap
import kotlin.math.min

// ============================================================
// 路径构建（与 ipad/DrawingEngine.swift 的 addSmoothPath / addStrokePath 同构）
// ============================================================

/** 中点法平滑折线（二次贝塞尔） */
private fun Path.appendSmooth(pts: List<PointF>) {
    if (pts.isEmpty()) return
    moveTo(pts[0].x, pts[0].y)
    if (pts.size < 3) {
        for (i in 1 until pts.size) lineTo(pts[i].x, pts[i].y)
        return
    }
    for (i in 1 until pts.size - 1) {
        val c = pts[i]
        val n = pts[i + 1]
        val midX = (c.x + n.x) / 2f
        val midY = (c.y + n.y) / 2f
        quadTo(c.x, c.y, midX, midY)
    }
    val last = pts[pts.size - 1]
    lineTo(last.x, last.y)
}

/** 普通折线 */
private fun Path.appendPlain(pts: List<PointF>) {
    if (pts.isEmpty()) return
    moveTo(pts[0].x, pts[0].y)
    for (i in 1 until pts.size) lineTo(pts[i].x, pts[i].y)
}

/** 画一条图案笔画，progress < 1 时按弧长截断（"笔画生长"动画用） */
private fun Path.appendStrokeWithProgress(pts: List<PointF>, progress: Float) {
    if (pts.size < 2) return
    if (progress >= 1f) {
        appendSmooth(pts)
        return
    }
    val total = strokeLength(pts)
    if (total <= 0f) {
        appendSmooth(pts)
        return
    }
    val target = progress * total
    var accumulated = 0f
    var cutIndex = pts.size - 1
    var cutFrac = 1f
    for (i in 1 until pts.size) {
        val seg = hypotF(pts[i], pts[i - 1])
        if (accumulated + seg >= target) {
            cutIndex = i
            cutFrac = if (seg > 0f) (target - accumulated) / seg else 0f
            break
        }
        accumulated += seg
    }
    val a = pts[cutIndex - 1]
    val b = pts[cutIndex]
    val cutPoint = PointF(a.x + (b.x - a.x) * cutFrac, a.y + (b.y - a.y) * cutFrac)
    appendSmooth(pts.subList(0, cutIndex) + cutPoint)
}

private fun hypotF(a: PointF, b: PointF): Float =
    kotlin.math.hypot((a.x - b.x).toDouble(), (a.y - b.y).toDouble()).toFloat()

// ============================================================
// 画笔渲染（与 web 端 renderUserStroke 同构，内容坐标系）
// ============================================================

/** 画一条用户笔画（上下文需已应用「适配+视图」变换） */
fun renderUserStroke(canvas: Canvas, stroke: UserStroke, paint: Paint) {
    val pts = stroke.points
    if (pts.isEmpty()) return
    paint.color = stroke.color
    paint.strokeCap = Paint.Cap.ROUND
    paint.strokeJoin = Paint.Join.ROUND
    paint.alpha = 255

    if (pts.size == 1) {
        val p = pts[0]
        val r = stroke.width / 2f
        when (stroke.kind) {
            BrushKind.PEN -> canvas.drawCircle(p.x, p.y, r, paint)
            BrushKind.PENCIL -> {
                paint.alpha = 204
                canvas.drawCircle(p.x, p.y, r, paint)
            }
            BrushKind.MARKER -> {
                paint.alpha = 102
                canvas.drawOval(RectF(p.x - r * 1.5f, p.y - r, p.x + r * 1.5f, p.y + r), paint)
            }
            BrushKind.BRUSH -> {
                paint.alpha = 153
                canvas.drawCircle(p.x, p.y, r, paint)
            }
        }
        paint.alpha = 255
        return
    }

    val path = Path()
    when (stroke.kind) {
        BrushKind.PEN -> {
            paint.style = Paint.Style.STROKE
            paint.strokeWidth = stroke.width
            path.appendSmooth(pts)
            canvas.drawPath(path, paint)
        }
        BrushKind.PENCIL -> {
            paint.style = Paint.Style.STROKE
            paint.strokeWidth = stroke.width
            paint.alpha = 178   // 0.7
            paint.pathEffect = DashPathEffectCompat(stroke.width, stroke.width / 2f)
            path.appendPlain(pts)
            canvas.drawPath(path, paint)
            paint.pathEffect = null
        }
        BrushKind.MARKER -> {
            paint.style = Paint.Style.STROKE
            paint.strokeWidth = stroke.width * 2f
            paint.alpha = 102   // 0.4
            path.appendSmooth(pts)
            canvas.drawPath(path, paint)
        }
        BrushKind.BRUSH -> {
            paint.style = Paint.Style.STROKE
            paint.strokeWidth = stroke.width * 1.5f
            paint.alpha = 153   // 0.6
            path.appendSmooth(pts)
            canvas.drawPath(path, paint)
        }
    }
    paint.alpha = 255
}

/**
 * 铅笔虚线效果。iPad 端用 [width, width/2]（on, off）。
 * 注意：width 是 on 长度，interval 是周期 = on + off，所以 off = interval - on。
 */
private fun DashPathEffectCompat(on: Float, off: Float) =
    android.graphics.DashPathEffect(floatArrayOf(on, off), 0f)

// ============================================================
// 离屏缓存（层坐标空间，恒为"无视图变换"）
// ============================================================

/**
 * 一张离屏位图 + 其 Canvas。
 * 生成一次后固化 bitmap，blit 时复用（避免每帧重复分配大位图）。
 */
class LayerCache(val width: Int, val height: Int, scale: Float) {
    val bitmap: Bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    val canvas: Canvas = Canvas(bitmap).apply { scale(scale, scale) }

    /** 把位图按视图变换画到目标画布（与 web 端 applyViewTransform 同公式：p' = s*(p-c)+c+t） */
    fun blit(into: Canvas, view: ViewTransform, sizeW: Float, sizeH: Float) {
        val cx = sizeW / 2f
        val cy = sizeH / 2f
        val s = view.scale
        into.save()
        into.translate(cx + view.tx, cy + view.ty)
        into.scale(s, s)
        into.translate(-cx, -cy)
        into.drawBitmap(bitmap, 0f, 0f, null)
        into.restore()
    }
}

// ============================================================
// 绘制引擎
// ============================================================

/**
 * 四层渲染（与 ipad/DrawingEngine.swift 同构）：
 * - outline：图案引导（全轮廓淡显）+ 已完成步骤 + 当前动画笔画（仅在加载图案时）
 * - history：用户已完成笔画
 * - brush：正在画的一笔
 * - pencil：笔尖预览（层坐标，固定尺寸）
 *
 * 支持"无图案自由绘制"：此时 outline 层为空白，用户笔迹用恒等适配（内容坐标=层坐标）。
 * 每帧由 CanvasHostView 调 render()。
 *
 * 缓存（都在"无视图变换"层空间；尺寸/内容变化才重建，视图变化只改 blit 变换）。
 */
class DrawingEngine {

    var layerWidth = 0
    var layerHeight = 0
    var renderScale = 1f

    // 图案播放状态（可空 = 自由绘制模式）
    var drawing: Drawing? = null
    var drawingID: String = ""
    var currentStep: Int = 0
    var stepProgress: Float = 0f
    var showGuide: Boolean = true
    var view: ViewTransform = ViewTransform.IDENTITY

    // 用户绘制（与 web 的 userActions 一致：笔画 + 填充按时间序混排，供撤销/擦除）
    var userActions: MutableList<UserAction> = mutableListOf()
    var liveStroke: UserStroke? = null
    /** 套索圈选中的点列（层坐标，画预览用；commit 时算填充） */
    var lassoPoints: MutableList<PointF> = mutableListOf()

    // 缓存
    private var guideCache: LayerCache? = null
    private var guideKey: String = ""
    private var doneCache: LayerCache? = null
    private var doneKey: String = ""
    private var strokeCache: LayerCache? = null
    private var strokeCacheKey: String = ""
    private var fillCache: LayerCache? = null
    private var fillCacheKey: String = ""
    /** 用户内容变化计数（增/删/清） */
    var contentVersion: Int = 0

    // 脏标记：只有输入变化的层才重建位图（避免每帧 4 次全分辨率分配）
    private var outlineDirty = true
    private var historyDirty = true
    private var brushDirty = true
    private var lastView: ViewTransform? = null
    private var lastBrushFingerprint: String? = null

    private val outlinePaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val patternPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val userPaint = Paint(Paint.ANTI_ALIAS_FLAG)

    private val guideStroke = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        color = Color.parseColor("#333333")
        alpha = 38  // 0.15 * 255
    }
    private val doneStroke = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        color = Color.BLACK
    }
    private val highlightStroke = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        color = Color.parseColor("#E53935")
    }

    // MARK: 内容空间适配（有图案=按 viewBox，无图案=恒等）

    fun currentFit(sizeW: Float, sizeH: Float): FitTransform {
        val d = drawing ?: return FitTransform(1f, 0f, 0f)
        return fitTransform(Size(sizeW.toInt(), sizeH.toInt()), d)
    }

    // MARK: 每帧渲染

    /**
     * 渲染四层。[drawOutline] / [drawHistory] / [drawBrush] 分别把内容画进给定画布
     * （宿主 View 的四层各自传入自己的 Canvas），pencil 画在 brush 之上（同一画布）。
     */
    fun render() {
        val w = layerWidth
        val h = layerHeight
        if (w <= 0 || h <= 0) return

        val fit = currentFit(w.toFloat(), h.toFloat())

        // 图案相关缓存（无图案时清空）
        val d = drawing
        if (d != null && d.steps.isNotEmpty()) {
            if (refreshGuideCache(d)) outlineDirty = true
            if (refreshDoneCache(d)) outlineDirty = true
        } else {
            if (guideCache != null || doneCache != null) {
                guideCache = null; guideKey = ""
                doneCache = null; doneKey = ""
                outlineDirty = true
            }
        }

        // 用户笔迹缓存（始终）
        if (refreshUserCache(fit)) historyDirty = true
        // 用户填充缓存（画进 outline 层，介于引导与已完成线之间）
        if (refreshFillCache()) outlineDirty = true

        // 视图变化：四层都需重新 blit
        if (lastView != view) {
            lastView = view
            outlineDirty = true
            historyDirty = true
            brushDirty = true
            lastBrushFingerprint = null
        }
    }

    // MARK: 脏标记入口

    fun markPlayingStateDirty() { outlineDirty = true }
    fun markContentDirty() { historyDirty = true; brushDirty = true; outlineDirty = true }
    fun markAllDirty() {
        outlineDirty = true
        historyDirty = true
        brushDirty = true
        lastBrushFingerprint = null
    }
    fun invalidateAll() {
        guideKey = ""
        doneKey = ""
        strokeCacheKey = ""
        fillCacheKey = ""
    }

    // MARK: 缓存刷新（key 变化时重建，返回是否重建）

    private fun refreshGuideCache(drawing: Drawing): Boolean {
        val key = "$drawingID|${layerWidth}x${layerHeight}|${if (showGuide) 1 else 0}"
        if (key == guideKey) return false
        guideKey = key
        if (!showGuide) {
            guideCache = null
            return true
        }
        val fit = fitTransform(Size(layerWidth, layerHeight), drawing)
        val cache = newCache() ?: return true
        cache.canvas.save()
        applyContentTransform(cache.canvas, fit, ViewTransform.IDENTITY)
        for (step in drawing.steps) {
            for (stroke in step.strokes) {
                guideStroke.strokeWidth = stroke.width.toFloat()
                val pts = stroke.cgPoints
                if (pts.size >= 2) {
                    val p = Path().apply { appendSmooth(pts) }
                    cache.canvas.drawPath(p, guideStroke)
                }
            }
        }
        cache.canvas.restore()
        guideCache = cache
        return true
    }

    private fun refreshDoneCache(drawing: Drawing): Boolean {
        val key = "$drawingID|${layerWidth}x${layerHeight}|$currentStep"
        if (key == doneKey) return false
        doneKey = key
        val fit = fitTransform(Size(layerWidth, layerHeight), drawing)
        val cache = newCache() ?: return true
        cache.canvas.save()
        applyContentTransform(cache.canvas, fit, ViewTransform.IDENTITY)
        val upTo = min(currentStep, drawing.steps.size)
        for (i in 0 until upTo) {
            for (stroke in drawing.steps[i].strokes) {
                doneStroke.strokeWidth = stroke.width.toFloat()
                val pts = stroke.cgPoints
                if (pts.size >= 2) {
                    val p = Path().apply { appendSmooth(pts) }
                    cache.canvas.drawPath(p, doneStroke)
                }
            }
        }
        cache.canvas.restore()
        doneCache = cache
        return true
    }

    private fun refreshUserCache(fit: FitTransform): Boolean {
        val key = "$drawingID|${layerWidth}x${layerHeight}|${userActions.size}|$contentVersion"
        if (key == strokeCacheKey) return false
        strokeCacheKey = key
        if (userActions.none { it is UserAction.Stroke }) {
            strokeCache = null
            return true
        }
        val cache = newCache() ?: return true
        cache.canvas.save()
        // 关键：缓存按"恒等视图"烘焙（与 web 的 strokeCache 一致），视图变换只在 blit 时叠加。
        // 否则缩放/平移时笔画不跟随。
        applyContentTransform(cache.canvas, fit, ViewTransform.IDENTITY)
        for (a in userActions) {
            if (a is UserAction.Stroke) renderUserStroke(cache.canvas, a.stroke, userPaint)
        }
        cache.canvas.restore()
        strokeCache = cache
        return true
    }

    /**
     * 用户填充缓存。mask 是「层空间」位图（layerWidth×layerHeight，renderScale=1 时即位图尺寸），
     * 与引导/已完成线同坐标系：按层空间原点(0,0)画进缓存，blit 时叠加视图变换即可跟随缩放/平移。
     *
     * 增量（与 web bakedFills 前缀追加一致）：已涂区域按引用前缀匹配——只追加了新的
     * 填充（或 contentVersion 因笔画变化而变、填充序列没动）时，只在旧缓存上补染新增块；
     * 擦除/撤销破坏前缀 → 整层重建。避免"涂了 N 个区域后每次提交都把 N 块按全分辨率重染"。
     */
    private var bakedFills: List<UserFill> = emptyList()

    private fun refreshFillCache(): Boolean {
        val key = "$drawingID|${layerWidth}x${layerHeight}|$contentVersion"
        if (key == fillCacheKey) return false
        fillCacheKey = key
        val fills = userActions.filterIsInstance<UserAction.Fill>().map { it.fill }
        if (fills.isEmpty()) {
            fillCache = null
            bakedFills = emptyList()
            return true
        }
        val existing = fillCache
        // 前缀引用匹配 + 尺寸一致（尺寸变化后旧位图作废）→ 增量补染新增块
        if (existing != null &&
            existing.width == (layerWidth * renderScale).toInt() &&
            existing.height == (layerHeight * renderScale).toInt() &&
            bakedFills.size <= fills.size &&
            bakedFills.withIndex().all { (i, f) -> fills[i] === f }
        ) {
            for (i in bakedFills.size until fills.size) {
                val tint = tintMask(fills[i])
                existing.canvas.drawBitmap(tint, 0f, 0f, null)
                tint.recycle()
            }
            bakedFills = fills
            return true
        }
        val cache = newCache() ?: return true
        for (f in fills) {
            val tint = tintMask(f)
            cache.canvas.drawBitmap(tint, 0f, 0f, null)
            tint.recycle()
        }
        fillCache = cache
        bakedFills = fills
        return true
    }

    /** 把 UserFill 的 mask（层空间，255=区域内）按颜色上色，返回位图（mask.w×mask.h） */
    private fun tintMask(fill: UserFill): Bitmap {
        val out = Bitmap.createBitmap(fill.w, fill.h, Bitmap.Config.ARGB_8888)
        val c = Canvas(out)
        val white = maskToBitmap(fill.mask, fill.w, fill.h)
        c.drawBitmap(white, 0f, 0f, null)
        white.recycle()
        c.drawColor(fill.color, android.graphics.PorterDuff.Mode.SRC_IN)
        return out
    }

    private fun newCache(): LayerCache? {
        val bw = (layerWidth * renderScale).toInt()
        val bh = (layerHeight * renderScale).toInt()
        if (bw <= 0 || bh <= 0) return null
        return LayerCache(bw, bh, renderScale)
    }

    // MARK: 各层绘制（画布需已按 renderScale 缩放）

    /** 内容坐标 -> 层坐标 的变换应用到画布上（适配 + 视图） */
    private fun applyContentTransform(canvas: Canvas, fit: FitTransform, view: ViewTransform) {
        val cx = layerWidth / 2f
        val cy = layerHeight / 2f
        val s = view.scale
        val tx = s * fit.offsetX + view.tx + cx * (1f - s)
        val ty = s * fit.offsetY + view.ty + cy * (1f - s)
        canvas.concat(
            android.graphics.Matrix().apply {
                setScale(s * fit.scale, s * fit.scale)
                postTranslate(tx, ty)
            }
        )
    }

    /** 画 outline 层：引导 + 已完成 + 当前动画笔画 */
    fun drawOutline(canvas: Canvas) {
        val d = drawing
        outlinePaint.color = Color.WHITE
        canvas.drawRect(0f, 0f, layerWidth.toFloat(), layerHeight.toFloat(), outlinePaint)
        // 层位图统一烘焙在「恒等视图」层空间；视图变换只由 blitLayer 施加一次。
        // 这里不能再叠视图，否则会和 blitLayer 的视图叠加成两次（缩放/平移 2 倍速、且用旧视图）。
        if (d == null) {
            // 自由绘制：无图案，只在白底上画用户填充
            fillCache?.blit(canvas, ViewTransform.IDENTITY, layerWidth.toFloat(), layerHeight.toFloat())
            return
        }
        val fit = currentFit(layerWidth.toFloat(), layerHeight.toFloat())
        guideCache?.blit(canvas, ViewTransform.IDENTITY, layerWidth.toFloat(), layerHeight.toFloat())
        // 填充在引导之上、已完成图案线之下（涂色本效果：黑线压在色块上）
        fillCache?.blit(canvas, ViewTransform.IDENTITY, layerWidth.toFloat(), layerHeight.toFloat())
        doneCache?.blit(canvas, ViewTransform.IDENTITY, layerWidth.toFloat(), layerHeight.toFloat())
        // 当前步骤动画部分（内容坐标 + fit；视图由 blitLayer 施加）
        canvas.save()
        applyContentTransform(canvas, fit, ViewTransform.IDENTITY)
        renderCurrentStep(canvas, d)
        canvas.restore()
    }

    /** 画 history 层：用户已完成笔画 */
    fun drawHistory(canvas: Canvas) {
        canvas.drawColor(Color.TRANSPARENT, android.graphics.PorterDuff.Mode.CLEAR)
        // strokeCache 烘焙时已是「恒等视图」层空间，这里只按恒等视图合成进层位图；
        // 视图变换只由 blitLayer 施加一次（再叠 view 会与 blitLayer 双重变换）。
        strokeCache?.blit(canvas, ViewTransform.IDENTITY, layerWidth.toFloat(), layerHeight.toFloat())
    }

    /** 画 brush 层：正在画的一笔 + pencil 笔尖预览 */
    fun drawBrush(canvas: Canvas) {
        canvas.drawColor(Color.TRANSPARENT, android.graphics.PorterDuff.Mode.CLEAR)
        val live = liveStroke ?: return
        val fit = currentFit(layerWidth.toFloat(), layerHeight.toFloat())
        // liveStroke 点列是内容坐标；只套 fit 进「恒等视图」层空间，视图由 blitLayer 施加。
        canvas.save()
        applyContentTransform(canvas, fit, ViewTransform.IDENTITY)
        renderUserStroke(canvas, live, userPaint)
        canvas.restore()
    }

    // MARK: 当前步骤动画

    private fun renderCurrentStep(canvas: Canvas, drawing: Drawing) {
        if (currentStep >= drawing.steps.size) return
        val strokes = drawing.steps[currentStep].strokes
        if (strokes.isEmpty()) return

        if (stepProgress >= 1f) {
            for (stroke in strokes) drawFullStroke(canvas, stroke)
            return
        }

        val lengths = strokes.map { strokeLength(it.cgPoints) }
        val total = lengths.sum()
        val highlight = highlightStroke

        if (total == 0f) {
            val per = stepProgress * strokes.size
            val done = per.toInt()
            for (i in 0 until min(done, strokes.size)) drawFullStroke(canvas, strokes[i])
            if (done < strokes.size) {
                highlightStroke.strokeWidth = strokes[done].width.toFloat()
                drawPartialStroke(canvas, strokes[done], (per - done).toFloat(), highlight)
            }
        } else {
            val target = stepProgress * total
            var acc = 0f
            for (i in lengths.indices) {
                val len = lengths[i]
                if (acc + len >= target) {
                    for (j in 0 until i) drawFullStroke(canvas, strokes[j])
                    val prog = if (len > 0f) (target - acc) / len else 1f
                    highlightStroke.strokeWidth = strokes[i].width.toFloat()
                    drawPartialStroke(canvas, strokes[i], prog, highlight)
                    return
                }
                acc += len
            }
            for (stroke in strokes) drawFullStroke(canvas, stroke)
        }
    }

    private fun drawFullStroke(canvas: Canvas, stroke: StrokeJSON) {
        doneStroke.strokeWidth = stroke.width.toFloat()
        val pts = stroke.cgPoints
        if (pts.size < 2) return
        val p = Path().apply { appendSmooth(pts) }
        canvas.drawPath(p, doneStroke)
    }

    private fun drawPartialStroke(canvas: Canvas, stroke: StrokeJSON, progress: Float, paint: Paint) {
        paint.strokeWidth = stroke.width.toFloat()
        val pts = stroke.cgPoints
        if (pts.size < 2) return
        val p = Path().apply { appendStrokeWithProgress(pts, progress) }
        canvas.drawPath(p, paint)
    }

    // MARK: 导出（原始视图，不受当前缩放/平移影响）

    /**
     * 合成完整作品：有图案时含全步骤+引导（若开），外加用户笔迹；无图案时仅用户笔迹。
     * 返回 3x 分辨率 Bitmap。
     */
    fun exportBitmap(): Bitmap? {
        val sizeW = if (layerWidth == 0) 800 else layerWidth
        val sizeH = if (layerHeight == 0) 800 else layerHeight
        val scale = 3f
        val w = (sizeW * scale).toInt()
        val h = (sizeH * scale).toInt()
        if (w <= 0 || h <= 0) return null
        val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap).apply { scale(scale, scale) }
        outlinePaint.color = Color.WHITE
        canvas.drawRect(0f, 0f, sizeW.toFloat(), sizeH.toFloat(), outlinePaint)

        // 临时切到导出尺寸计算 fit
        val savedW = layerWidth; val savedH = layerHeight
        layerWidth = sizeW.toInt(); layerHeight = sizeH.toInt()
        val fit = currentFit(sizeW.toFloat(), sizeH.toFloat())

        val d = drawing
        if (d != null) {
            // 引导层（导出时若开启则带上）
            if (showGuide) {
                val gPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    style = Paint.Style.STROKE
                    strokeCap = Paint.Cap.ROUND
                    strokeJoin = Paint.Join.ROUND
                    color = Color.parseColor("#333333")
                    alpha = 38
                }
                canvas.save()
                applyContentTransform(canvas, fit, ViewTransform.IDENTITY)
                for (step in d.steps) {
                    for (stroke in step.strokes) {
                        gPaint.strokeWidth = stroke.width.toFloat()
                        val pts = stroke.cgPoints
                        if (pts.size >= 2) {
                            val p = Path().apply { appendSmooth(pts) }
                            canvas.drawPath(p, gPaint)
                        }
                    }
                }
                canvas.restore()
            }
            // 用户填充（在引导之上、全部图案线之下，与渲染层一致）
            for (a in userActions) {
                if (a is UserAction.Fill) {
                    val tint = tintMask(a.fill)
                    canvas.drawBitmap(tint, 0f, 0f, null)
                    tint.recycle()
                }
            }
            // 全部步骤（合成完整作品，而非当前播放进度）
            canvas.save()
            applyContentTransform(canvas, fit, ViewTransform.IDENTITY)
            for (i in d.steps.indices) {
                for (stroke in d.steps[i].strokes) {
                    doneStroke.strokeWidth = stroke.width.toFloat()
                    val pts = stroke.cgPoints
                    if (pts.size >= 2) {
                        val p = Path().apply { appendSmooth(pts) }
                        canvas.drawPath(p, doneStroke)
                    }
                }
            }
            canvas.restore()
        }

        // 用户笔迹（始终，在图案之上）
        if (userActions.any { it is UserAction.Stroke }) {
            canvas.save()
            applyContentTransform(canvas, fit, ViewTransform.IDENTITY)
            for (a in userActions) {
                if (a is UserAction.Stroke) renderUserStroke(canvas, a.stroke, userPaint)
            }
            canvas.restore()
        }

        layerWidth = savedW
        layerHeight = savedH
        return bitmap
    }

    // MARK: 填充/擦除 支持（与 web 的 buildUnderlay 同构）

    /**
     * 构建「可见线条」合成图（层空间，透明底），用于漫水/套索填充的墙判定。
     * 包含：已完成图案步骤 + 当前步已生长部分 + 用户手绘笔画（笔画作墙）。
     * 已喷涂的填充是色块不是线，不作墙（与 web 一致）。
     *
     * [fillScale]：填充管线相对层分辨率的缩放（≤1，与 web getFillDpr 的 1.5MP 上限同构）：
     * 逐像素 flood/套索是 O(画布面积)，全分辨率（1080p≈2.6MP）在低端机上要秒级；
     * 掩码按 ~1.5MP 算、显示时放大回层尺寸，边界偏差 ≤0.5 掩码像素，肉眼不可见。
     * [actions]：用户操作快照（主线程拷贝后传入），让本函数可安全在后台线程执行
     * （期间主线程继续 tick/渲染，直接读可变 userActions 会 CME）。
     */
    fun buildUnderlay(fillScale: Float = 1f, actions: List<UserAction>? = null): Bitmap {
        val s = renderScale * fillScale.coerceIn(0.25f, 1f)
        val w = (layerWidth * s).toInt().coerceAtLeast(1)
        val h = (layerHeight * s).toInt().coerceAtLeast(1)
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp).apply { scale(s, s) }
        val acts = actions ?: userActions
        val fit = currentFit(layerWidth.toFloat(), layerHeight.toFloat())
        val d = drawing

        val wallPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
            color = Color.BLACK
        }

        if (d != null) {
            // 前序步骤：完整画浓
            c.save()
            applyContentTransform(c, fit, ViewTransform.IDENTITY)
            for (i in 0 until min(currentStep, d.steps.size)) {
                for (stroke in d.steps[i].strokes) {
                    wallPaint.strokeWidth = stroke.width.toFloat()
                    val pts = stroke.cgPoints
                    if (pts.size >= 2) c.drawPath(Path().apply { appendSmooth(pts) }, wallPaint)
                }
            }
            // 当前步骤：只画已生长部分
            if (currentStep < d.steps.size && stepProgress > 0f) {
                for (stroke in d.steps[currentStep].strokes) {
                    if (stepProgress >= 1f) {
                        wallPaint.strokeWidth = stroke.width.toFloat()
                        val pts = stroke.cgPoints
                        if (pts.size >= 2) c.drawPath(Path().apply { appendSmooth(pts) }, wallPaint)
                    } else {
                        // 简化：当前步按整体 progress 截断（与 renderCurrentStep 的多笔画映射略有差异，够用）
                        wallPaint.strokeWidth = stroke.width.toFloat()
                        val pts = stroke.cgPoints
                        if (pts.size >= 2) {
                            c.drawPath(Path().apply { appendStrokeWithProgress(pts, stepProgress.coerceIn(0f, 1f)) }, wallPaint)
                        }
                    }
                }
            }
            c.restore()
        }

        // 用户手绘笔画作墙（层空间烘焙，恒等视图；用实心平滑线，避免虚线/半透明产生墙缺口）
        if (acts.any { it is UserAction.Stroke }) {
            c.save()
            applyContentTransform(c, fit, ViewTransform.IDENTITY)
            for (a in acts) {
                if (a is UserAction.Stroke) {
                    val pts = a.stroke.points
                    if (pts.size >= 2) {
                        wallPaint.alpha = 255
                        wallPaint.pathEffect = null
                        wallPaint.strokeWidth = a.stroke.width
                        c.drawPath(Path().apply { appendSmooth(pts) }, wallPaint)
                    }
                }
            }
            c.restore()
        }
        return bmp
    }

    /**
     * 采样层空间点 (lx,ly) 处的合成颜色（白底 + 引导 + 填充 + 已完成图案线 + 用户笔画）。
     * 供取色器使用：把所见颜色设为当前画笔色。点越界返回 null。
     */
    fun sampleColor(lx: Float, ly: Float): Int? {
        if (layerWidth <= 0 || layerHeight <= 0) return null
        val bx = (lx * renderScale).toInt()
        val by = (ly * renderScale).toInt()
        val bw = (layerWidth * renderScale).toInt()
        val bh = (layerHeight * renderScale).toInt()
        if (bx < 0 || by < 0 || bx >= bw || by >= bh) return null
        val bmp = Bitmap.createBitmap(bw, bh, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp).apply { scale(renderScale, renderScale) }
        drawOutline(c)          // 白底 + 引导 + 填充 + 已完成 + 当前步
        drawHistory(c)          // 用户笔画
        val px = IntArray(1)
        bmp.getPixels(px, 0, 1, bx.toInt(), by.toInt(), 1, 1)
        bmp.recycle()
        return px[0]
    }

    /** 套索预览：圈选中的多边形（画在 brush 层，跟随视图）。无套索时返回 false。 */
    fun drawLassoPreview(canvas: Canvas): Boolean {
        if (lassoPoints.size < 2) return false
        canvas.save()
        // lassoPoints 由 layerSeed 换算为「underlay 位图空间」= 层位图坐标（fit 已含、无视图），
        // 与 fillCache/strokeCache 的绘制口径一致：直接 1:1 画进层位图，不再叠 fit（否则双重适配），
        // 视图变换由 blitLayer 统一施加一次。
        val p = Path().apply {
            moveTo(lassoPoints[0].x, lassoPoints[0].y)
            for (i in 1 until lassoPoints.size) lineTo(lassoPoints[i].x, lassoPoints[i].y)
            close()
        }
        canvas.drawPath(p, Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = 0x1FE53935.toInt()   // 淡红填充
        })
        canvas.drawPath(p, Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            color = 0xE5E53935.toInt()
            strokeWidth = 1.5f / view.scale   // 屏幕像素恒定
            pathEffect = android.graphics.DashPathEffect(floatArrayOf(6f / view.scale, 4f / view.scale), 0f)
        })
        canvas.restore()
        return true
    }
}
