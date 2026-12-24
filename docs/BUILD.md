# 从源码构建 OrbNest

## Windows x64

使用 PowerShell 7、稳定版 Rust 的 x86_64-pc-windows-msvc 工具链、MSVC C++ 生成工具、Windows SDK 和 Microsoft Edge WebView2 运行时。发布构建采用 Rust 1.99.1。项目将随源码提供的 UI 和静态结构库编入程序，普通构建不需要 Python 或 Node.js。

首次构建时在仓库根目录下载 Cargo.lock 指定的依赖。完成后构建脚本可以离线运行。

```powershell
cargo fetch --locked --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
./build.ps1
./tools/pack-local.ps1
```

若 Cargo 和 MSVC 不在当前环境中，可向 build.ps1 的 -DevEnv 参数传入自己的工具链初始化脚本绝对路径。构建脚本检查前端文件清单并重映射编译路径。便携目录输出到 out，已存在同名目录时会附加时间。打包核查依赖本次构建的 .d 文件和 Tauri 的资源缓存，打包完成前请保留 target 目录。

## 测试

常规测试不提交 Gaussian 作业。界面测试在系统 Edge 中使用本地测试页面和合成示例。建议使用 Node.js 22 或更新版本。可通过 EDGE_PATH 指定 Edge 程序。

```powershell
cargo test --release --locked --offline --manifest-path src-tauri/Cargo.toml
npm ci --ignore-scripts
$env:ORBNEST_BROWSER = '1'
npm test
npm run test:desktop-ui
```

如需验证打包后的程序，可在空的临时目录中用 `OrbNest.exe --self-test` 启动。此模式使用单独配置，退出后在工作目录写入 orbnest-self-test.json。请勿在个人项目或实际作业目录中执行。真实计算和检查点工具集成测试默认跳过，请勿批量开启。

## 重新生成结构库

此步骤仅在修改 tools/structures 中的 TSV 时需要。使用独立 Python 3.12 环境安装 RDKit 2025.09.3，再执行以下命令。

```powershell
python tools/make-catalog.py
node --test tests/catalog.test.mjs
```

TSV 各列依次为 ID、中文名、英文名、SMILES、连接原子的零基序号或短横线，最后可附自旋多重度或 attachOnly。连接方向取自封端氢。三维坐标来自固定种子的构象生成、力场整理或理想化初值，均需复核。修改工具链或依赖时，请同步复核 notices 中的声明和源码链接。
