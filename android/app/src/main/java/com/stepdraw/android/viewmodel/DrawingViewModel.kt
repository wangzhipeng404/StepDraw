package com.stepdraw.android.viewmodel

import android.app.Activity
import android.graphics.Color
import android.graphics.PointF
import android.os.Handler
import android.os.Looper
import com.stepdraw.android.data.BrushKind
import com.stepdraw.android.data.DataStore
import com.stepdraw.android.data.Drawing
import com.stepdraw.android.data.DrawingItem
import com.stepdraw.android.data.FitTransform
import com.stepdraw.android.data.Size
import com.stepdraw.android.data.Tool
import com.stepdraw.android.data.UserAction
import com.stepdraw.android.data.UserFill
import com.stepdraw.android.data.UserStroke
import com.stepdraw.android.data.UndoDelta
import com.stepdraw.android.data.ViewTransform
import com.stepdraw.android.data.clampScale
import com.stepdraw.android.data.toImagePoint
import com.stepdraw.android.data.toLayerPoint
import com.stepdraw.android.data.strokeLength
import com.stepdraw.android.data.brushKind
import com.stepdraw.android.drawing.DrawingEngine
import com.stepdraw.android.util.FillResult
import com.stepdraw.android.util.floodFill
import com.stepdraw.android.util.isPointInMask
import com.stepdraw.android.util.lassoFill
import com.stepdraw.android.util.pointToPolylineDistance
import java.io.File
import java.io.FileOutputStream
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlin.math.abs

/**
 * 主界面状态：播放 + 绘制 + 视图 + 数据，全部集中在这里（与 ipad/DrawingViewModel.swift 同构）。
 * CanvasHostView 每帧调 tick()：推进动画 → 引擎渲染。
 */
class DrawingViewModel(private val activity: Activity) {

    // MARK: 引擎

    val engine = DrawingEngine()

    // MARK: 数据

    @Volatile var drawing: Drawing? = null
    @Volatile var categoryId: String = ""
    @Volatile var loadingDrawing: Boolean = false
    @Volatile var loadError: String? = null

    /**
     * 加载状态变化回调（加载开始 / 完成 / 出错时，主线程调用）。
     * 由宿主同步"加载遮罩"。关键：遮罩可见性不能只依赖渲染帧循环的 onFrame——
     * 渲染一旦抛异常，onFrame 会被跳过，遮罩就会永久卡住。加载协程自己结束时
     * 直接回调宿主更新遮罩，与渲染健康度解耦。
     */
    var onLoadingStateChanged: (() -> Unit)? = null

    // MARK: 播放状态

    var currentStep: Int = 0
    var stepProgress: Float = 0f
    var playing: Boolean = false
    var speed: Float = 1f          // 0.5 / 1 / 2
    var showGuide: Boolean = true

    // MARK: 绘制状态

    var drawingMode: Boolean = true      // 默认进入绘制模式
    var tool: Tool = Tool.PEN            // 当前工具（8 种，与 web STROKE_TYPES 一致）
    var brushColor: Int = Color.BLACK
    var brushWidth: Float = 4f          // 内容坐标系线宽
    @Volatile var canUndo: Boolean = false
    /** 撤销增量栈（与 web 一致：add/erase/clear 逆操作） */
    private val undoStack = ArrayDeque<UndoDelta>()

    // MARK: 视图变换

    var view: ViewTransform = ViewTransform.IDENTITY
    @Volatile var showScaleIndicator: Boolean = false
    private val mainHandler = Handler(Looper.getMainLooper())
    private var scaleIndicatorRunnable: Runnable? = null

    // MARK: 播放进度（进度条按需读取）

    @Volatile var progressSliderValue: Float = 0f
    @Volatile var sliderEditing: Boolean = false

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    init {
        engine.showGuide = showGuide
    }

    // MARK: - 初始化与加载

    private var lastCategoryId: String? = null
    private var lastItem: DrawingItem? = null

