<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/orbnest-dark.png">
  <img src="docs/images/orbnest.png" width="100%" alt="OrbNest 1.1 · Gaussian 16 中文工作台，右侧是水分子的球棍模型">
</picture>
</p>

<p align="center">
  <strong>一个水分子，三种振动。</strong><br>
  从搭出第一个 H₂O，到看清两根 O–H 键怎样一起伸长、缩短。
</p>

<p align="center">
  <a href="https://github.com/yorunohako/OrbNest/releases/download/v1.1.0/OrbNest-1.1.0-win-x64-Portable.zip"><img src="docs/images/download.svg" width="238" height="48" alt="下载 OrbNest 1.1.0 Windows x64 便携版 ZIP"></a>
</p>

<p align="center">
  <b>v1.1.0</b> &nbsp;·&nbsp; 3.95 MB &nbsp;·&nbsp; Windows x64 &nbsp;·&nbsp; <a href="#verify">核对下载</a> &nbsp;·&nbsp; <a href="https://github.com/yorunohako/OrbNest/releases/tag/v1.1.0">发布页</a>
</p>

<p align="center">
  <a href="#start">下载与建模</a>　·　<a href="#inputs">设置计算</a>　·　<a href="#run">本机运行</a>　·　<a href="#read">核对结果</a>　·　<a href="#modes">看振动</a>　·　<a href="#changes">逐项更新</a>
</p>

OrbNest 是一款在 Windows 本机运行的中文分子工作台。你可以画分子、编排 Gaussian 16 计算，再从结果图回到原始日志，核对数据来自哪一步、哪一行。下面用一个水分子走完整个过程。

[![从左到右为水分子的弯曲、对称伸缩和反对称伸缩。动画仅演示运动方向。](docs/images/water-modes.gif)](docs/images/water-modes.gif)

<p align="center"><sub>用结构库中的水分子绘制，播放速度与振幅仅供演示。下方界面图可点击放大。</sub></p>

| 现在有什么 | 可以跟到哪一步 |
| --- | --- |
| 只有 OrbNest | 完成第 01 至 03 步，保存项目、转动分子、检查与导出 Gaussian 输入。全程离线，无需账号或 AI 服务。 |
| 已安装并获许可的 Gaussian 16 for Windows | 从第 04 步起调用本机程序，做一次优化与频率计算。 |
| 已有水分子的 Gaussian 日志 | 直接到第 06 步，在「结果分析」点「导入日志」。查看已有结果不需要重新计算。 |

<a name="start"></a>

## 把水分子放上画布

### 01　解压，创建一个空项目

