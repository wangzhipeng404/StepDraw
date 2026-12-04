import { Routes, Route } from 'react-router-dom';
import { Home } from './components/Home';
import { Group } from './components/Group';
import { CategoryList } from './components/CategoryList';
import { DrawingDetail } from './components/DrawingDetail';
import { SplitLayout } from './components/SplitLayout';
import { StepArranger } from './components/StepArranger/StepArranger';
import { StudioProvider, useStudio } from './context/StudioContext';
import './App.css';

// 内部组件：按是否分栏选择渲染。必须放在 Provider 内才能读 isSplit。
function AppShell() {
  const { isSplit } = useStudio();
  // 横屏/平板/PC：左右分栏（左侧路由导航页 + 右侧绘制组件）
  if (isSplit) {
    return (
      <Routes>
        {/* 步骤排序页：整页覆盖（分栏布局下从图案列表长按进入）。
            路径 /arrange/<categoryId>/<drawingId>，categoryId 可能含多级路径，用通配段承接，
            组件内按最后一个斜杠切分（与竖屏详情路由同口径） */}
        <Route path="/arrange/*" element={<StepArranger />} />
        <Route path="*" element={<SplitLayout />} />
      </Routes>
    );
  }
  // 手机竖屏：保持原逻辑 分类页 -> 图案页 -> 详情页(整页跳转)
  return (
    <div className="app">
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/group/*" element={<Group />} />
        <Route path="/category/*" element={<CategoryList />} />
        <Route path="/detail/*" element={<DrawingDetail />} />
        {/* 步骤排序页：整页（图案列表长按进入，/arrange/<categoryId>/<drawingId>） */}
        <Route path="/arrange/*" element={<StepArranger />} />
      </Routes>
    </div>
  );
}

function App() {
  return (
    <StudioProvider>
      <AppShell />
    </StudioProvider>
  );
}

export default App;
