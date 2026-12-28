# 装进 Muse

把 muse-talk 建成 Muse 空间时要配的同步与适配接线。应用自带功能（逐句播放、表情切换、档案编辑、记忆面板）不需要配置，空间代码原样即可。

## 一句话建造

> 用这个仓库建一个陪聊空间：空间代码原样，角色包换成我自己的，
> 共享记忆每 30 分钟同步一次。

## 接线清单

1. **空间代码原样**：`client/`、`server/`、`drizzle/` 直接作为
   空间代码。平台 SDK（`@hatch/space-sdk`）在空间里由平台提供；仓库 `package.json` 里指向 `standalone/space-sdk` 的本地 shim 是独立运行用的，装进空间时换回平台依赖。
2. **角色包**：把你的角色包放进 `server/src/character-pack/`
   与 `client/src/character-pack/`，改 `server/src/pack.ts` 与`client/src/pack.ts` 末尾的绑定各一行。格式与制作见`docs/character-pack/`。真实角色包不进项目仓库。
3. **共享记忆同步（每 30 分钟）**：建一个定时任务，每 30 分钟
   调用空间的 `refreshSharedMemory` 动作；Muse 本人读自己的记忆与近况，把近况快照经 `syncSharedMemory`、背景文件整份经 `syncBackgroundFile` 送回。背景文件由同步侧拼成单独一份markdown（每节一行 `<!-- section: 标题 -->` 标记加`## 标题`，正文完整原文），并附常驻精简核心与背景目录索引一并送回（双系统聊天：开场与聊天常驻核心加索引，先轻量接话、需要深入再按索引调取原文补一条，见`docs/DUAL-SYSTEM-CHAT.md`）。页面上也能手动触发同一同步。
4. **回复通道**：开场与回复由 Muse 本人执行任务提示，结果经
   `saveOpening` / `saveReply` 多条气泡送回（seq/moreComing），需要核背景时经只读的 `fetchBackground` 按节/关键词调取，值得记住的事经 `remember` 存下。不需要另外配模型凭据。

## 同步节奏说明

- 默认每 30 分钟一次，与角色「隔一段时间再进来重新开口」的间隔一致：同步刚完成，她开场时知道的近况就是最新的。
- 某份材料读不到时跳过那一节，整份同步照常；长期记忆全文一节缺失时，空间会把上一份的那一节带过来，不让底子消失。
- 近况只作背景：她接得上你提起的事，不主动汇报待办。