    fun loadDrawing(categoryId: String, item: DrawingItem) {
        this.categoryId = categoryId
        lastCategoryId = categoryId
        lastItem = item
        loadingDrawing = true
        loadError = null
        resetCanvasState()
        onLoadingStateChanged?.invoke()   // 加载开始：立即显示遮罩（不等渲染帧）
        scope.launch {
            try {
                // 超时兜底：网络卡死（DNS/TLS/读超时）时 25s 强制失败，
                // 避免"图案加载中"遮罩无限旋转（遮罩只在协程结束时才隐藏）。
                val d = withTimeout(25_000L) {
                    DataStore.getInstance().loadDrawing(categoryId, item.id)
                }
                this@DrawingViewModel.drawing = d
                engine.drawing = d
                lastSyncedPlayingState = null
            } catch (t: Throwable) {
                // 比 Exception 更宽：OOM / StackOverflow 等 Error 也会让加载失败。
                // 若只 catch Exception，Error 会绕过下面两行（loadingDrawing=false、
                // onLoadingStateChanged），遮罩就永久卡在"图案加载中…"。
                when {
                    t is kotlinx.coroutines.TimeoutCancellationException ->
                        loadError = "加载超时（网络慢或无法访问数据源），点重试再试"
                    t is kotlinx.coroutines.CancellationException -> throw t   // 作用域被取消（页面销毁）：正常取消，不弹错误
                    else -> loadError = "图案加载失败（${t.message ?: t::class.simpleName}），点重试再试"
                }
            }
            loadingDrawing = false
            // 加载结束（成功/失败/超时）都在这直接更新遮罩。
            // 不依赖 onFrame：渲染帧循环一旦异常，onFrame 不再执行，
            // 遮罩会永久卡在"图案加载中…"。
            onLoadingStateChanged?.invoke()
        }
    }

    /** 加载失败/超时后重试（遮罩上的"重试"按钮） */
    fun retryLoad() {
        val cid = lastCategoryId
        val item = lastItem
        if (cid == null || item == null) return
        loadDrawing(cid, item)
    }

    /** 换一个图案时重置画布内容（不重置视图） */
    private fun resetCanvasState() {
        currentStep = 0
        stepProgress = 0f
        playing = false
        progressSliderValue = 0f
        engine.userActions.clear()
        engine.liveStroke = null
        engine.lassoPoints.clear()
        liveActive = false
        livePoints.clear()
        undoStack.clear()
        engine.contentVersion += 1
        canUndo = false
        view = ViewTransform.IDENTITY
    }

    // MARK: - 每帧推进

    /// 播放状态快照（用于按需置脏 outline 层）
    private class Snap(val id: String, val step: Int, val progress: Float, val guide: Boolean)

    private var lastSyncedPlayingState: Snap? = null

    fun tick() {
        // 视图变换始终同步（自由绘制下平移/缩放也依赖它）
        engine.view = view

        val d = drawing
        if (d == null) {
            // 自由绘制模式：无图案，outline 层留空
            engine.drawing = null
            engine.drawingID = ""
            engine.render()
            return
        }
        // 同步播放状态到引擎
        engine.drawing = d
        engine.drawingID = d.id
        engine.currentStep = currentStep
        engine.stepProgress = stepProgress
        engine.showGuide = showGuide

        val snap = Snap(d.id, currentStep, stepProgress, showGuide)
        val last = lastSyncedPlayingState
        if (last == null || last.id != snap.id || last.step != snap.step ||
            last.progress != snap.progress || last.guide != snap.guide
        ) {
            engine.markPlayingStateDirty()
            lastSyncedPlayingState = snap
        }

        if (playing) {
            advanceAnimation()
            engine.markPlayingStateDirty()
        }

        engine.render()
        if (!sliderEditing) {
            progressSliderValue = globalProgress()
        }
    }

    val totalSteps: Int
        get() = drawing?.steps?.size ?: 0

    /** 全局进度（0~1，按步数均分，与 web 端 getGlobalProgress 一致） */
    fun globalProgress(): Float {
        val n = totalSteps
        if (n == 0) return 0f
        return (currentStep + stepProgress) / n
    }

