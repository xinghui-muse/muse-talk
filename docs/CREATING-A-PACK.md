# 角色包格式

一个角色包是一个目录：

```
packs/<名字>/
  pack.json        # 名字、代词、语言、标题、场景、时段文案、构图、点缀色
  archive.json     # 档案字段（id -> 文本），结构见 src/core/archive.js
  expressions/     # neutral/happy/laugh/shy/surprised/sad/angry/thinking/
                   # troubled/sleepy + closed（闭眼帧），webp/png/jpg
```

要点：

- **表情集从一张基准图出发，只改面部。** 先定基准图确认长相，其余九张
  和闭眼帧都从它改表情，身体、头发、穿戴、背景不动，渐变时才不跳。
- **档案写人，不写反应表。** 欲望、恐惧、底线、关系、旧伤写完整；
  口头禅和场景关键词摆在一起，不做一一对应的编码表。话从人里长出来。
- **时段文案在包里**（`moments`），引擎只划分时段。作息、场景、开场
  基调都是角色自己的。
- **代词和语言在包里**（`pronoun` / `language`），界面和提示词都读它。
- **framing** 记录脸心、眼位等实测构图参数，供眨眼遮罩和裁切使用。
- 没表情图也能聊：默认层是时段渐变 + 名字大字，图到位自动覆盖。

私有包放 `packs/private/`（已 gitignore），运行数据放 `data/`，
两者都不进仓库。
