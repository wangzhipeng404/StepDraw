// 颜色 Popover：把自定义颜色选择器(color-picker)锚到"颜色"按钮旁。
//   - 面板放在按钮上方、底部三角正好落在按钮顶部（与其他 popover 一致）；
//     用 bottom 锚定面板底边 = 按钮顶 —— 定位与面板高度无关，三角必落按钮顶；
//   - 仅当上方放不下（实测高度判断）才翻到按钮下方、顶部三角朝上；
//   - 无弹出动画（直接显示），无全屏遮罩（画布由页面 canvas-dim 变暗并承接点击关闭）；
//   - 点"颜色"直接弹出，收起即当前选中色，无确认按钮、不回退。
Component({
  properties: {
    visible: { type: Boolean, value: false },
    value: { type: String, value: '#000000' },
    anchorRect: { type: Object, value: null } // "颜色"按钮 { left, top, width, height }
  },

  data: {
    panelStyle: '',
    arrowLeft: 0,
    arrowDirection: 'bottom', // 'bottom' 三角在面板下方(朝下指按钮), 'top' 在上方(朝上)
    windowWidth: 375,
    windowHeight: 640
  },

  lifetimes: {
    attached() {
      try {
        const info = wx.getSystemInfoSync();
        this.setData({
          windowWidth: info.windowWidth,
          windowHeight: info.windowHeight
        });
      } catch (e) {}
    }
  },

  observers: {
    'visible, anchorRect': function (visible, rect) {
      if (!visible || !rect) return;
      const W = this.data.windowWidth;
      const H = this.data.windowHeight;
      const panelW = Math.min(W - 24, 320);
      const anchorCX = rect.left + rect.width / 2;
      let panelX = anchorCX - panelW / 2;
      panelX = Math.max(12, Math.min(panelX, W - panelW - 12));
      let arrowLeft = anchorCX - panelX;
      arrowLeft = Math.max(20, Math.min(arrowLeft, panelW - 20));

      // 默认放按钮上方：用 bottom 锚定面板底边正好落在按钮顶（bottom = H - rect.top）。
      // 底边锚定与面板高度无关，三角（bottom:-7px）必落按钮顶，无需精确量高。
      this.setData({
        panelStyle: 'left:' + panelX + 'px;width:' + panelW + 'px;bottom:' + (H - rect.top) + 'px;',
        arrowLeft,
        arrowDirection: 'bottom'
      });

      // 实测高度：仅用于判断上方是否放得下，放不下才翻到按钮下方（顶角朝上）。
      // 量高只影响"翻不翻"，不影响三角位置（三角由 bottom 锚定保证）。
      this.nextTick(() => {
        this.createSelectorQuery()
          .select('.cpp-panel')
          .boundingClientRect()
          .exec((res) => {
            const h = res && res[0] ? res[0].height : 0;
            if (h && h + 8 > rect.top) {
              this.setData({
                panelStyle: 'left:' + panelX + 'px;width:' + panelW + 'px;top:' + (rect.top + rect.height + 8) + 'px;',
                arrowDirection: 'top'
              });
            }
            // 面板已定位，重新测量内部色板/色相条（屏外测量坐标会偏差）
            const cp = this.selectComponent('#colorPicker');
            if (cp && cp.measure) cp.measure();
          });
      });
    }
  },

  methods: {
    onClose() {
      this.triggerEvent('close');
    },
    onColorChange(e) {
      this.triggerEvent('change', e.detail);
    }
  }
});
