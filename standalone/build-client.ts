// 独立版客户端构建：空间 client/src 原样打包，只在打包期处理
// 两处平台接缝——@hatch/space-sdk/* 别名到本地兼容 shim（靠
// package.json 里 file:./standalone/space-sdk 依赖解析），
// actionFields 宏调用替换为运行时 Proxy（字段约束由服务端
// zod 校验）。空间代码文件本身不改。

import tailwind from "bun-plugin-tailwind";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = join(root, "standalone", "dist", "client");

const fieldsProxy = `const FIELDS = new Proxy({}, { get: () => new Proxy({}, { get: () => ({}) }) });`;

const result = await Bun.build({
  entrypoints: [join(root, "client", "src", "main.tsx")],
  outdir,
  target: "browser",
  minify: true,
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  plugins: [
    tailwind,
    {
      name: "standalone-seams",
      setup(build) {
        build.onLoad({ filter: /client\/src\/skin\/Composer\.tsx$/ }, async (args) => {
          let contents = await readFile(args.path, "utf8");
          contents = contents
            .replace(
              /import \{ actionFields \} from "@hatch\/space-sdk\/fields" with \{ type: "macro" \};/,
              "",
            )
            .replace(/const FIELDS = actionFields<typeof Actions>\(\);/, fieldsProxy);
          return { contents, loader: "tsx" };
        });
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

await mkdir(outdir, { recursive: true });
const indexHtml = (await readFile(join(root, "client", "index.html"), "utf8")).replace(
  '<script src="./src/main.tsx" type="module"></script>',
  '<script src="./main.js" type="module"></script>',
);
await writeFile(join(outdir, "index.html"), indexHtml);
console.log(`client built -> ${outdir}`);
