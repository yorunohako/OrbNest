<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/orbnest-dark.png">
  <img src="docs/images/orbnest.png" width="100%" alt="OrbNest · Gaussian 16 中文工作台，右侧为咖啡因的球棍模型">
</picture>

<p align="center"><strong>画出分子，安排计算，回到原始日志核对结果。</strong></p>

<p align="center">
  <a href="https://github.com/yorunohako/OrbNest/releases/download/v0.5.0/OrbNest-0.5.0-win-x64-Portable.zip"><img src="docs/images/download.svg" width="238" height="48" alt="下载 OrbNest Windows x64 便携版 ZIP"></a>
</p>

<p align="center">
  v0.5.0 · 3.9 MB &nbsp; · &nbsp; <a href="docs/portable.md">快速上手</a> &nbsp; · &nbsp; <a href="https://github.com/yorunohako/OrbNest/releases/tag/v0.5.0">版本说明与校验</a>
</p>

OrbNest 在 Windows 本机运行。建模、编写 Gaussian 输入和查看已有日志都能离线完成，无需账号。运行程序需要 [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/)，提交计算需要自行安装并获许可的 Gaussian 16 for Windows。

## 一个分子，三条计算分支

以甘油为例。选中三个 O–H 位点，点「生成分支」，每条分支都从同一个母体出发，各移去一个氢。切换步骤时，三维结构、参数和 GJF 原文一起更新。

[![甘油母体和三个去氢分支。左侧选取 O–H 位点，中间切换步骤，右侧核对当前输入。](docs/images/workflow.png)](docs/images/workflow.png)

图中是提交前的预览。分支按原子编号区分，是否化学等价需要另行判断。

## 从结构库开始，也可以自己画

**12 类、583 项结构预设。** 搜索「咖啡因」，在二维结构式和三维预览间切换。选择「独立放置」，就能在画布上转动这个含 24 个原子的分子。

<p align="center">
  <a href="docs/images/library.png"><img src="docs/images/library.png" width="49%" alt="在结构库里选择咖啡因并查看三维预览"></a>
  <a href="docs/images/builder.png"><img src="docs/images/builder.png" width="49%" alt="在分子构建画布上查看咖啡因与建模工具"></a>
</p>

用画笔放置原子、拖动连键，或选中一个原子接上片段。切到测量工具，依次点选两个、三个或四个原子，查看距离、键角或二面角。

<details>
<summary>已有结构，或者想一次选中多个原子？</summary>

- 可直接导入 GJF、COM、XYZ、SDF 和 MOL 文件。保存为 `.orbp`，下次从项目继续。
- 单击或拖框选择，按住 <kbd>Shift</kbd> 追加，<kbd>Ctrl</kbd> 切换，<kbd>Alt</kbd> 移除。
- 同一分子可按连接位点列为多项预设。初始几何仅供建模，计算前请检查构型、键级、电荷和自旋多重度。

</details>

## 从输入到结果，每一步都能回看

**计算任务**　组合单点、优化、频率、扫描、过渡态和 IRC 等步骤。逐步核对结构来源、约束、溶剂和 GJF 原文，也可以单独导出输入文件。

**任务中心**　查看每一步依赖谁、分到了多少核和内存。资源允许时，独立任务可并行运行。关掉窗口后，后台队列仍可继续。

**结果分析**　回看原始日志，检查终止状态、优化收敛和虚频。确认参考条件一致后，再比较各分支能量。自旋、等值面和反应路径等分析可能还需要额外日志、Cube 文件或本机 Gaussian 配套程序。

## 第一次使用

1. [下载 Windows x64 便携版](https://github.com/yorunohako/OrbNest/releases/download/v0.5.0/OrbNest-0.5.0-win-x64-Portable.zip)，把 ZIP 完整解压到可写的短英文路径，双击 `OrbNest.exe`。
2. 在「分子构建」中浏览结构，或导入自己的文件。按 <kbd>Ctrl</kbd> + <kbd>S</kbd> 保存项目。下次启动时，由你选择打开哪个项目。
3. 需要实际计算时，在「偏好设置 → Gaussian 16 设置」选择本机的 `g16.exe`，检查流程后确认提交。

**分享软件时，请转发原始 ZIP。** 使用过的程序目录里有 `Data`，其中可能包含个人设置、最近项目和计算副本。反馈问题前，请去掉私人路径、未公开的结构和日志。

---

[从源码构建](docs/BUILD.md) · [图标与数据来源](docs/sources.md) · [反馈问题](https://github.com/yorunohako/OrbNest/issues) · [MolNest](https://github.com/yorunohako/MolNest)

## 第三方组件与开源协议

OrbNest 自有代码采用 [MIT 许可](LICENSE)。感谢以下开源项目的贡献。各组件保留各自的版权和许可。

| 用途 | 组件及许可 |
| --- | --- |
| 桌面界面与文件选择 | Tauri 可选用 MIT 或 Apache-2.0，rfd 采用 MIT |
| 本地任务与文件处理 | [Rust 标准库](notices/COPYRIGHT-library.html) 主要采用 MIT 或 Apache-2.0，另有注明的部分适用各自条款 |
| 界面渲染 | [WebView2 加载器](notices/WebView2-SDK.txt)采用 BSD-3-Clause，[Rust 绑定](notices/webview2-rs.txt)采用 MIT。WebView2 运行时由系统提供 |
| 分子结构库 | [RDKit](notices/RDKit.txt) 采用 BSD-3-Clause，用于预生成二维结构图和三维初始坐标。便携包不含 RDKit 或 Python 运行环境 |

[第三方许可索引与 MPL-2.0 组件源码](notices/README.md) · [Rust 依赖清单与许可原文](notices/rust-notices.txt)

再分发便携版时，请保留 `LICENSE` 和完整的 `notices` 目录。

OrbNest 是独立项目，与 Gaussian, Inc. 无隶属关系。便携包不含 Gaussian 16 或其许可证。运行计算需自行安装 Gaussian 16 for Windows 并取得相应授权。