1. 下载 [OrbNest-1.1.0-win-x64-Portable.zip](https://github.com/yorunohako/OrbNest/releases/download/v1.1.0/OrbNest-1.1.0-win-x64-Portable.zip)。在 GitHub 的 **Assets** 中选这个 ZIP。名为 **Source code** 的两个压缩包是源码。
2. 右键点 ZIP，选「全部解压」。建议放在可写的短英文路径，例如 `D:\OrbNest1`。打开解压后的文件夹，找到 **OrbNest.exe**，双击启动。保留同目录下的说明、校验文件与 `notices`。
3. 点「新建项目」，输入 `H2O`，点「新建」。新项目的画布是空的。

> **从旧版升级**　先在原位置处理完未结束的作业。把 1.1 解压到新文件夹，用「打开」选择已有的 `.orbp`。同目录下的 `Data-v1` 保存本地设置和任务记录，分开解压不会自动带入旧记录。旧格式项目首次保存会要求另存副本。

### 02　从结构库插入水

在「分子构建」右侧找到「片段」，点「浏览全部结构」。① 搜索 `H2O`　② 选名称为「水」的卡片，右上角可以切到「三维」　③ 保持「独立放置」　④ 点「插入结构」。

[![在分子结构库搜索 H2O，选择水，独立放置并插入结构](docs/images/water-library.png)](docs/images/water-library.png)

**先数原子。** ① 左上应显示 **H₂O · 3 个原子**。如果插入了两次，按一次 <kbd>Ctrl</kbd> + <kbd>Z</kbd>。② 点「保存」，文件名用 `H2O.orbp`。确认顶部显示「已保存」，再点 ③「计算任务」。

[![水分子的红色氧原子、两个白色氢原子，以及保存和计算任务入口](docs/images/water-build.png)](docs/images/water-build.png)

在旋转工具里试试左键拖动、中键平移、右键绕支点画弧。把指针放在氧原子上滚动滚轮，画面会围绕它缩放。找不到分子时按 <kbd>F</kbd>。

<a name="inputs"></a>

## 让 Gaussian 先优化，再算频率

### 03　一个步骤就够了

在「计算任务」选中默认步骤「母体」，将步骤名改成「水 · 优化与频率」。在右侧「基础」中填写下表。这个例子使用小基组，方便练习输入与读图。正式研究请按体系选择方法和基组。

| 参数 | 填什么 | 为什么 |
| --- | --- | --- |
| 任务类型 | 优化与频率 | `Opt` 先找稳定几何，`Freq` 接着检查该几何附近的振动。 |
| 方法、基组 | `HF`、`3-21G` | 分别填在两个输入框，斜杠由软件生成。 |
| 电荷、多重度 | `0`、`1` | 示例是中性、单重态水分子。 |
| 核数、内存 | `1`、`1024` | 内存单位为 MB，只填数字。确认「提交时自动分配资源」未勾选。 |
| 计算关键词 | `Opt Freq` | 核对自动生成的关键词，保持其他设置不变。 |

[![计算任务基础参数，核对任务类型、方法、基组、电荷、多重度和手动资源](docs/images/water-setup.png)](docs/images/water-setup.png)

按 <kbd>Ctrl</kbd> + <kbd>S</kbd>。切到 ①「原文」，在 ② GJF 中找以下几行。检查点文件名、标题和空行在这里省略，**这段摘录不能直接提交**。

```text
%nprocshared=1
%mem=1024MB
#p HF/3-21G Opt Freq
```

坐标区前应为 `0 1`，下面依次是一个 O 和两个 H。只需核对，别把这段摘录覆盖到原文里。

<p align="center"><a href="docs/images/water-gjf.png"><img src="docs/images/water-gjf.png" width="525" alt="原文页右上角导出 GJF，底部运行本步"></a></p>

**没有安装 Gaussian 也可以到这里。** 点 ③「导出 GJF」得到完整输入。项目文件 `.orbp` 用来继续编辑，`.gjf` 用来交给 Gaussian。若出现「未写入」，回到出错字段修正，或点「恢复已写入值」。

<a name="run"></a>

## 把这一步交给本机计算

### 04　连接 Gaussian 16

点左下角「偏好设置」→ ①「Gaussian 16 设置」。如果已显示「可用」，请核对程序路径。如果显示「未找到可用程序」，点 ②「选择 g16.exe…」，选安装目录中的 `g16.exe`，看到「可用」和核数后点「完成」。

[![先打开 Gaussian 16 设置，再从已安装的程序目录选择 g16.exe](docs/images/guide-settings.png)](docs/images/guide-settings.png)

找不到程序时，请核对是否选择了完整的 Gaussian 16 for Windows 安装目录。安装目录中还应有 `l1.exe` 和 `l502.exe`。OrbNest 便携包不附带 Gaussian、许可证或安装程序。

### 05　只提交一项，回到任务中心

回到「计算任务」，点原文图中的 ④「运行本步」。核对 `HF/3-21G Opt Freq`、3 个原子、1 核和 1024 MB。本次练习不附加稳定性检查。点「下一步」，检查执行程序和任务目录，确认只列出这一步，再点 **「确认提交 1 项」**。这一步开始使用本机资源。

在「任务中心」选 ①「水 · 优化与频率」。运行时可看状态和资源分配，结束后点 ②「查看日志」。想核对最终传给 Gaussian 的文件，点「实际输入」。软件会为作业单独建目录，运行副本里的检查点文件名可能与预览不同。

[![演示任务在任务中心完成，查看日志、实际输入和导入结果的位置](docs/images/guide-queue.png)](docs/images/guide-queue.png)

> 下文带有「演示记录 · 非实算」的图使用合成日志，目的是帮助你找到证据。请根据自己日志中的数字、行号和终止状态判断结果。

<a name="read"></a>

## 计算完成后，先看三行

### 06　「已完成」之后还要查什么

| 在日志里找 | 这次练习要看到什么 |
| --- | --- |
| ① `Optimization completed.` | 确认优化已经收敛。 |
| ② `Frequencies --` | 水是非线性三原子分子，有 3 个振动模式。作为极小值，应看到 3 个实频，没有负频率。 |
| ③ `Normal termination of Gaussian 16` | 核对最后的频率计算段也正常结束。只看到前一段结束，还不能确认整项完成。 |

<p align="center"><a href="docs/images/guide-log.png"><img src="docs/images/guide-log.png" width="590" alt="日志快照示意，依次核对收敛、三项频率与末段正常结束"></a></p>

「查看日志」最多预览末尾 1 MB。看不到前面的收敛记录时，点「任务目录」，打开完整日志。如果末段报错或频率不全，先保留输入与日志，再核对报错前的内容。

回到任务中心，点 ③「导入结果」。在「结果分析」里选中该行，① 看「正常结束」和「收敛 · 无虚频」　② 在「原文与核验」展开 3 个频率　③ 选择「科研分析」继续。按 <kbd>Ctrl</kbd> + <kbd>S</kbd> 保存项目，原始日志也请单独保留。

[![核对运行状态、科学检查和频率原文，再前往科研分析或从末态建副本](docs/images/guide-result.png)](docs/images/guide-result.png)

看到「待关联」也能查看单份结果。它提示这条记录尚未关联到供氢对照中的角色。这个水分子例子不需要做供氢对照。

<a name="modes"></a>

## 看水分子怎样振动

### 07　两根键，三种运动

在「科研分析」确认「当前日志」选中了刚才的水分子。① 点「振动与轨迹」，选择「振动」　② 在画布下方切换振动模式　③ 点「播放」。如果选项缺失，先核对是否导入了带有原子振动位移的完整频率日志。

<p align="center"><a href="docs/images/guide-vibration.png"><img src="docs/images/guide-vibration.png" width="820" alt="振动与轨迹页中的模式选择、播放按钮和所用原文行号"></a></p>

先看 H–O–H 夹角是不是一张一合，再看两根 O–H 键。如果一起伸长、一起缩短，是**对称伸缩**。如果一长一短交替出现，是**反对称伸缩**。播放速度和峰值只影响显示。开头动画中的三种运动可对照 [MIT 振动模式讲义](https://symm4ml.mit.edu/symm4ml_s26/notes/vibrational-modes)。

### 08　想继续算单点能，怎样用刚优化好的坐标

回到「结果分析」，在选中记录的「原文与核验」中点「从末态建副本」。先读弹窗里的**来源文件、坐标行号、原子数和警告**。如果来源还没核实，先把副本当作待检查的起始结构。

<p align="center"><a href="docs/images/guide-copy.png"><img src="docs/images/guide-copy.png" width="480" alt="从最后完整坐标建副本，核对来源行号并创建独立副本"></a></p>

确认末态来源和收敛证据后，点「创建独立副本」。在新草稿中核对键级、电荷和多重度，把任务类型改成「单点能」，重新设置核数和内存，检查原文中使用了 `SP` 和末态坐标。副本不会自动提交，也不会自动继承检查点。

<details>
<summary><b>第一次操作时容易遇到的四种情况</b></summary>

| 看到什么 | 接下来做什么 |
| --- | --- |
| 「需选择 g16.exe」 | 回「偏好设置 → Gaussian 16 设置」，选择安装目录中的程序。只想准备输入时，可直接导出 GJF。 |
| 「等待中」 | 点开任务看「等待原因」，再核对可用核数、内存、并行名额和前置任务。正在等待的任务无需重复提交。 |
| 「依赖受阻」 | 选中任务，核对等待前置、读取来源和上游日志。只需要上一步的结构时，可先核验末态，再创建独立草稿。 |
| 结果缺失或不能参加对照 | 确认日志仍在原位置，按界面提示重新定位原件。核对频率完整性、计算条件、参照和关联步骤。 |

</details>

## 换成自己的分子

| 你想做的事 | 从这里开始 |
| --- | --- |
| 搭结构、调几何 | 在 12 类、583 项结构预设中搜索，或导入 GJF、COM、XYZ、SDF、MOL。依次选 2、3、4 个原子，使用几何手柄调整键长、键角或二面角。锁定只作用于建模。 |
| 比较供氢位点 | 在「计算任务」选位点并「生成分支」。核对每步的电荷、多重度与参照，完成复核后在母体结构上查看 Dₑ、D₀ 或 ΔH。 |
| 做多个计算 | 在「批改」预览方法、基组或溶剂的差异。用「检查并运行流程」核对等待关系与检查点来源。核数、可用内存和并行上限都允许时，独立作业可以并行。 |
| 比较优化前后 | 在「更多操作 → 对照结构」确认原子配对，选择叠合或同步分屏，查看 RMSD 和逐原子位移。 |
| 看电子结构 | 在「科研分析」看逐原子电荷、自旋和等值面。静电势着色需要彼此对齐的密度与电势 Cube。生成网格可能需要本机 Gaussian 配套程序。 |
| 核对中断的反应路径 | 在「振动与轨迹」匹配同组日志，逐段核对中断、恢复和重试。IRC 达到步数上限与端点优化成功会分别显示。 |

「生成提问」可整理当前步骤或全部流程的文字，供你自行检查与复制。向他人分享前，请移除不想公开的结构、路径和日志内容。

<a name="changes"></a>

## 1.1 有哪些变化

**顶栏多了一座灵动岛。** 保存项目时，橙色小球沿轨道转动，成功后画出对勾。移除步骤后，直接点「撤销」就能恢复。连续操作时，上一条提示收成小图标。点开「操作详情」能读到完整消息。

<p align="center">
  <img src="docs/images/island-preview.gif" width="640" alt="灵动岛操作演示，依次保存项目、移动步骤、移除步骤并撤销">
</p>

现在可以拖动计算步骤并预览结构来源的变化。在模型上框选原子，下方会把选中的供氢位点排到前面。对照同一构型的分析结果时，还可以保持视角。

[逐项查看更新与修复](CHANGELOG.md)　·　[阅读 v1.1.0 发布说明](https://github.com/yorunohako/OrbNest/releases/tag/v1.1.0)

几何整理使用建模规则，未内置力场弛豫或构象搜索。普通单段 Opt 的检查点重启仍为实验功能，尚未经过真实 Gaussian 作业验证。

<a name="verify"></a>

## 下载与校验

**Windows 10 / 11 x64**　需要 [Microsoft Edge WebView2 运行时](https://developer.microsoft.com/microsoft-edge/webview2/)。三维视图优先用 WebGL 2，无法使用时可切换到软件渲染。

[下载便携版 ZIP](https://github.com/yorunohako/OrbNest/releases/download/v1.1.0/OrbNest-1.1.0-win-x64-Portable.zip)　·　[下载 SHA-256 校验文件](https://github.com/yorunohako/OrbNest/releases/download/v1.1.0/OrbNest-1.1.0-win-x64-Portable.zip.sha256)　·　[阅读便携版说明](docs/portable.md)

ZIP 大小为 **3.95 MB**（4,143,906 字节，按 1 MB = 1,024 × 1,024 字节换算）。包中有程序、说明、文件清单和第三方声明。WebView2 与 Gaussian 16 由本机提供。

在下载目录打开 PowerShell，运行以下命令。将输出和下面的 SHA-256 逐位核对，大小写不影响比较。

```powershell
(Get-FileHash -Algorithm SHA256 -LiteralPath '.\OrbNest-1.1.0-win-x64-Portable.zip').Hash
```

```text
fe5553b66b32b9ee33686a2096a2bd0b9f7bd48b5350f4755f316623066aec3a
```

**分享时请转发原始 ZIP。** 运行后的 `Data-v1` 可能包含程序设置、最近项目和作业副本。关闭窗口后，正在执行的后台作业仍可能继续。移动程序目录前请先核对任务中心。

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

[从源码构建](docs/BUILD.md)　·　[插图、数据与截图来源](docs/sources.md)　·　[反馈问题](https://github.com/yorunohako/OrbNest/issues)　·　[MolNest](https://github.com/yorunohako/MolNest)
