import { readFile } from "node:fs/promises";

// 类型别名：只存在于编译期，运行前会被 Node 剥掉。
type PackageInfo = {
  name: string;
  displayName: string;
  version: string;
};

// import.meta.url 是当前模块的 file:// URL，用 new URL 相对定位到项目根目录的 package.json。
const packageUrl = new URL("../package.json", import.meta.url);

// fs/promises 的 readFile 返回 Promise，配合顶层 await 直接拿到文件内容。
const raw = await readFile(packageUrl, "utf8");

// JSON.parse 返回 any，用 `as` 断言成我们定义的类型，让后续有类型提示。
const pkg = JSON.parse(raw) as PackageInfo;

// 函数签名里标注参数和返回值类型，这是 TypeScript 最基础也最重要的能力。
function greet(name: string): string {
  return `Hello, ${name}!`;
}

console.log(greet("agent learner"));
console.log(`project: ${pkg.displayName}@${pkg.version}`);

// process.env 是 Node 读取环境变量的入口；这里只判断存在与否，不打印真实 key。
console.log(`DEEPSEEK_API_KEY ${process.env.DEEPSEEK_API_KEY ? "is set" : "is NOT set"}`);
