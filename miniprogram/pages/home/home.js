// 一笔一笔 StepDraw - 小程序首页（二级分类：分组 + 分类卡片）
const config = require('../../config');
const { request } = require('../../utils/request');

Page({
  data: {
    groups: [],
    loading: true,
    // ICP 备案号来自 config（各端不同），点一下引导去官网查询
    icpNumber: config.ICP_NUMBER
  },

  onLoad() {
    this.loadCategories();
  },

  onPullDownRefresh() {
    // 等数据真正回来再停下拉指示器
    this.loadCategories().finally(() => wx.stopPullDownRefresh());
  },

  async loadCategories() {
    this.setData({ loading: true });
    try {
      // 加载主索引（utils/request 已带失败重试，最多 5 次）
      const data = await request(config.getCategoryIndexUrl());

      // 新结构：groups（一级分组）+ categories（二级分类，按 id 归属分组）
      // 兼容旧结构：没有 groups 时整体当作一个分组
      const categories = data.categories || [];
      const groupsRaw = data.groups || [{ id: 'all', name: '全部', emoji: '' }];

      const bgColors = ['#FFE5E5', '#E5F3FF', '#FFF5E5', '#F0F5E5', '#FFE5FF', '#E5FFE5', '#E5F5FF', '#FFF5F5', '#F5E5FF', '#FFE5F5'];
      const textColors = ['#FF6B6B', '#4A90D9', '#FFA500', '#8BC34A', '#9C27B0', '#4CAF50', '#00BCD4', '#E91E63', '#673AB7', '#FF4081'];

      const groups = groupsRaw.map((group) => {
        // 分类按 dir 精确等于或前缀匹配归入分组（目录结构保证唯一）
        const cats = categories
          .filter((cat) => cat.id === group.id || cat.dir.startsWith(group.id + '/'))
          .map((cat) => ({
            ...cat,
            icon: cat.emoji || cat.name.charAt(0),
            iconBg: bgColors[cat.id.length % bgColors.length],
            iconColor: textColors[cat.id.length % textColors.length]
          }));
        const total = cats.reduce((sum, cat) => sum + (cat.count || 0), 0);
        return {
          id: group.id,
          name: group.name,
          emoji: group.emoji || group.name.charAt(0),
          count: total,
          categoryCount: cats.length,
          categories: cats
        };
      }).filter((group) => group.categories.length > 0);

      this.setData({ groups, loading: false });
    } catch (err) {
      console.error('加载分类失败:', err);
      this.setData({ loading: false });
      wx.showToast({ title: '加载失败', icon: 'none' });
    }
  },

  // 点击备案号：小程序不能直接打开外部网址，把查询官网地址复制到剪贴板并提示去浏览器打开
  onIcpTap() {
    wx.setClipboardData({
      data: config.ICP_VERIFY_URL,
      success: () => {
        // setClipboardData 成功后系统会默认弹"内容已复制"，这里补一个更明确的引导
        wx.showToast({
          title: '已复制备案查询网址，请到浏览器粘贴打开',
          icon: 'none',
          duration: 2600
        });
      },
      fail: () => {
        // 复制失败（少见）：直接展示网址让用户手动复制
        wx.showModal({
          title: 'ICP 备案查询',
          content: config.ICP_VERIFY_URL,
          showCancel: false
        });
      }
    });
  },

  onGroupTap(e) {
    const { id, name } = e.currentTarget.dataset;
    // 只有一个分类且就是组本身（如 linedrawer）：直接进入图案列表，少一次点击
    const group = this.data.groups.find((g) => g.id === id);
    if (group && group.categories.length === 1 && group.categories[0].id === group.id) {
      const cat = group.categories[0];
      wx.navigateTo({
        url: `/pages/category/category?id=${cat.id}&name=${encodeURIComponent(cat.name)}`
      });
      return;
    }
    wx.navigateTo({
      url: `/pages/group/group?id=${id}&name=${encodeURIComponent(name)}`
    });
  },

  /**
   * 分享给朋友
   */
  onShareAppMessage() {
    return {
      title: '我发现一个宝藏小程序 Step Draw，一起来学画画吧！',
      path: '/pages/home/home',
      imageUrl: `${config.BASE_URL}/../cover.png`
    };
  },

  /**
   * 分享到朋友圈
   */
  onShareTimeline() {
    return {
      title: '我发现一个宝藏小程序Step Draw，一起来学画画吧！',
      query: '',
      imageUrl: `${config.BASE_URL}/../cover.png`
    };
  }
})
