// 独立版构建（Node）：esbuild 打包服务端、客户端与测试，
// Tailwind 用官方 PostCSS 插件编译。空间 client/src、server/src
// 原样打包，只在打包期处理平台接缝——@hatch/space-sdk/* 别名到
// 本地兼容 shim（靠 package.json 里 file:./standalone/space-sdk
// 依赖解析），actionFields 宏调用替换为运行时 Proxy（字段约束由
// 服务端 zod 校验）。空间代码文件本身不改。

import tailwindPostcss from "@tailwindcss/postcss";
import { build } from "esbuild";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import postcss from "postcss";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "standalone", "dist");
const clientOut = join(dist, "client");

await rm(dist, { recursive: true, force: true });
await mkdir(clientOut, { recursive: true });

const fieldsProxy = `const FIELDS = new Proxy({}, { get: () => new Proxy({}, { get: () => ({}) }) });`;

const seamsPlugin = {
  name: "standalone-seams",
  setup(buildApi) {
    // @space/privileged 是空间构建生成的特权契约描述符，仓库里
    // 带同一份生成文件（server/.generated/），打包期指过去。
    buildApi.onResolve({ filter: /^@space\/privileged$/ }, () => ({
      path: join(root, "server", ".generated", "privileged.contract.ts"),
    }));
    buildApi.onLoad({ filter: /client\/src\/skin\/Composer\.tsx$/ }, async (args) => {
      let contents = await readFile(args.path, "utf8");
      contents = contents
        .replace(
          /import \{ actionFields \} from "@hatch\/space-sdk\/fields" with \{ type: "macro" \};/,
          "",
        )
        .replace(/const FIELDS = actionFields<typeof Actions>\(\);/, fieldsProxy);
      return { contents, loader: "tsx" };
    });
    // theme.css 单独经 Tailwind PostCSS 编译成 main.css，JS 里 stub 掉。
    buildApi.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
  },
};

await build({
  entryPoints: [join(root, "standalone", "server.ts")],
  outfile: join(dist, "server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: false,
  plugins: [seamsPlugin],
});

await build({
  entryPoints: [join(root, "client", "src", "main.tsx")],
  outfile: join(clientOut, "main.js"),
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  minify: true,
  loader: { ".webp": "file", ".png": "file", ".jpg": "file", ".svg": "file" },
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [seamsPlugin],
});

const themeCss =
  `@source ${JSON.stringify(join(root, "client", "src"))};\n` +
  (await readFile(join(root, "client", "src", "theme.css"), "utf8"));
const compiled = await postcss([tailwindPostcss()]).process(themeCss, {
  from: join(root, "client", "src", "theme.css"),
  to: join(clientOut, "main.css"),
});
await writeFile(join(clientOut, "main.css"), compiled.css);

await build({
  entryPoints: [join(root, "test", "standalone.test.ts")],
  outfile: join(dist, "test.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // 测试直接调空间动作（概要提炼等），需要同样的特权契约接缝。
  plugins: [seamsPlugin],
});

const indexHtml = (await readFile(join(root, "client", "index.html"), "utf8"))
  .replace(
    '<script src="./src/main.tsx" type="module"></script>',
    '<link rel="stylesheet" href="./main.css" />\n    <script src="./main.js" type="module"></script>',
  );
await writeFile(join(clientOut, "index.html"), indexHtml);
console.log(`standalone built -> ${dist}`);
