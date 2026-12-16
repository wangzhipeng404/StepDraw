# howtodraw 教程在小程序端"填充覆盖线条"排查报告

- 日期:2026-12-16
- 范围:StepDraw 多端渲染(web / 微信小程序 / 抖音小程序)
- 结论性质:已完成根因定位并用真实数据复现;尚未改动任何代码
- 涉及数据:`web/public/data/howtodraw/*`(50 门教程)

---

## 一、问题现象

howtodraw 教程(如 people/face)在多端播放时:

- **web 端**:上色步骤的填充正确渲染,眼、嘴等早期步骤画出的细节线清晰可见。
- **微信小程序 show(放映)页**:上色步骤的填充把之前步骤画出的线条盖住,眼睛、嘴巴区域被填成实心,细节消失。

用户判断为"web 与小程序的 show 渲染存在差异,web 没有覆盖"。本次排查验证了该判断,并进一步定位到具体代码点。

## 二、已排除的方向

在定位渲染差异前,先排除了数据链路,避免误判为"转换 / 清理 / 中文化"引入:

| 对比维度 | 结果 |
| --- | --- |
| 英文版 Bear(commit `421cdc334`)vs 中文版 Bear(`4166ce612`) | 逐步像素级 **0 差异**,笔画集合 0 增删 |
| 清理前(`08c1255f2`)vs 清理后(`bd07e4a7c`) | 填充对线条的覆盖像素数完全相同(face 3750/3750、taco 1399/1399),终帧仅个位数像素差 |
| 两端数据来源 | 同源:小程序从 `https://wangzhipeng404.github.io/StepDraw/data/` 拉取,web 读 `web/public/data/`,是同一份仓库数据部署 |

结论:数据本身在两端一致,覆盖是**渲染引擎行为**,只在小程序真机上暴露。

> 说明:因渲染根因在小程序端、与数据/清理无关,howtodraw 已按用户决定保留"清理后"版本(删的是冗余重复笔画,清理本身正确)。

## 三、根因

**小程序端对"挖洞填充(evenodd)"的渲染在 Path2D 失效时,静默降级成实心 nonzero 填充,导致本应露出的洞(眼、嘴)被填死,盖住其下早期步骤的线条。**

### 3.1 数据侧事实(howtodraw 转换器 `build_fill_stroke` 生成)

以 face 上色步(step 8)的脸填充为例:

- `fillRule: "evenodd"`
- `d` 包含 **7 个子路径**:外轮廓 + 眼、嘴等 **6 个洞**
- `points` 只含**最大的外轮廓一个环(85 点)**,不含任何洞

因此两种渲染路径结果不同:

| 渲染方式 | 结果 |
| --- | --- |
| web:`ctx.fill(Path2D(d), "evenodd")` | 6 个洞被挖掉,眼/嘴区域透出下方早期细节线 |
| 小程序降级:仅用 `points` 外轮廓多边形填充(nonzero) | 无洞,整张脸实心,盖住眼/嘴线 |

### 3.2 代码链路

微信小程序端 `miniprogram/pages/show/show.js` + `miniprogram/utils/strokePath.js`:

1. `_fillPattern`(show.js:523)对填充笔画:先按 `points` 建多边形,再 `getStrokePath` 取 `d` 的 Path2D;有 path 就 `fillStrokePath(ctx, path, fillRule)`,否则回退 `ctx.fill()`(points 多边形)。
2. `fillStrokePath`(strokePath.js:63)的降级写法:

   ```js
   function fillStrokePath(ctx, path, fillRule) {
     if (!path) return false;
     const rule = fillRule === 'evenodd' ? 'evenodd' : 'nonzero';
     try {
       try {
         ctx.fill(path, rule);   // 期望 evenodd 挖洞
       } catch (e) {
         ctx.fill(path);          // ← 抛错即退成单参 = nonzero(实心),洞消失
       }
       return true;
     } catch (e) {
       return false;
     }
   }
   ```

   一旦小程序某基础库 / 画布节点上 `ctx.fill(path, 'evenodd')` 抛错,或 `createPath2D` 产出的是"假 Path2D"(strokePath.js 文件头注释已自警此坑),就会**静默退回实心 nonzero**。且该 `catch` 吞掉错误,不报错、也不改用 points 补洞,肉眼只看到"被盖住"。
3. 抖音端 `douyin/utils/strokePath.js` 的 `fillStrokePath` 是**完全相同的降级写法**,`douyin/pages/show/show.js` 与 `douyin/pages/detail/detail.js` 同样受影响。

### 3.3 复现(真实数据)

用 face 真实数据渲染上色步的脸填充:

- evenodd(挖洞):眼、嘴清晰,细节线可见 —— 与 web 表现一致;
- 实心 nonzero(降级):眼、嘴区域被脸色填死 —— 与小程序异常一致。

差异仅由"填充是否挖洞"决定,与线条数量、清理无关。

## 四、为什么 web 正常

web canvas 2D 对 `ctx.fill(path, 'evenodd')` 支持完整,Path2D 由浏览器原生解析,evenodd 挖洞稳定生效,故脸填充正确露出细节。小程序 2D 的 Path2D + `fill(path, rule)` 在部分基础库/节点上不可靠,且代码静默降级,才产生覆盖。

## 五、影响面

- 数据:howtodraw 中含"带 evenodd 洞的填充"的教程,上色步会覆盖洞内早期细节线。
- 端:微信小程序、抖音小程序两端 show 与 detail 均受影响;web 正常。
- 严重度:视觉缺陷(细节被盖),不影响数据契约与步骤结构。

## 六、建议修复方向(未实施)

1. **首选**:小程序端挖洞填充在 `fill(path, 'evenodd')` 不可用时,改用**逐子路径异或(XOR)填充**(数据 `d` 已含全部子路径),或在 `points` 中补全洞环,而非退回 nonzero。确保 Path2D 的 fillRule 是否生效都能正确露洞。
2. **定位取证**:在 `fillStrokePath` 降级分支加一次性 `console.warn`,开发者工具中确认到底是 `fill(path,'evenodd')` 抛错,还是 `createPath2D` 返回假对象。
3. 微信、抖音两端 `strokePath.js` 需同步修改。

## 七、相关文件索引

- 微信:
  - `miniprogram/pages/show/show.js`(`_fillPattern`:523、`_fillPatternSweep`:552、`drawStroke` 填充分支:~459)
  - `miniprogram/utils/strokePath.js`(`getStrokePath`:31、`fillStrokePath`:63)
- 抖音:
  - `douyin/pages/show/show.js`(`fillStrokePath` 调用:151)
  - `douyin/pages/detail/detail.js`(`fillStrokePath` 调用:60)
  - `douyin/utils/strokePath.js`(`fillStrokePath`,同微信降级写法)
- web(参考,正常):
  - `web/src/utils/canvas.ts`(`renderPatternFillStroke`:294,`ctx.fill(path, fillRule)`;`rebuildDoneCache`:788;`renderCurrentStep`:1606)
- 数据转换器:
  - `scripts/convert_howtodraw.py`(`build_fill_stroke`:768,生成 `d`=外环+洞(evenodd)、`points`=仅外环)