    // 动画：基础速度每秒 100 内容像素（按当前步长度换算为进度增量）
    private fun advanceAnimation() {
        val d = drawing
        if (d == null || currentStep >= d.steps.size) {
            playing = false
            return
        }
        val step = d.steps[currentStep]
        var stepLength = 0f
        for (s in step.strokes) stepLength += strokeLength(s.cgPoints)
        if (stepLength <= 0f) {
            // 零长度步骤：直接跳到下一步
            if (currentStep < totalSteps - 1) {
                currentStep += 1
                stepProgress = 0f
            } else {
                playing = false
            }
            return
        }

        // 每帧约 16.6ms；用固定 dt 近似（Choreographer 频率稳定）
        val dt = 1.0 / 60.0
        val pixels = 100.0 * dt * speed
        stepProgress += (pixels / stepLength).toFloat()

        if (stepProgress >= 1f) {
            if (currentStep < totalSteps - 1) {
                currentStep += 1
                stepProgress = 0f
            } else {
                stepProgress = 1f
                playing = false
            }
        }
    }

    // MARK: - 播放控制

    fun togglePlay() {
        if (playing) {
            playing = false
            return
        }
        // 已播完则从头开始
        if (currentStep == totalSteps - 1 && stepProgress >= 1f) {
            currentStep = 0
            stepProgress = 0f
        }
        playing = true
    }

    fun prevStep() {
        if (stepProgress > 0.02f) {
            stepProgress = 0f
        } else if (currentStep > 0) {
            currentStep -= 1
            stepProgress = 0f
        }
    }

    fun nextStep() {
        if (stepProgress < 1f) {
            stepProgress = 1f
        } else if (currentStep < totalSteps - 1) {
            currentStep += 1
            stepProgress = 0f
        }
    }

    fun replay() {
        currentStep = 0
        stepProgress = 0f
        playing = true
    }

    fun cycleSpeed() {
        val speeds = floatArrayOf(0.5f, 1f, 2f)
        var i = -1
        for (k in speeds.indices) {
            if (speeds[k] == speed) { i = k; break }
        }
        if (i < 0) i = 1
        speed = speeds[(i + 1) % speeds.size]
    }

    fun toggleGuide() {
        showGuide = !showGuide
    }

    /** 切换 绘制/移动 模式。从绘制切走时先收尾当前笔画，避免残留半笔。 */
    fun toggleDrawMode() {
        if (drawingMode) {
            endStroke()          // 此时仍是绘制模式，能正常收尾
        }
        drawingMode = !drawingMode
    }

    /** 拖动进度条（暂停播放） */
    fun setGlobalProgress(value: Float) {
        playing = false
        val n = totalSteps
        if (n == 0) return
        val f = value * n
        val step = minOf(f.toInt(), n - 1)
        currentStep = step
        stepProgress = (f - step).toFloat()
        progressSliderValue = value
    }

    /**
     * 清除图案，回到空白画布。
     * 用户笔迹存的是图案内容坐标，与空白画布的坐标空间不同，必须一并清除。
     */
    fun removePattern() {
        drawing = null
        categoryId = ""
        lastSyncedPlayingState = null
        resetCanvasState()
        showToast("已回到空白画布")
    }

    // MARK: - 视图（平移 / 缩放 / 复位）

    fun pan(deltaX: Float, deltaY: Float) {
        view = ViewTransform(view.scale, view.tx + deltaX, view.ty + deltaY)
        flashScale()
    }

    /** 以锚点（相对画布中心，层坐标）缩放 */
    fun pinch(factor: Float, anchorX: Float, anchorY: Float) {
        val newScale = clampScale(view.scale * factor)
        val applied = newScale / view.scale
        if (abs(applied - 1f) < 0.0001f) return
        view = ViewTransform(
            scale = newScale,
            tx = anchorX - applied * (anchorX - view.tx),
            ty = anchorY - applied * (anchorY - view.ty),
        )
        flashScale()
    }

    fun resetView() {
        view = ViewTransform.IDENTITY
        flashScale()
    }

    private fun flashScale() {
        showScaleIndicator = true
        scaleIndicatorRunnable?.let { mainHandler.removeCallbacks(it) }
        val r = Runnable {
            showScaleIndicator = false
        }
        scaleIndicatorRunnable = r
        mainHandler.postDelayed(r, 800)
    }

    // MARK: - 用户绘制（8 种工具：4 绘制 + 填充/套索/橡皮/取色，与 web STROKE_TYPES 一致）

