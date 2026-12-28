// muse-talk（中文版）：页面就是皮肤。core/ 放对话核心与声音，
// skin/ 放外观，character-pack/ 放当前角色包（表情、构图、文案、
// 色板），接缝在 pack.ts，换角色换包、换样子改 skin/。
import { Skin } from "./skin/Skin";

export function App() {
  return <Skin />;
}
