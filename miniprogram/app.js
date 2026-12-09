// 一笔一笔 StepDraw - 小程序全局变量
App({
  onLaunch() {
    this.checkUpdate();
  },

  // 启动时检测小程序是否有新版本，有则提示用户更新
  checkUpdate() {
    if (!wx.getUpdateManager) return;

    const updateManager = wx.getUpdateManager();

    updateManager.onCheckForUpdate((res) => {
      // res.hasUpdate 表示是否有新版本
      console.log('是否有新版本', res.hasUpdate);
    });

    // 新版本下载完成，提示用户重启更新
    updateManager.onUpdateReady(() => {
      wx.showModal({
        title: '更新提示',
        content: '新版本已准备好，是否重启应用？',
        confirmText: '立即更新',
        cancelText: '稍后再说',
        success: (res) => {
          if (res.confirm) {
            updateManager.applyUpdate();
          }
        }
      });
    });

    // 新版本下载失败
    updateManager.onUpdateFailed(() => {
      wx.showModal({
        title: '更新失败',
        content: '新版本下载失败，请删除小程序后重新搜索打开',
        showCancel: false
      });
    });
  },

  globalData: {
    favorites: [],
    settings: {
      defaultMode: 'continuous', // continuous | discrete
      defaultSpeed: 1, // 0.5 | 1 | 2
      autoPlay: false
    }
  }
})