    private val livePoints = mutableListOf<PointF>()   // 当前笔画的内容坐标点
    private var liveActive = false

    /** 层坐标 -> 内容坐标（有图案按 viewBox 适配，无图案恒等=层坐标） */
    private fun contentPoint(layerX: Float, layerY: Float): PointF {
        val w = if (engine.layerWidth == 0) 800 else engine.layerWidth
        val h = if (engine.layerHeight == 0) 800 else engine.layerHeight
        val fit = engine.currentFit(w.toFloat(), h.toFloat())
        return toImagePoint(
            PointF(layerX, layerY),
            Size(w, h),
            fit,
            view,
        )
    }

    /**
     * 触点（当前视图下的层坐标）-> underlay/层空间坐标（去掉视图变换）。
     * 填充掩码/underlay 都建在"恒等视图"的层空间，种子必须换算到同一空间，
     * 才能在缩放/平移下也命中正确位置（与 web toImagePoint 去视图一致）。
     */
    private fun layerSeed(layerX: Float, layerY: Float): PointF {
        val w = if (engine.layerWidth == 0) 800 else engine.layerWidth
        val h = if (engine.layerHeight == 0) 800 else engine.layerHeight
        val fit = engine.currentFit(w.toFloat(), h.toFloat())
        val content = toImagePoint(PointF(layerX, layerY), Size(w, h), fit, view)
        return toLayerPoint(content, Size(w, h), fit, ViewTransform.IDENTITY)
    }

    // —— 绘制类（钢笔/铅笔/马克/毛笔）——

    fun beginStroke(layerX: Float, layerY: Float) {
        if (!drawingMode || !tool.isPaint) return
        liveActive = true
        livePoints.clear()
        livePoints.add(contentPoint(layerX, layerY))
        engine.liveStroke = UserStroke(
            points = livePoints,
            width = brushWidth,
            color = brushColor,
            kind = tool.brushKind(),
        )
        engine.markContentDirty()
    }

    fun extendStroke(layerX: Float, layerY: Float) {
        if (!drawingMode || !tool.isPaint || !liveActive) return
        val p = contentPoint(layerX, layerY)
        // 距离过近的点丢弃，减少数据量
        val last = livePoints.lastOrNull()
        if (last != null) {
            val dx = p.x - last.x
            val dy = p.y - last.y
            if (kotlin.math.sqrt((dx * dx + dy * dy).toDouble()) < 0.5) return
        }
        livePoints.add(p)
        engine.markContentDirty()
    }

    fun endStroke() {
        if (!drawingMode || !tool.isPaint || !liveActive) return
        liveActive = false
        val stroke = engine.liveStroke
        engine.liveStroke = null
        if (stroke != null && stroke.points.isNotEmpty()) {
            // 关键：收尾时「拷贝」点列再入栈，不能直接把 stroke 入栈。
            // stroke.points 与字段 livePoints 是同一个可变列表（beginStroke 传的是引用），
            // 若原样入栈，下一笔 beginStroke 会 livePoints.clear()，把已提交笔画的点列
            // 一并清空（或被下一笔覆盖）→ 表现为「画下一笔时前面内容消失」。
            // 拷贝后每笔拥有独立点列，livePoints 可安全复用，撤销/清空也不受影响。
            val committed = UserStroke(
                points = stroke.points.toList(),
                width = stroke.width,
                color = stroke.color,
                kind = stroke.kind,
            )
            val action = UserAction.Stroke(committed)
            engine.userActions.add(action)
            undoStack.addLast(UndoDelta.Add)
            canUndo = true
        }
        engine.contentVersion += 1
        engine.markContentDirty()
    }

    // —— 填充（油漆桶）：点一下，填"被线条封闭的连通区域"（层空间 flood）——

    private class FillJobResult(val mask: ByteArray?, val w: Int, val h: Int, val reason: String?)

