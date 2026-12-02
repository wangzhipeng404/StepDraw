Component({
  properties: {
    visible: { type: Boolean, value: false },
    items: { type: Array, value: [] },
    // 触发按钮的位置信息 { left, top, width, height }
    anchorRect: { type: Object, value: null },
    // 可选滑动条 { min, max, step, value, unit }；传入则在网格下方渲染一行滑动条
    slider: { type: Object, value: null }
  },
  data: {
    panelX: 0,
    panelY: 0,
    arrowLeft: 0,
    arrowDirection: 'bottom', // 'bottom' 箭头在下(面板在上), 'top' 箭头在上
    originX: '50%',
    originY: '100%',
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
    'visible, anchorRect, items': function(visible, rect, items) {
      if (!visible || !rect || !items.length) return;
      this.calcPosition(rect, items);
    }
  },
  methods: {
    calcPosition(rect, items) {
      const W = this.data.windowWidth;
      const H = this.data.windowHeight;
      
      // 动态计算列数：5个及以下排1行，超过5个（如7个笔刷）排4列
      const cols = items.length <= 5 ? items.length : 4;
      const rows = Math.ceil(items.length / cols);
      
      // 预估面板尺寸
      const itemSize = 56;
      const gap = 12;
      const padding = 16;
      const panelWidth = cols * itemSize + (cols - 1) * gap + padding * 2;
      const sliderH = this.data.slider ? 64 : 0; // 滑动条一行高度
      const panelHeight = rows * (itemSize + 12) + padding * 2 + 12 + sliderH; // 12 for arrow
      
      const anchorCenterX = rect.left + rect.width / 2;
      
      // 1. 计算 X 坐标 (居中于按钮，并限制在屏幕内)
      let panelX = anchorCenterX - panelWidth / 2;
      panelX = Math.max(16, Math.min(panelX, W - panelWidth - 16));
      
      // 2. 计算 Y 坐标 和 箭头方向
      let panelY, arrowDirection;
      const spaceAbove = rect.top;
      
      if (spaceAbove >= panelHeight + 16) {
        // 空间足够，放在上方
        panelY = rect.top - panelHeight;
        arrowDirection = 'bottom';
      } else {
        // 空间不够，放在下方
        panelY = rect.top + rect.height + 12;
        arrowDirection = 'top';
      }
      
      // 3. 计算箭头 X 坐标 (相对于面板左侧，指向按钮中心)
      let arrowLeft = anchorCenterX - panelX;
      arrowLeft = Math.max(24, Math.min(arrowLeft, panelWidth - 24));
      
      // 4. 计算动画原点 (让面板看起来是从箭头处"长"出来的)
      const originX = arrowLeft;
      const originY = arrowDirection === 'bottom' ? '100%' : '0%';
      
      this.setData({ panelX, panelY, arrowLeft, arrowDirection, originX, originY });
    },
    
    onItemTap(e) {
      this.triggerEvent('select', { key: e.currentTarget.dataset.key });
    },

    // 滑动条：松手（change）向外抛最终值，页面据此更新粗细/预览
    onSliderChange(e) {
      this.triggerEvent('sliderchange', { value: e.detail.value });
    },

    onMaskTap() {
      this.triggerEvent('close');
    }
  }
})