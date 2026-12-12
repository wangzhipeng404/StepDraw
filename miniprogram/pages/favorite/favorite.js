// 一笔一笔 StepDraw - 小程序收藏页
Page({
  data: {
    favoriteDrawings: []
  },

  onLoad() {
    this.loadFavorites();
  },

  onShow() {
    this.loadFavorites();
  },

  onPullDownRefresh() {
    // 收藏列表当前为本地数据，没有网络请求，刷新后直接收起下拉指示器即可
    this.loadFavorites();
    wx.stopPullDownRefresh();
  },

  loadFavorites() {
    // TODO: 从本地存储加载收藏列表
    const favorites = [];
    this.setData({ favoriteDrawings: favorites });
  },

  onDrawingTap(e) {
    const drawingId = e.currentTarget.dataset.id;
    wx.navigateTo({
      url: `/pages/detail/detail?id=${drawingId}`
    });
  },

  onRemoveFavorite(e) {
    const drawingId = e.currentTarget.dataset.id;
    // TODO: 移除收藏
    this.loadFavorites();
  }
})
