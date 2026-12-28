// 主屏小组件：角色的脸和刚说的话。宿主在应用位置画它。
// 底色、光圈、裁切与兜底招呼取自角色包（client/src/pack.ts）。
// 布局按它被画进的盒子走，不按尺寸名：小方块上下排，宽的左右排，
// 文字截到放得下的行数。
import { useEffect, useState } from "react";
import { api } from "./api";
import { faceOf, pack } from "./pack";

const CSS = `
.mtw { position: fixed; inset: 0; container-type: size; overflow: hidden; color: ${pack.widget.color};
  background: ${pack.widget.background};
  font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif; }
.mtw-in { height: 100%; box-sizing: border-box; padding: 12px; display: flex; align-items: center; gap: 12px; }
.mtw img { width: 72px; height: 72px; border-radius: 50%; flex: none; object-fit: cover; object-position: ${pack.widget.cropPosition}; box-shadow: 0 0 0 3px ${pack.widget.ring}; }
.mtw-text { min-width: 0; flex: 1; }
.mtw-name { font-weight: 700; font-size: 14px; line-height: 20px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mtw-line { font-size: 13px; line-height: 19px; opacity: 0.85; overflow: hidden; overflow-wrap: anywhere;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; }
@container (max-width: 239px) {
  .mtw-in { flex-direction: column; justify-content: center; gap: 6px; text-align: center; }
  .mtw img { width: 56px; height: 56px; }
  .mtw-text { flex: none; width: 100%; }
  .mtw-line { font-size: 12px; line-height: 17px; -webkit-line-clamp: 2; }
}
@container (max-width: 239px) and (max-height: 139px) { .mtw-line { display: none; } }
@container (min-width: 240px) and (min-height: 260px) {
  .mtw-in { flex-direction: column; justify-content: center; text-align: center; }
  .mtw img { width: 128px; height: 128px; }
  .mtw-text { flex: none; width: 100%; }
}
`;

export function Widget() {
  const [last, setLast] = useState<{ emotion: string; text: string } | null>(null);
  const [who, setWho] = useState({ name: pack.identity.name, greeting: pack.copy.widgetGreeting });
  useEffect(() => {
    void api.getState({}).then((s) => {
      setWho(s.character);
      const turn = [...s.turns].reverse().find((t) => t.segments && t.segments.length > 0);
      const segs: { emotion: string; text: string }[] = turn?.segments ?? [];
      const first = segs[0];
      if (first) setLast({ emotion: first.emotion, text: segs.map((x) => x.text).join("") });
    });
  }, []);
  return (
    <div className="mtw">
      <style>{CSS}</style>
      <div className="mtw-in">
        <img src={faceOf(last?.emotion ?? "neutral")} alt="" />
        <div className="mtw-text">
          <div className="mtw-name">{who.name}</div>
          <div className="mtw-line">{last?.text ?? who.greeting}</div>
        </div>
      </div>
    </div>
  );
}