    /**
     * 后台跑一条完整填充管线：取 underlay（带墙缓存）→ flood/套索 → 掩码放大回层分辨率。
     * [points]：套索点列（漫水传空）；[work] 在 underlay 位图空间执行。
     */
    private suspend fun runFillJob(
        input: FillInput,
        points: List<PointF>,
        work: (under: android.graphics.Bitmap, points: List<PointF>) -> FillResult,
    ): FillJobResult {
        val lw = (engine.layerWidth * engine.renderScale).toInt().coerceAtLeast(1)
        val lh = (engine.layerHeight * engine.renderScale).toInt().coerceAtLeast(1)
        return withContext(Dispatchers.Default) {
            val under = getOrBuildUnderlay(input)
            val res = work(under, points)
            when (res) {
                is FillResult.Ok ->
                    FillJobResult(upscaleMask(res.mask, res.w, res.h, lw, lh), lw, lh, null)
                is FillResult.Fail ->
                    FillJobResult(null, 0, 0, res.reason)
            }
        }
    }

    fun applyFill(layerX: Float, layerY: Float) {
        if (!drawingMode || tool != Tool.FILL) return
        // 种子必须换算到 underlay 的「恒等视图层空间」：underlay 用 fit(恒等) 画墙，
        // 而 layerX/layerY 是当前视图(缩放/平移后)的屏幕坐标，直接用它做种子会在
        // 缩放/平移下落到错误位置（与套索同源）。layerSeed 与橡皮擦同一口径。
        val seed = layerSeed(layerX, layerY)
        val sx = seed.x.toInt()
        val sy = seed.y.toInt()

        // 快速路径（与 web 一致）：命中「墙没变过」的已涂区域 → 复用旧掩码直接换色，
        // 主线程同步完成、点下即见色（涂色本最常见操作：点已填过的块换个颜色）。
        // 墙版本 = 当前用户笔画条数（笔画是墙的一部分，填充本身不作墙）。
        val wallVer = engine.userActions.count { it is UserAction.Stroke }
        for (i in engine.userActions.indices.reversed()) {
            val a = engine.userActions[i]
            if (a !is UserAction.Fill) continue
            if (a.fill.wallVersion != wallVer) continue
            if (isPointInMask(a.fill.mask, a.fill.w, sx, sy)) {
                commitFill(a.fill.mask, a.fill.w, a.fill.h, wallVer)
                return
            }
        }

        // 慢路径：对当前墙做漫水（重 CPU 活），整条管线放后台（见 fillScale 注释）。
        // 主线程只留快照（acts + 墙 key + 缩放），其余全在后台。
        val input = snapshotFillInput()
        val fx = (sx * input.sc).toInt()
        val fy = (sy * input.sc).toInt()
        val seq = ++fillTaskSeq
        showToast("填充中…")
        scope.launch {
            try {
                val r = runFillJob(input, emptyList()) { under, _ -> floodFill(under, fx, fy) }
                if (seq != fillTaskSeq) return@launch   // 期间又有新输入，旧结果作废
                if (r.mask != null) {
                    commitFill(r.mask, r.w, r.h, wallVer)
                    hideToast()
                } else {
                    when (r.reason) {
                        "border" -> showToast("这个区域不封闭（线条有缺口），颜色会流出去")
                        "online" -> showToast("点这里的是线条，请点在线条围出的空白处")
                        else -> showToast("这里填不了")
                    }
                }
            } catch (t: Throwable) {
                if (seq == fillTaskSeq) showToast("填充失败（${t.message ?: t::class.simpleName}）")
            }
        }
    }

    // —— 套索填充：圈一圈，填"圈内且被线条封闭"的区域 ——

    fun beginLasso(layerX: Float, layerY: Float) {
        if (!drawingMode || tool != Tool.LASSOFILL) return
        engine.lassoPoints.clear()
        // 存「恒等视图层空间」坐标（layerSeed 去视图变换）：commitLasso 时 underlay 的墙
        // 也画在该空间（buildUnderlay 用 fit+IDENTITY），点列与墙同空间才能在缩放/平移下
        // 精确圈选。存原始触点会随视图缩放/平移错位（套索框与命中区域对不上）。
        engine.lassoPoints.add(layerSeed(layerX, layerY))
        engine.markContentDirty()
    }

