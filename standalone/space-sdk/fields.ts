// 独立运行兼容层：actionFields 宏的占位实现。
// 空间版在构建期从动作 request schema 提取字段约束（如 maxLength）
// 展开进输入框 props。独立版构建（standalone/build-client.ts）在
// 打包时把 actionFields 调用替换成运行时 Proxy，任意字段返回空
// props——约束仍由服务端 zod 校验，界面少一层 maxLength 提示。
// 本文件只为类型与直接引用兜底，不参与独立版打包结果。

export function actionFields<T extends object = object>(): {
  [K in keyof T]: Record<string, Record<string, unknown>>;
} {
  return new Proxy(
    {},
    {
      get: () =>
        new Proxy(
          {},
          {
            get: () => ({}),
          },
        ),
    },
  ) as never;
}
