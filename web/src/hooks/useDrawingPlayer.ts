import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import type { Drawing, PlayState, DemoMode, Stroke } from '../types';
import { getStrokePlayLength, adaptiveBaseSpeed, PLAY_SPEED_STEPS } from '../utils/canvas';

interface UseDrawingPlayerProps {
  drawing: Drawing;
  mode: DemoMode;
  initialState?: Partial<PlayState>;
}

// 计算一个步骤的总长度（所有笔画播放时长长度之和；填色笔画记 0）
function getStepLength(step: { strokes: Stroke[] }): number {
  return step.strokes.reduce((sum, stroke) => sum + getStrokePlayLength(stroke), 0);
}

// 播放帧率上限：30Hz（对齐小程序端 50ms tick 的量级）。进度增量按真实
// deltaTime 折算，掉帧/限帧都不影响总速度，只是把"每帧重渲染+重合成"
// 的频率砍半——iPad 上播放时 60Hz 的全画布 blit 是主要开销来源之一。
const PLAY_MIN_INTERVAL = 1000 / 30;

export function useDrawingPlayer({ drawing, initialState }: UseDrawingPlayerProps) {
  const totalSteps = drawing.steps.length;

  // 预计算每个步骤的长度和总长度
  const stepLengths = useMemo(() => {
    return drawing.steps.map(step => getStepLength(step));
  }, [drawing.steps]);

  // 基础速度按整幅素材总弧长自适应（简笔画→下限100，密排线→上限300），
  // 整幅只算一次；倍速在其上相乘。
  const totalLen = useMemo(() => stepLengths.reduce((a, b) => a + b, 0), [stepLengths]);
  const baseSpeed = useMemo(() => adaptiveBaseSpeed(totalLen), [totalLen]);

  const [state, setState] = useState<PlayState>({
    currentStep: 0,
    progress: 0,
    playing: false,
    speed: 1,
    loopCurrentStep: false,
    showOutline: true,
    // 是否播放填色步骤（涂色本数据里的封闭多边形）。默认开启：开启时按多边形整块
    // 填色（到达即整块出现），关闭时填色步骤整步跳过（填色步骤时长本就记 0，不占时长）。
    playFills: true,
    ...initialState
  });

  const animationRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number>(0);

  // 重置播放
  const reset = useCallback(() => {
    setState(prev => ({ ...prev, currentStep: 0, progress: 0, playing: false }));
  }, []);

  // 上一步
  const prevStep = useCallback(() => {
    setState(prev => {
      if (prev.progress > 0) {
        return { ...prev, progress: 0 };
      }
      if (prev.currentStep > 0) {
        return { ...prev, currentStep: prev.currentStep - 1, progress: 0 };
      }
      return prev;
    });
  }, []);

  // 下一步
  const nextStep = useCallback(() => {
    setState(prev => {
      // 单步模式：播放当前步骤
      if (prev.loopCurrentStep) {
        // 如果当前步骤已完成，跳到下一步
        if (prev.progress >= 1 && prev.currentStep < totalSteps - 1) {
          return {
            ...prev,
            currentStep: prev.currentStep + 1,
            progress: 0,
            playing: true
          };
        }
        // 否则播放当前步骤
        return { ...prev, playing: true };
      }
      // 连续模式：如果当前步骤未完成，先完成当前步骤
      if (prev.progress < 1) {
        return { ...prev, progress: 1 };
      }
      // 当前步骤已完成，切换到下一步
      if (prev.currentStep < totalSteps - 1) {
        return {
          ...prev,
          currentStep: prev.currentStep + 1,
          progress: 0
        };
      }
      return prev;
    });
  }, [totalSteps]);

  // 跳到指定步骤
  const jumpToStep = useCallback((step: number) => {
    setState(prev => ({
      ...prev,
      currentStep: Math.max(0, Math.min(step, totalSteps - 1)),
      progress: 0
    }));
  }, [totalSteps]);

  // 切换播放/暂停
  const togglePlay = useCallback(() => {
    setState(prev => {
      // 单步循环：当前步已画完时点播放，重播当前步（否则 animate 会立刻又停住）
      if (prev.loopCurrentStep && !prev.playing && prev.progress >= 1) {
        return { ...prev, progress: 0, playing: true };
      }
      // 如果已全部绘制完成，点击播放则重新开始
      if (prev.currentStep === totalSteps - 1 && prev.progress >= 1) {
        return { ...prev, currentStep: 0, progress: 0, playing: true };
      }
      return { ...prev, playing: !prev.playing };
    });
  }, [totalSteps]);

  // 切换倍速（循环切换：0.5 → 0.75 → … → 20 → 0.5；档位见 PLAY_SPEED_STEPS）
  const toggleSpeed = useCallback(() => {
    setState(prev => {
      const currentIndex = PLAY_SPEED_STEPS.indexOf(prev.speed);
      const nextIndex = (currentIndex + 1) % PLAY_SPEED_STEPS.length;
      return { ...prev, speed: PLAY_SPEED_STEPS[nextIndex] };
    });
  }, []);

  // 切换单步循环
  const toggleLoop = useCallback(() => {
    setState(prev => ({ ...prev, loopCurrentStep: !prev.loopCurrentStep }));
  }, []);

  // 切换轮廓底图
  const toggleOutline = useCallback(() => {
    setState(prev => ({ ...prev, showOutline: !prev.showOutline }));
  }, []);

  // 填色步骤开关：是否播放填色步骤（涂色本数据里的封闭多边形）。
  const togglePlayFills = useCallback(() => {
    setState(prev => ({ ...prev, playFills: !prev.playFills }));
  }, []);

  // 动画循环
  useEffect(() => {
    if (!state.playing) {
      if (animationRef.current) {
        cancelAnimationFrame(animationRef.current);
        animationRef.current = null;
      }
      return;
    }

    lastTimeRef.current = performance.now();

    const animate = (currentTime: number) => {
      const deltaTime = currentTime - lastTimeRef.current;
      // 帧率限制：只有实际推进时才重置时钟（时间累积）。
      // 注意不能每帧都重置——那样 deltaTime 永远只是一帧时长（60Hz≈16.7ms），
      // 永远达不到 33ms 阈值，播放只在掉帧时才跳一下（之前"一笔之后很久才下一笔"的根因）。
      if (deltaTime >= PLAY_MIN_INTERVAL) {
        lastTimeRef.current = currentTime;
        // 基础速度：按素材总弧长自适应（baseSpeed 单位/秒；按真实 deltaTime
        // 折算，限帧不降总速；掉帧时 deltaTime 变大，补上丢失的时间，总时长不变）
        const pixelsPerFrame = (baseSpeed / 1000) * deltaTime * state.speed;

        setState(prev => {
          // 获取当前步骤的总长度
          const currentStepLength = stepLengths[prev.currentStep] || 1;

          // 根据当前步骤长度计算进度增量
          const progressIncrement = pixelsPerFrame / currentStepLength;

          let newProgress = prev.progress + progressIncrement;
          let newCurrentStep = prev.currentStep;
          let newPlaying = prev.playing;

          if (newProgress >= 1) {
            newProgress = 1;

            if (!prev.loopCurrentStep && prev.currentStep < totalSteps - 1) {
              newCurrentStep = prev.currentStep + 1;
              newProgress = 0;
            } else {
              newPlaying = false;
            }
          }

          return {
            ...prev,
            currentStep: newCurrentStep,
            progress: newProgress,
            playing: newPlaying
          };
        });
      }

      animationRef.current = requestAnimationFrame(animate);
    };

    animationRef.current = requestAnimationFrame(animate);

    return () => {
      if (animationRef.current) {
        cancelAnimationFrame(animationRef.current);
      }
    };
  }, [state.playing, state.speed, totalSteps, state.loopCurrentStep, stepLengths, baseSpeed]);

  // 计算全局进度（空图案 totalSteps=0 时分母取 1，避免 NaN）
  const getGlobalProgress = useCallback((): number => {
    const completedStepsLength = state.currentStep;
    const currentStepProgress = state.progress;
    return (completedStepsLength + currentStepProgress) / Math.max(1, totalSteps);
  }, [state.currentStep, state.progress, totalSteps]);

  // 设置全局进度
  const setGlobalProgress = useCallback((globalProgress: number) => {
    setState(prev => {
      const safeTotal = Math.max(1, totalSteps);
      const step = Math.min(
        Math.floor(globalProgress * safeTotal),
        safeTotal - 1
      );
      const stepProgress = globalProgress * safeTotal - step;
      return {
        ...prev,
        currentStep: step,
        progress: stepProgress,
        playing: false
      };
    });
  }, [totalSteps]);

  return {
    state,
    actions: {
      reset,
      prevStep,
      nextStep,
      jumpToStep,
      togglePlay,
      toggleSpeed,
      toggleLoop,
      toggleOutline,
      togglePlayFills,
      setGlobalProgress
    },
    getGlobalProgress
  };
}