    fun extendLasso(layerX: Float, layerY: Float) {
        if (!drawingMode || tool != Tool.LASSOFILL || engine.lassoPoints.isEmpty()) return
        val p = layerSeed(layerX, layerY)
        val last = engine.lassoPoints.last()
        // 抽稀：≥1.5 屏幕像素才追加（层空间距离×view.scale=屏幕距离，换算不变）
        val minDist = 1.5f / view.scale
        val dx = p.x - last.x
        val dy = p.y - last.y
        if (kotlin.math.sqrt((dx * dx + dy * dy).toDouble()) >= minDist) {
            engine.lassoPoints.add(p)
            engine.markContentDirty()
        }
    }

    fun commitLasso() {
        if (tool != Tool.LASSOFILL || engine.lassoPoints.isEmpty()) return
        val pts = engine.lassoPoints.toList()
        engine.lassoPoints.clear()
        if (pts.size < 3) {   // 拖成了点击，丢弃
            engine.markContentDirty()
            return
        }
        // 点列已是「恒等视图层空间」；按 fillScale 缩放到 underlay 位图空间后
        // 整条管线放后台（见 fillScale/FILL_MAX_PIXELS 注释）。
        val input = snapshotFillInput()
        val scaled = pts.map { PointF(it.x * input.sc, it.y * input.sc) }
        val wallVer = input.acts.count { it is UserAction.Stroke }
        val seq = ++fillTaskSeq
        showToast("填充中…")
        scope.launch {
            try {
                val r = runFillJob(input, scaled) { under, p -> lassoFill(under, p) }
                if (seq != fillTaskSeq) return@launch   // 期间又有新输入，旧结果作废
                if (r.mask != null) {
                    commitFill(r.mask, r.w, r.h, wallVer)
                    hideToast()
                } else {
                    engine.markContentDirty()
                    when (r.reason) {
                        "empty" -> showToast("套索区域太小")
                        "nothing" -> showToast("圈住的区域没有被线条封闭（线条有缺口）")
                        else -> showToast("这里填不了")
                    }
                }
            } catch (t: Throwable) {
                engine.markContentDirty()
                if (seq == fillTaskSeq) showToast("填充失败（${t.message ?: t::class.simpleName}）")
            }
        }
    }

    /** 把成功填充的区域入栈（填充在图案线之下、笔画之上） */
    private fun commitFill(mask: ByteArray, w: Int, h: Int, wallVersion: Int) {
        val action = UserAction.Fill(UserFill(mask, w, h, brushColor, wallVersion))
        engine.userActions.add(action)
        undoStack.addLast(UndoDelta.Add)
        canUndo = true
        engine.contentVersion += 1
        engine.markContentDirty()
    }

    // —— 橡皮擦：整笔擦除（点或拖，擦掉命中的最上层操作）——

    fun eraseAt(layerX: Float, layerY: Float) {
        if (!drawingMode || tool != Tool.ERASER) return
        val idx = pickUserActionIndex(layerX, layerY)
        if (idx >= 0) {
            val action = engine.userActions.removeAt(idx)
            undoStack.addLast(UndoDelta.Erase(idx, action))
            canUndo = true
            engine.contentVersion += 1
            engine.markContentDirty()
        }
    }

    /** 自顶向下找命中点所在的用户操作（填充按掩码，笔画按几何距离）。无则 -1 */
    private fun pickUserActionIndex(layerX: Float, layerY: Float): Int {
        val actions = engine.userActions
        // 掩码在 underlay（恒等视图）层空间，命中判定要先换算到该空间
        val seed = layerSeed(layerX, layerY)
        val content = contentPoint(layerX, layerY)
        for (i in actions.indices.reversed()) {
            when (val a = actions[i]) {
                is UserAction.Fill -> {
                    val f = a.fill
                    if (isPointInMask(f.mask, f.w, seed.x.toInt(), seed.y.toInt())) return i
                }
                is UserAction.Stroke -> {
                    // 内容空间几何命中：点距折线 < 半宽
                    val halfW = a.stroke.width / 2f
                    if (pointToPolylineDistance(content, a.stroke.points) < halfW + 2f) return i
                }
            }
        }
        return -1
    }

    // —— 取色器：采样该处颜色设为当前画笔色 ——

