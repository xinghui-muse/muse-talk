// 角色身边的光：白天、傍晚或夜里，跟着时钟走，也可以自己选。
// 时段只改变叠在角色身上的光（角色包主题里的 .scene-day /
// .scene-evening 色板与滤镜），构图不动。
import { useEffect, useState } from "react";
import { pack } from "../pack";

export type Scene = "day" | "evening" | "night";
export type SceneChoice = Scene | "auto";

export const SCENE_CHOICES: { value: SceneChoice; label: string }[] = [
  { value: "auto", label: "自动" },
  { value: "day", label: "白天" },
  { value: "evening", label: "傍晚" },
  { value: "night", label: "夜里" },
];

const STORAGE_KEY = pack.storageKeys.scene;

function sceneAt(date: Date): Scene {
  const hour = date.getHours();
  if (hour >= 6 && hour < 16) return "day";
  if (hour >= 16 && hour < 19) return "evening";
  return "night";
}

// 这个选择是看的人自己的，所以存在浏览器里；存不了时就只在本次打开期间有效。
function savedChoice(): SceneChoice {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return SCENE_CHOICES.find((c) => c.value === saved)?.value ?? "auto";
  } catch {
    return "auto";
  }
}

export function useScene() {
  const [choice, setChoice] = useState(savedChoice);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  function choose(value: SceneChoice) {
    setChoice(value);
    try {
      localStorage.setItem(STORAGE_KEY, value);
    } catch {
      // not kept
    }
  }
  return { scene: choice === "auto" ? sceneAt(now) : choice, choice, choose };
}
