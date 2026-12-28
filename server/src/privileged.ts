// 特权处理（本机能力）：逐句语音合成。动作代码只能经
// @space/privileged 的描述符调用这里，不能直接 import 本文件。
//
// 合成走本机的 tts 命令（Muse 的语音服务），音色与语言由角色包
// 给（server/src/pack.ts 的 voice），文本经 stdin 传入、不进命令
// 行；音频写临时文件、读回 base64 交给动作存 blobs 并缓存。
// 合成失败就抛错，动作层把那一句的语音当作没有，文字呈现不受
// 影响——语音永远不阻塞聊天。
import { spawn } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

export const privileged = definePrivilegedContracts({
  synthesizeSpeech: {
    request: z.object({
      text: z.string().trim().min(1).max(300),
      voiceId: z.string().min(1).max(120),
      language: z.string().min(2).max(16),
    }),
    response: z.object({
      audioBase64: z.string().min(1),
      contentType: z.string(),
    }),
    timeoutMs: 90_000,
  },
});

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async synthesizeSpeech({ text, voiceId, language }) {
    const output = join(
      tmpdir(),
      `muse-talk-voice-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.mp3`,
    );
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          "/opt/hatch/bin/tts",
          [
            "speak",
            "--voice",
            voiceId,
            "--language",
            language,
            "--format",
            "mp3",
            "--output",
            output,
            "--text-stdin",
          ],
          { stdio: ["pipe", "ignore", "pipe"] },
        );
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`语音合成失败（${code}）：${stderr.slice(0, 200)}`));
        });
        child.stdin.end(text);
      });
      const bytes = readFileSync(output);
      if (!bytes.length) throw new Error("语音合成没有产出音频");
      return { audioBase64: bytes.toString("base64"), contentType: "audio/mpeg" };
    } finally {
      try {
        unlinkSync(output);
      } catch {
        // 临时文件没生成或已删掉，都不用管。
      }
    }
  },
});