    fun applyColorPick(layerX: Float, layerY: Float) {
        if (!drawingMode || tool != Tool.COLORPICK) return
        val c = engine.sampleColor(layerX, layerY)
        if (c == null) return
        val a = Color.alpha(c)
        if (a < 16) {
            showToast("这里没有颜色（是空白）")
            return
        }
        brushColor = c
    }

    // —— 撤销 / 清空（与 web 一致：逆操作栈）——

    fun undo() {
        val delta = undoStack.removeLastOrNull() ?: return
        when (delta) {
            is UndoDelta.Add -> engine.userActions.removeAt(engine.userActions.size - 1)
            is UndoDelta.Erase -> {
                val i = minOf(delta.index, engine.userActions.size)
                engine.userActions.add(i, delta.action)
            }
            is UndoDelta.Clear -> {
                engine.userActions.clear()
                engine.userActions.addAll(delta.actions)
            }
        }
        canUndo = undoStack.isNotEmpty()
        engine.contentVersion += 1
        engine.markContentDirty()
    }

    fun clearAll() {
        if (engine.userActions.isEmpty()) return
        undoStack.addLast(UndoDelta.Clear(engine.userActions.toList()))
        engine.userActions.clear()
        engine.liveStroke = null
        engine.lassoPoints.clear()
        liveActive = false
        livePoints.clear()
        canUndo = true
        engine.contentVersion += 1
        engine.markContentDirty()
        showToast("已清空画布")
    }

    // MARK: - 保存 / 分享

