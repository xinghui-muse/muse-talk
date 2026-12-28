// 沈青禾角色包 · 主题：温室的墨绿与米白，点缀晨光的金。时段光
// （白天/傍晚/夜里）三套 token 都要齐（清单见仓库
// docs/character-pack/FORMAT.md），皮肤样式只做布局、引用这些
// token。取景与头像裁切按基准图实测：脸心 x=0.446、两眼
// (0.368, 0.297)/(0.496, 0.280)、下巴 y≈0.39（1152×2048）。
export const themeCss = `
.mt {
  --text: #f3efe4;
  --muted: rgba(224, 228, 210, 0.72);
  --glass: rgba(18, 26, 20, 0.55);
  --solid: #182219;
  --fill: rgba(243, 239, 228, 0.09);
  --line: rgba(243, 239, 228, 0.14);
  --accent: #a9c79b;
  --on-accent: #1d2f1e;
  /* 气泡和输入框共用的磨砂玻璃：夜里温室的深绿玻璃，补光灯的
     暖意从左上斜下来，边缘一线细光。 */
  --bubble: rgba(24, 36, 27, 0.48);
  --on-bubble: #f5f1e6;
  --bubble-line: rgba(232, 240, 224, 0.2);
  --bubble-sheen: linear-gradient(135deg, rgba(255, 255, 255, 0.12), rgba(255, 255, 255, 0.03) 42%, rgba(232, 201, 138, 0.08));
  --bubble-shadow: 0 16px 40px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.14);
  /* 她的气泡阴影跟着泡体+尖的轮廓走（drop-shadow），玻璃半透明，
     阴影色给足一点才压得住。 */
  --bubble-drop: drop-shadow(0 16px 30px rgba(0, 0, 0, 0.45));
  --shade: linear-gradient(rgba(8, 14, 10, 0.42), transparent 24%, transparent 54%, rgba(8, 14, 10, 0.72));
  --light: transparent;
  --portrait-filter: none;
  --base: #0e1610;

}
.mt.scene-evening {
  --glass: rgba(38, 34, 22, 0.5);
  --solid: #2a2618;
  --accent: #c2d6a4;
  --on-accent: #24301a;
  --bubble: rgba(46, 42, 26, 0.48);
  --on-bubble: #faf2e2;
  --bubble-line: rgba(250, 240, 220, 0.22);
  --bubble-sheen: linear-gradient(135deg, rgba(255, 240, 210, 0.15), rgba(255, 240, 210, 0.03) 42%, rgba(232, 201, 138, 0.1));
  --bubble-shadow: 0 16px 40px rgba(20, 16, 6, 0.36), inset 0 1px 0 rgba(255, 240, 210, 0.16);
  --bubble-drop: drop-shadow(0 16px 30px rgba(20, 16, 6, 0.45));
  --shade: linear-gradient(rgba(34, 28, 14, 0.35), transparent 24%, transparent 54%, rgba(26, 22, 10, 0.74));
  --light: radial-gradient(120% 90% at 82% 46%, rgba(255, 190, 110, 0.2), transparent 55%), linear-gradient(100deg, rgba(255, 170, 90, 0.1), transparent 50%);
  --portrait-filter: sepia(0.14) saturate(1.06) brightness(1.03);
  --base: #201c10;
}
.mt.scene-day {
  --text: #26301f;
  --muted: #66705a;
  --glass: rgba(248, 250, 240, 0.72);
  --solid: #fbfaf2;
  --fill: rgba(74, 94, 60, 0.08);
  --line: rgba(60, 80, 48, 0.14);
  --accent: #3f6b3a;
  --on-accent: #f7fbef;
  /* 白天反过来：晨光里的珍珠白玻璃配深绿字，穹顶的光和绿意
     隐约透进来，白底够厚，压在亮玻璃和深围裙上都读得清。 */
  --bubble: rgba(255, 254, 246, 0.58);
  --on-bubble: #27331f;
  --bubble-line: rgba(255, 255, 255, 0.62);
  --bubble-sheen: linear-gradient(135deg, rgba(255, 255, 255, 0.28), rgba(255, 255, 255, 0.06) 45%, rgba(214, 228, 190, 0.12));
  --bubble-shadow: 0 14px 36px rgba(70, 88, 50, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.75), inset 0 0 0 1px rgba(110, 130, 90, 0.1);
  --bubble-drop: drop-shadow(0 14px 26px rgba(70, 88, 50, 0.32));
  --shade: linear-gradient(rgba(248, 250, 240, 0.06), transparent 24%, transparent 56%, rgba(240, 244, 228, 0.34));
  --light: linear-gradient(100deg, rgba(255, 240, 200, 0.16), transparent 55%), radial-gradient(110% 80% at 12% 30%, rgba(255, 252, 236, 0.12), transparent 55%);
  --portrait-filter: brightness(1.05) saturate(0.98) contrast(0.99);
  --base: #dfe6d2;
}
/* 宽屏虚化底图的取景与圆框头像的脸部裁切，跟着角色构图走。 */
.chat-person-backdrop { object-position: 45% 25%; }
.who .avatar img, .reply .face img { width: 238%; aspect-ratio: 9 / 16; left: -56%; top: -81%; }
`;
