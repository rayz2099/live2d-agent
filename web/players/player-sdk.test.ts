import { expect, test } from "bun:test";
import { resolve } from "node:path";
import ts from "typescript";

/**
 * Bun.build 只转译，不能发现 SDK 方法名拼写或签名漂移；
 * 用 TypeScript 编译器对 live2d-runtime.ts 及快照契约做真实 Cubism 源码级校验。
 */
test("Cubism 适配层与快照方法完全匹配官方 Framework 源码签名", () => {
  const entry = resolve(import.meta.dir, "live2d-runtime.ts");
  const program = ts.createProgram([entry], {
    strict: true,
    noUncheckedIndexedAccess: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
  });
  const files = program.getSourceFiles().map(item => item.fileName);
  expect(files.some(name => name.endsWith("/cubism-framework/src/model/cubismmodel.ts"))).toBe(true);
  expect(files.some(name => name.endsWith("/web/players/inspect-snapshot.ts"))).toBe(true);
  expect(files.some(name => name.endsWith("/web/players/vendor-types.ts"))).toBe(true);

  const ours = ts.getPreEmitDiagnostics(program).filter(
    item => item.file && !item.file.fileName.includes("/node_modules/"),
  );
  const messages = ours.map(item => ts.flattenDiagnosticMessageText(item.messageText, "\n"));
  expect(messages).toEqual([]);
}, 30000);