    fun saveToPhotos() {
        if (engine.userActions.isEmpty() && engine.liveStroke == null && drawing == null) {
            showToast("画布上还没有内容")
            return
        }
        val img = engine.exportBitmap() ?: run {
            showToast("保存失败")
            return
        }
        val file = File(
            activity.getExternalFilesDir(null),
            "StepDraw_" + System.currentTimeMillis() + ".png"
        )
        try {
            FileOutputStream(file).use { img.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
            // 通知媒体库
            try {
                android.media.MediaScannerConnection.scanFile(
                    activity, arrayOf(file.absolutePath), arrayOf("image/png"), null
                )
            } catch (_: Exception) {}
            showToast("已保存：${file.name}")
        } catch (e: Exception) {
            showToast("保存失败：${e.message}")
        }
    }

    fun shareImage() {
        val img = engine.exportBitmap() ?: return
        val file = File(activity.cacheDir, "StepDraw_share.png")
        try {
            FileOutputStream(file).use { img.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
        } catch (e: Exception) {
            showToast("分享失败")
            return
        }
        val uri = androidx.core.content.FileProvider.getUriForFile(
            activity,
            activity.packageName + ".fileprovider",
            file,
        )
        val intent = android.content.Intent(android.content.Intent.ACTION_SEND).apply {
            type = "image/png"
            putExtra(android.content.Intent.EXTRA_STREAM, uri)
            addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        try {
            activity.startActivity(
                android.content.Intent.createChooser(intent, "分享作品")
            )
        } catch (e: Exception) {
            showToast("分享失败")
        }
    }

    // MARK: - Toast

    private var toastRunnable: Runnable? = null

    fun showToast(message: String) {
        ToastHost.instance?.show(message)
        toastRunnable?.let { mainHandler.removeCallbacks(it) }
        val r = Runnable { ToastHost.instance?.hide() }
        toastRunnable = r
        mainHandler.postDelayed(r, 2000)
    }

    /** 撤掉"填充中…"之类的提示（填充成功时调用） */
    private fun hideToast() {
        toastRunnable?.let { mainHandler.removeCallbacks(it) }
        ToastHost.instance?.hide()
    }

    // MARK: - 填充异步（与 web requestFloodFill/requestLassoFill 同构）
    //
    // 填充管线（underlay 光栅化 + 逐像素 flood/膨胀/套索）都是 O(画布面积) 的重活，
    // 全分辨率（1080p≈2.6MP）在主线程跑会冻住帧循环数秒（"松手后填充隔几秒才出现"）。
    // 与 web 同构的两层优化：
    //  1. 整条管线放后台线程（buildUnderlay 也要——它要画全部图案+用户笔画，是重头）；
    //  2. 填充分辨率按 FILL_MAX_PIXELS 封顶（同 web getFillDpr），掩码算完后放大回
    //     层分辨率再入栈，下游渲染/擦除/导出零改动。
    // fillTaskSeq 递增作废旧结果——期间又有新填充/内容变化就丢弃，
    // 与 web 的 fillTaskSeq 作废在途任务一致。

    private val FILL_MAX_PIXELS = 1_500_000
    private var fillTaskSeq = 0L

    // —— underlay（墙）缓存 ——
    // buildUnderlay 要逐笔光栅化整个图案+用户笔画（软件位图，几百 ms~秒级），是慢路径的
    // 主体耗时。墙壁只在「图案/步骤/进度/用户笔画集合」变化时才变：涂色场景连续填多个
    // 区域时墙根本不变，缓存命中后每次只跑 flood（~百 ms），"点了就填"。
    // key 用笔画集合的引用签名（不能用"条数"：画→画→撤销会回到旧条数但内容不同，
    // 误命中会用旧墙，新画线挡不住漫水）。签名在主线程快照时算好，与 acts 同刻，
    // 后台线程不读引擎可变字段（无竞态）。
    private val underlayLock = Any()
    private var underlayCache: android.graphics.Bitmap? = null
    private var underlayCacheKey: String = ""

    /** 填充输入快照（主线程取，后台用）：acts + 缩放 + 墙状态（key 原料） */
    private class FillInput(
        val acts: List<UserAction>,
        val sc: Float,
        val wallKey: String,
    )

    /** 主线程：快照 acts 与墙状态。笔画签名 = 各笔画引用串（新实例/增删必变）。 */
    private fun snapshotFillInput(): FillInput {
        val acts = engine.userActions.toList()
        val strokeSig = buildString {
            for (a in acts) if (a is UserAction.Stroke) append(',').append(System.identityHashCode(a.stroke))
        }
        val key = "${engine.drawingID}|${engine.currentStep}|${engine.stepProgress}|" +
            strokeSig + "|${engine.layerWidth}x${engine.layerHeight}"
        return FillInput(acts, fillScale(), key)
    }

    /** 后台取/建 underlay：key 命中复用，否则重建（重建在后台线程，不冻帧循环）。 */
    private suspend fun getOrBuildUnderlay(input: FillInput): android.graphics.Bitmap =
        withContext(Dispatchers.Default) {
            synchronized(underlayLock) {
                if (underlayCache != null && underlayCacheKey == input.wallKey) {
                    return@withContext underlayCache!!
                }
            }
            val bmp = engine.buildUnderlay(input.sc, input.acts)
            synchronized(underlayLock) {
                underlayCache = bmp    // 旧位图不 recycle，交 GC（在途 job 可能还在读它）
                underlayCacheKey = input.wallKey
            }
            bmp
        }

    /** 填充管线相对层分辨率的缩放（≤1）：w*h*scale² ≤ FILL_MAX_PIXELS */
    private fun fillScale(): Float {
        val lw = engine.layerWidth
        val lh = engine.layerHeight
        if (lw <= 0 || lh <= 0) return 1f
        val s = kotlin.math.sqrt(FILL_MAX_PIXELS.toDouble() / (lw * lh).toDouble())
        return if (s < 1f) s.toFloat() else 1f
    }

    /** 把低分辨率掩码（nearest）放大回层分辨率。尺寸由主线程传入，lw/lh 在后台读引擎字段有竞态。 */
    private fun upscaleMask(mask: ByteArray, w: Int, h: Int, lw: Int, lh: Int): ByteArray {
        if (w == lw && h == lh) return mask
        val out = ByteArray(lw * lh)
        for (y in 0 until lh) {
            val sy = minOf(y * h / lh, h - 1)
            for (x in 0 until lw) {
                val sx = minOf(x * w / lw, w - 1)
                out[y * lw + x] = mask[sy * w + sx]
            }
        }
        return out
    }

    fun destroy() {
        scope.cancel()
        mainHandler.removeCallbacksAndMessages(null)
    }
}

/** Toast 宿主（MainActivity 实现，避免 ViewModel 直接持有 View） */
interface ToastHost {
    fun show(message: String)
    fun hide()

    companion object {
        @Volatile
        var instance: ToastHost? = null
    }
}
